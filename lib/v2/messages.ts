/**
 * V2 message projection layer.
 *
 * Converts OpenCode V2's native request messages into DCP's internal `WithParts[]`
 * shape, lets the existing V1 pipeline mutate them, then writes the result back
 * in place preserving native part identity.
 *
 * Idempotency contract (critical for header anchoring):
 * - `project()` only *reads* native messages. Injected tag anchors live solely in
 *   the projected copy and are never added as their own part.
 * - `restore()` writes mutated text back onto the *original* text part, replacing
 *   its content rather than appending a new one. Strip-then-inject therefore
 *   converges: stripped text replaces the previous injected text every turn.
 */
import type { AssistantMessage, ContentPart, Message } from "@opencode/ai/effect"
import type { WithParts } from "../state"
import { stripHallucinations, stripHallucinationsFromString } from "../messages/utils"

type Part = WithParts["parts"][number]

/** Minimal session projection we depend on (avoids pinning the full Session.Info brand). */
export interface SessionView {
    id: string
    /**
     * Present and non-empty for child/subagent sessions in OpenCode V2. A
     * subagent session is identified by a parentID, not by a boolean flag.
     */
    parentID?: string | null
    agent?: string
    model?: { providerID?: string; id?: string; variant?: string }
}

/** Structural view of a durable session message entry, enough for projection. */
export interface HistoryEntry {
    id: string
    type: string
    time?: { created?: Date | number }
    metadata?: Record<string, unknown>
    // user
    text?: string
    skills?: ReadonlyArray<{ text?: string }>
    // assistant
    agent?: string
    model?: { providerID?: string; id?: string; variant?: string }
    tokens?: { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
    content?: ReadonlyArray<{
        type: string
        id?: string
        name?: string
        text?: string
        state?: { status?: string; input?: unknown; content?: unknown; metadata?: unknown }
    }>
    // compaction
    status?: string
    // location-switched
    location?: { directory?: string }
    // shell
    command?: string
}

type History = ReadonlyArray<HistoryEntry>

const emptyUsage = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

/**
 * Removes a leading bare `mNNNN` anchor line that may remain if a host or an
 * earlier pass stripped the wrapping tag but kept the inner ref. Anchors are
 * only valid as `<dcp-message-id>` blocks; a bare leading ref is always stale.
 */
const LEADING_BARE_ANCHOR_REGEX = /^(?:m\d{4}\s*\n+)+/
/** A leading injected tag block plus the separator newlines it carried. */
const LEADING_TAG_BLOCK_REGEX = /^(?:\s*<dcp-message-id\b[^>]*>[\s\S]*?<\/dcp-message-id>\s*)+/i

export function cleanText(text: string): string {
    // Detect anchor presence on the ORIGINAL text: stripping removes the tag
    // itself, so a later test would always miss it and leave the separator.
    const hadAnchor =
        LEADING_TAG_BLOCK_REGEX.test(text) || LEADING_BARE_ANCHOR_REGEX.test(text)
    const cleaned = stripHallucinationsFromString(text)
        .replace(LEADING_TAG_BLOCK_REGEX, "")
        .replace(LEADING_BARE_ANCHOR_REGEX, "")
    // The leading separator belonged to the anchor we just removed.
    return hadAnchor ? cleaned.replace(/^\s+/, "") : cleaned
}

function entryTime(entry: HistoryEntry | undefined): number {
    const created = entry?.time?.created
    if (created instanceof Date) {
        return created.getTime()
    }
    return typeof created === "number" ? created : 0
}

function info(
    id: string,
    role: string,
    session: SessionView,
    entry?: HistoryEntry,
): WithParts["info"] {
    const assistant = entry?.type === "assistant" ? entry : undefined
    const model = assistant?.model ?? session.model
    return {
        id,
        role,
        sessionID: session.id,
        time: { created: entryTime(entry) },
        agent: assistant?.agent ?? session.agent,
        model: { providerID: model?.providerID, modelID: model?.id, variant: model?.variant },
        providerID: model?.providerID,
        modelID: model?.id,
        tokens: assistant?.tokens ?? emptyUsage,
        summary: entry?.type === "compaction" && entry.status === "completed",
    } as unknown as WithParts["info"]
}

function toolOutput(part: { state?: { content?: unknown } }): unknown {
    const content = part.state?.content
    if (!Array.isArray(content)) {
        return ""
    }
    return content.length === 1 && (content[0] as { type?: string }).type === "text"
        ? (content[0] as { text?: string }).text
        : structuredClone(content)
}

/**
 * Build a `WithParts[]` bookkeeping view from durable session entries.
 * Used by command/RPC paths that have no live request to project.
 */
export function history(entries: History, session: SessionView): WithParts[] {
    return entries.flatMap((entry): WithParts[] => {
        const base = { sessionID: session.id, messageID: entry.id }
        if (entry.type === "assistant") {
            const parts = (entry.content ?? []).map((part, index) => {
                if (part.type !== "tool") {
                    return {
                        ...base,
                        id: `${entry.id}:${index}`,
                        type: part.type,
                        text: part.text,
                    }
                }
                const state = part.state ?? {}
                return {
                    ...base,
                    id: part.id ?? `${entry.id}:${index}`,
                    type: "tool",
                    callID: part.id,
                    tool: part.name,
                    state: {
                        ...state,
                        input: structuredClone(state.input),
                        ...(state.status === "completed" ? { output: toolOutput(part) } : {}),
                    },
                }
            })
            return [
                {
                    info: info(entry.id, "assistant", session, entry),
                    parts: [{ ...base, id: `${entry.id}:step`, type: "step-start" }, ...parts],
                } as unknown as WithParts,
            ]
        }

        let text: string | undefined
        if (entry.type === "user") {
            const skills = entry.skills ?? []
            text = [
                ...skills.flatMap((skill) => (skill.text === undefined ? [] : [skill.text])),
                entry.text ?? "",
            ].join("\n\n")
        }
        if (entry.type === "synthetic") {
            // DCP's own notifications are display-only; never feed them back to
            // the model as user turns.
            if ((entry.metadata as { dcp?: unknown } | undefined)?.dcp === true) {
                return []
            }
            text = entry.text
        }
        if (entry.type === "skill") text = entry.text
        if (entry.type === "location-switched") {
            text = `The working directory has been changed to ${entry.location?.directory ?? ""}.`
        }
        if (entry.type === "shell" && (entry.metadata as { background?: boolean } | undefined)?.background !== true) {
            text = `The following shell command was executed by the user:\n\nCommand:\n${entry.command ?? ""}`
        }
        if (text !== undefined) {
            return [
                {
                    info: info(entry.id, "user", session, entry),
                    parts: [{ ...base, id: `${entry.id}:text`, type: "text", text }],
                } as unknown as WithParts,
            ]
        }
        if (entry.type === "compaction" && entry.status === "completed") {
            // Mark the summary as a completed assistant turn so downstream
            // summarisation does not treat it as in-flight.
            const summary = { ...info(entry.id, "assistant", session, entry), finish: "stop" }
            return [{ info: summary, parts: [] } as unknown as WithParts]
        }
        return []
    })
}

export function project(native: Message[], entries: History, session: SessionView) {
    const byID = new Map(entries.map((entry) => [entry.id, entry] as const))
    // Providers can reuse tool call IDs across turns, so pair each result with
    // the closest preceding call that has the same ID rather than keying by ID.
    const calls = new Map<string, { part: ContentPart; messageId?: string }>()
    const results = new Map<ContentPart, ContentPart>()
    const owners = new Map<ContentPart, string>()
    const links = new Map<ContentPart, Part>()
    const originals = new Map<string, WithParts>()
    const messages: WithParts[] = []

    for (const message of native) {
        for (const part of message.content) {
            if (part.type === "tool-call") calls.set(part.id, { part, messageId: message.id })
            if (part.type === "tool-result") {
                const call = calls.get(part.id)
                if (!call) continue
                results.set(call.part, part)
                if (call.messageId) owners.set(part, call.messageId)
            }
        }
    }

    for (const message of native) {
        if (!message.id || !["user", "assistant"].includes(message.role)) continue
        const entry = byID.get(message.id)
        if (!entry || entry.type === "compaction") continue

        const base = { sessionID: session.id, messageID: message.id }
        const parts: Part[] = []
        if (message.role === "assistant") {
            parts.push({ ...base, id: `${message.id}:step`, type: "step-start" } as unknown as Part)
        }

        for (const [index, part] of message.content.entries()) {
            let projected: Part | undefined

            if (part.type === "text") {
                // Strip any previously injected / hallucinated suffix so anchors do
                // not accumulate across turns before the pipeline injects fresh ones.
                projected = {
                    ...base,
                    id: `${message.id}:${index}`,
                    type: "text",
                    text: cleanText(part.text),
                } as unknown as Part
            }

            if (part.type === "media") {
                const source = (part.media as { source?: { type?: string; url?: string; mediaType?: string } })
                    ?.source
                projected = {
                    ...base,
                    id: `${message.id}:${index}`,
                    type: "file",
                    mime: source?.mediaType ?? "application/octet-stream",
                    url: source?.type === "url" ? (source.url as string) : "",
                } as unknown as Part
            }

            if (part.type === "tool-call") {
                const found = results.get(part)
                // `tool-result` is a ToolMessage part; narrow explicitly so the
                // result payload is only read when it really is a tool result.
                const result = found && found.type === "tool-result" ? found : undefined
                const durable =
                    entry.type === "assistant"
                        ? entry.content?.find((item) => item.type === "tool" && item.id === part.id)
                        : undefined
                projected = {
                    ...base,
                    id: part.id,
                    type: "tool",
                    callID: part.id,
                    tool: part.name,
                    state: {
                        status: !result ? "running" : result.result.type === "error" ? "error" : "completed",
                        input: structuredClone(part.input),
                        ...(result?.result.type === "error"
                            ? { error: result.result.value }
                            : {
                                  output: structuredClone(
                                      result?.result.type === "text" ? result.result.value : result?.result,
                                  ),
                              }),
                        metadata: durable?.state?.metadata ?? {},
                    },
                } as unknown as Part
                if (result) links.set(result, projected)
            }

            if (projected) {
                parts.push(projected)
                if (part.type === "text" || part.type === "media") links.set(part, projected)
            }
        }

        const projectedMessage = {
            info: info(message.id, message.role, session, byID.get(message.id)),
            parts,
        } as unknown as WithParts
        messages.push(projectedMessage)
        originals.set(message.id, projectedMessage)
    }

    function restore(): Message[] {
        const retained = new Set(messages.map((message) => message.info.id))
        const linked = new Set(links.values())
        // Messages the pipeline removed (pruning/compression) must not be
        // re-emitted from the native list, or the context never shrinks.
        const removed = new Set([...originals.keys()].filter((id) => !retained.has(id)))
        const result: Message[] = []
        let next = 0

        // Emit projected messages that have no native counterpart (e.g. injected
        // synthetic user messages) ahead of the next native message.
        const synthetic = () => {
            while (next < messages.length && !originals.has(messages[next]!.info.id)) {
                const message = messages[next++]!
                result.push({
                    id: message.info.id,
                    role: "user",
                    content: message.parts
                        .filter((part) => part.type === "text")
                        .map((part) => ({ type: "text", text: (part as { text: string }).text })),
                } as unknown as Message)
            }
        }

        for (const message of native) {
            if (message.id && removed.has(message.id)) continue
            const projected = message.id ? originals.get(message.id) : undefined
            if (projected) {
                synthetic()
                next++
            }

            const content: ContentPart[] = []
            const added =
                projected?.parts.flatMap((part) =>
                    part.type === "text" && !linked.has(part)
                        ? [{ type: "text" as const, text: (part as { text: string }).text }]
                        : [],
                ) ?? []

            for (const part of message.content) {
                if (part.type === "tool-call") content.push(...added.splice(0))

                if (
                    part.type === "tool-result" &&
                    originals.has(owners.get(part)!) &&
                    !retained.has(owners.get(part)!)
                ) {
                    continue
                }

                const edit = links.get(part)
                if (part.type === "text" && edit?.type === "text") {
                    // Replace, never append: this is what keeps header anchors from duplicating.
                    const nextText = (edit as { text: string }).text
                    content.push(nextText === part.text ? part : ({ ...part, text: nextText } as ContentPart))
                } else if (part.type === "tool-call" && edit?.type === "tool") {
                    const nextInput = (edit as unknown as { state: { input: unknown } }).state.input
                    content.push({ ...part, input: nextInput } as ContentPart)
                } else if (
                    part.type === "tool-result" &&
                    edit?.type === "tool" &&
                    (edit as unknown as { state: { status: string } }).state.status === "completed"
                ) {
                    const nextOutput = (edit as unknown as { state: { output?: unknown } }).state.output
                    const currentValue = (part.result as { value?: unknown } | undefined)?.value
                    if (typeof nextOutput === "string" && nextOutput !== currentValue) {
                        content.push({ ...part, result: { type: "text", value: nextOutput } } as ContentPart)
                    } else {
                        content.push(part)
                    }
                } else {
                    content.push(part)
                }
            }

            content.push(...added)
            if (content.length || retained.has(message.id ?? "")) {
                result.push({ ...message, content } as Message)
            }
        }
        synthetic()
        return result
    }

    // Summary construction needs session/agent/model fields even when a native
    // checkpoint has replaced every user message.
    const summaryBase: WithParts = { info: info("msg_dcp_base", "user", session), parts: [] }
    return { messages, restore, summaryBase }
}

export { stripHallucinations }
