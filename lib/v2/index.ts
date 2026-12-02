/**
 * OpenCode V2 adapter for DCP.
 *
 * V2 has no V1-style hook object. Everything registers through the plugin
 * context in `setup()`. The heavy lifting still lives in the V1 pipeline; this
 * module projects V2 request state into `WithParts[]`, runs the same functions,
 * and writes the result back.
 */
import type { Plugin } from "@opencode/plugin"
import { tool } from "@opencode-ai/plugin"

import { getConfig, type PluginConfig } from "../config"
import { Logger } from "../logger"
import { PromptStore } from "../prompts/store"
import { createCompressMessageTool, createCompressRangeTool } from "../compress"
import { attachCompressionDuration } from "../compress/state"
import { createCommandExecuteHandler, createSystemPromptHandler } from "../hooks"
import {
    checkSession,
    createSessionState,
    ensureSessionInitialized,
    saveSessionState,
    syncToolCache,
    type SessionState,
} from "../state"
import { assignMessageRefs } from "../message-ids"
import { applyPendingManualTrigger } from "../commands/manual"
import {
    buildPriorityMap,
    buildToolIdList,
    injectCompressNudges,
    injectMessageIds,
    injectExtendedSubAgentResults,
    prune,
    stripHallucinations,
    syncCompressionBlocks,
} from "../messages"
import { stripStaleMetadata } from "../messages/reasoning-strip"
import { countTokens } from "../token-utils"
import { matchesGlob } from "../protected-patterns"
import type { RuntimePrompts } from "../prompts/store"
import { analyzeContextTokens } from "../commands/context"
import { buildStatsReport } from "../commands/stats"
import { history, project, type HistoryEntry, type SessionView } from "./messages"
import { rpc } from "./rpc"

/**
 * A subagent session is one started by a parent, so a non-empty `parentID` is
 * the authoritative signal in V2. We deliberately do not infer it from agent
 * naming, which is host-configurable.
 */
function isSubAgentSession(session: SessionView): boolean {
    const parent = session.parentID
    return typeof parent === "string" && parent.length > 0
}

type HookEvent = {
    sessionID: string
    agent: string
    model: { providerID: string; id: string; variant?: string }
    system: Array<{ type: string; text: string }>
    messages: any[]
    tools: Record<string, unknown>
}

/**
 * V1-shaped client facade so existing helpers keep working unmodified.
 *
 * `isInsideHook` guards against re-entrancy: DCP's notification helpers run
 * from inside the `context` hook, and injecting a synthetic message there would
 * start a new turn while the current one is still being assembled.
 */
function createClient(
    ctx: Plugin.Context,
    logger: () => Logger,
    isInsideHook: () => boolean,
) {
    const log = () => {
        try {
            return logger()
        } catch {
            return undefined
        }
    }

    return {
        session: {
            get: async ({ path }: { path: { id: string } }) => ({
                data: await ctx.session.get({ sessionID: path.id }),
            }),
            messages: async ({ path }: { path: { id: string } }) => {
                const [entries, session] = await Promise.all([
                    ctx.session.context({ sessionID: path.id }),
                    ctx.session.get({ sessionID: path.id }),
                ])
                return { data: history(entries as HistoryEntry[], session as SessionView) }
            },
            /**
             * V1's `noReply: true` user message maps to V2's `session.synthetic`,
             * which appends a display-only message without triggering a reply.
             * Outside the hook this is the correct user-facing notification
             * channel; inside the hook we must not start a nested turn, so fall
             * back to structured logging.
             */
            prompt: async (input: {
                path: { id: string }
                body: { noReply?: boolean; parts?: Array<{ type: string; text?: string }> }
            }) => {
                const text = (input.body.parts ?? [])
                    .filter((part) => part.type === "text")
                    .map((part) => part.text ?? "")
                    .join("\n")

                if (isInsideHook()) {
                    console.error(`[DCP-TRACE] notify suppressed inside hook len=${text.length}`)
                    log()?.info("dcp-notify: suppressed inside hook", { length: text.length })
                    return {}
                }

                console.error(`[DCP-TRACE] notify injecting synthetic len=${text.length} session=${input.path.id}`)
                log()?.info("dcp-notify: injecting synthetic message", {
                    sessionID: input.path.id,
                    length: text.length,
                })

                try {
                    const result = await ctx.session.synthetic({
                        sessionID: input.path.id,
                        text,
                        description: "DCP notification",
                        metadata: { dcp: true, ignored: true },
                    })
                    console.error(`[DCP-TRACE] notify synthetic OK id=${(result as { id?: string })?.id}`)
                    log()?.info("dcp-notify: synthetic injection ok", {
                        id: (result as { id?: string })?.id,
                    })
                    return result
                } catch (error) {
                    console.error(
                        `[DCP-TRACE] notify synthetic FAILED ${error instanceof Error ? error.message : String(error)}`,
                    )
                    log()?.error("dcp-notify: synthetic injection failed", {
                        error: error instanceof Error ? error.message : String(error),
                        length: text.length,
                    })
                    return {}
                }
            },
        },
        // Toasts stay latency-sensitive; log them rather than blocking a turn.
        tui: {
            showToast: async (input: { body: { message: string } }) => {
                console.warn(`DCP: ${input.body.message}`)
            },
        },
    }
}

export async function setup(ctx: Plugin.Context) {
    const warnings = {
        tui: {
            showToast: async (input: { body: { message: string } }) => {
                console.warn(`DCP: ${input.body.message}`)
            },
        },
    }
    // getConfig only reads `directory` and `client.tui.showToast`; V2 supplies
    // the directory, so adapt rather than duplicating config resolution.
    const config: PluginConfig = getConfig({
        directory: ctx.location.directory,
        client: warnings,
    } as unknown as Parameters<typeof getConfig>[0])
    if (!config.enabled) {
        return
    }

    const logger = new Logger(config.debug)
    const prompts = new PromptStore(logger, ctx.location.directory, config.experimental.customPrompts)
    // Set while a context/compaction hook is assembling a request so
    // notification injection cannot start a nested turn.
    let insideHook = false
    const client = createClient(
        ctx,
        () => logger,
        () => insideHook,
    )

    const sessions = new Map<string, SessionState>()
    const queues = new Map<string, Promise<unknown>>()
    const limits = new Map<string, number | undefined>()

    /** Serialise all work per session so hooks and tool calls never interleave. */
    function serial<T>(sessionID: string, operation: () => Promise<T>): Promise<T> {
        const pending = (queues.get(sessionID) ?? Promise.resolve()).catch(() => {}).then(operation)
        queues.set(sessionID, pending)
        void pending.finally(() => {
            if (queues.get(sessionID) === pending) queues.delete(sessionID)
        }).catch(() => {})
        return pending
    }

    function stateFor(sessionID: string): SessionState {
        let state = sessions.get(sessionID)
        if (!state) {
            state = createSessionState()
            sessions.set(sessionID, state)
        }
        return state
    }

    async function load(sessionID: string, agentID?: string) {
        const [session, entries] = await Promise.all([
            ctx.session.get({ sessionID }),
            ctx.session.context({ sessionID }),
        ])
        const selected =
            agentID ??
            (session as { agent?: string }).agent ??
            [...(entries as HistoryEntry[])].reverse().find((entry) => entry.type === "assistant")?.agent
        const state = stateFor(sessionID)
        const messages = history(entries as HistoryEntry[], session as SessionView)
        await ensureSessionInitialized(
            client as never,
            state,
            sessionID,
            logger,
            messages,
            config.manualMode.enabled,
        )
        await checkSession(client as never, state, logger, messages, config.manualMode.enabled)
        // A child session carries its parent's ID; that is the V2 subagent signal.
        state.isSubAgent = isSubAgentSession(session as SessionView)
        return { state, entries, session, messages, selected }
    }

    // Snapshot model context windows up front; hook events carry the model, but
    // the limit map keeps command/RPC paths working without a request.
    await ctx.model.transform((editor) => {
        limits.clear()
        for (const model of editor.list()) {
            limits.set(`${model.providerID}/${model.id}`, (model.limit as { context?: number })?.context)
        }
    })

    async function transform(event: HookEvent, kind: "context" | "compaction") {
        const state = stateFor(event.sessionID)

        const entries = (await ctx.session.context({ sessionID: event.sessionID })) as HistoryEntry[]
        const session = (await ctx.session.get({ sessionID: event.sessionID })) as SessionView
        const view = project(event.messages, entries, session)

        // V1 calls checkSession inside its transform handler, so persisted
        // blocks survive across turns. V2 must do the same: without this the
        // in-memory state is rebuilt and syncCompressionBlocks deactivates
        // every block whose originating compress message is no longer present
        // in the current request.
        //
        // Do NOT assign state.sessionId before this: checkSession keys off it
        // to decide whether to (re)load, and a pre-set id skips the load.
        await checkSession(
            client as never,
            state,
            logger,
            view.messages,
            config.manualMode.enabled,
        )

        // ensureSessionInitialized -> resetSessionState clears these, so set
        // them only after the session has been (re)initialised.
        state.modelContextLimit = limits.get(`${event.model.providerID}/${event.model.id}`)
        state.systemPromptTokens = countTokens(event.system.map((part) => part.text).join("\n"))
        state.isSubAgent = isSubAgentSession(session)

        // Strip assistant text suffixes here: V2 has no `experimental.text.complete`.
        stripHallucinations(view.messages)
        assignMessageRefs(state, view.messages)
        syncCompressionBlocks(state, logger, view.messages)
        syncToolCache(state, config, logger, view.messages)
        buildToolIdList(state, view.messages)
        prune(state, logger, config, view.messages, view.summaryBase)

        await injectExtendedSubAgentResults(
            client as never,
            state,
            logger,
            view.messages,
            config.experimental.allowSubAgents,
        )

        const priorities = buildPriorityMap(config, state, view.messages)
        prompts.reload()
        const runtimePrompts: RuntimePrompts = prompts.getRuntimePrompts()
        // Create anchors only on the live request; compaction re-applies them.
        injectCompressNudges(
            state,
            config,
            logger,
            view.messages,
            runtimePrompts,
            priorities,
            kind === "context",
        )
        injectMessageIds(state, config, view.messages, priorities)
        applyPendingManualTrigger(state, view.messages, logger)
        stripStaleMetadata(view.messages)

        event.messages = view.restore()

        // Reuse the V1 system-prompt handler so both paths share one prompt.
        const systemOutput = { system: event.system.map((part) => part.text) }
        await createSystemPromptHandler(state, logger, config, prompts)(
            {
                sessionID: event.sessionID,
                model: { limit: { context: state.modelContextLimit ?? 0 } },
            },
            systemOutput,
        )
        event.system = systemOutput.system.map((text, index) => ({
            ...(event.system[index] ?? { type: "text" }),
            type: "text",
            text,
        }))

        await logger.saveContext(event.sessionID, view.messages)
    }

    for (const kind of ["context", "compaction"] as const) {
        await ctx.session.hook(kind, (event) =>
            serial(event.sessionID, async () => {
                const hookEvent = event as unknown as HookEvent
                // Read the session first: subagent status comes from parentID.
                const session = (await ctx.session.get({
                    sessionID: hookEvent.sessionID,
                })) as SessionView
                const subAgent = isSubAgentSession(session)
                if (!config.experimental.allowSubAgents && subAgent) {
                    // Remove the tool for this request only; DCP must not run in children.
                    delete hookEvent.tools.compress
                    return
                }
                insideHook = true
                try {
                    await transform(hookEvent, kind)
                } finally {
                    insideHook = false
                }
            }),
        )
    }

    if (config.compress.permission !== "deny") {
        await ctx.tool.transform((editor) => {
            const definition = (config.compress.mode === "message"
                ? createCompressMessageTool
                : createCompressRangeTool)({
                client: client as never,
                state: createSessionState(),
                logger,
                config,
                prompts,
            })
            editor.add({
                name: "compress",
                description: definition.description,
                input: tool.schema.object(definition.args as never) as never,
                output: undefined as never,
                options: {
                    codemode: false,
                    // V2 prompts natively for this action when the rule says "ask",
                    // so compress.permission: "ask" stays meaningful.
                    permission: "compress",
                },
                execute: async (input: any, context: any) => {
                    const result = await serial(context.sessionID, async () => {
                        const state = stateFor(context.sessionID)
                        state.sessionId = context.sessionID
                        const started = Date.now()
                        const legacy = (config.compress.mode === "message"
                            ? createCompressMessageTool
                            : createCompressRangeTool)({
                            client: client as never,
                            state,
                            logger,
                            config,
                            prompts,
                        })
                        const content = await legacy.execute(input, {
                            sessionID: context.sessionID,
                            messageID: context.messageID,
                            callID: context.id,
                            agent: context.agent,
                            directory: ctx.location.directory,
                            worktree: ctx.location.directory,
                            abort: context.signal,
                            ask: async () => {
                                await ctx.permission.assert({
                                    sessionID: context.sessionID,
                                    agent: context.agent,
                                    action: "compress",
                                    resources: ["compress"],
                                    source: {
                                        type: "tool",
                                        messageID: context.messageID,
                                        id: context.id,
                                    },
                                })
                            },
                            metadata: ({ title }: { title?: string }) => {
                                void context.progress({ title })
                            },
                        } as never)
                        attachCompressionDuration(
                            state.prune.messages,
                            context.messageID,
                            context.id,
                            Date.now() - started,
                        )
                        await saveSessionState(state, logger)
                        return content
                    })
                    return { content: result as string }
                },
            })
        })
    }

    if (config.commands.enabled) {
        await ctx.command.transform((editor) => {
            for (const name of ["dcp", "dcp-compress"]) {
                editor.add({
                    name,
                    description: name === "dcp" ? "DCP commands" : "Trigger DCP manual compression",
                    execute: async (invocation) => {
                        const prompt = await serial(invocation.sessionID, async () => {
                            const { state, selected } = await load(invocation.sessionID)
                            const output: { parts: any[] } = { parts: [] }
                            // V2 hands us the full prompt text ("/dcp context"), whereas V1
                            // passed only the trailing arguments. Strip a leading command
                            // token when present so both shapes work; if the host already
                            // stripped it, the regex simply does not match.
                            const rawText = (invocation.prompt as { text?: string }).text ?? ""
                            const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
                            const commandArguments = rawText
                                .trim()
                                .replace(new RegExp(`^\\/?${escaped}(?=\\s|$)\\s*`, "i"), "")
                                .trim()
                            console.error(
                                `[DCP-TRACE] command invoked name=${name} raw=${JSON.stringify(rawText)} args=${JSON.stringify(commandArguments)}`,
                            )
                            logger.info("dcp-command: invoked", {
                                name,
                                rawText,
                                commandArguments,
                                subcommand: commandArguments.split(/\s+/)[0] || "(none)",
                            })
                            try {
                                await createCommandExecuteHandler(
                                    client as never,
                                    state,
                                    logger,
                                    config,
                                    ctx.location.directory,
                                    { global: undefined, agents: {} },
                                )(
                                    {
                                        command: name,
                                        sessionID: invocation.sessionID,
                                        arguments: commandArguments,
                                    },
                                    output,
                                )
                            } catch (error) {
                                const reason = error instanceof Error ? error.message : String(error)
                                // V1 signals "this command produced its own output, do not
                                // run the agent" by throwing a sentinel. V2 treats a throw as
                                // a command failure, so swallow the sentinel here and let the
                                // already-injected notification stand.
                                if (!/^__DCP_[A-Z_]+__$/.test(reason)) {
                                    throw error
                                }
                            }
                            if (selected === undefined && state.pendingManualTrigger) {
                                logger.warn("DCP command has no selected agent")
                            }
                            const pending = state.pendingManualTrigger
                            if (!pending) return undefined
                            state.pendingManualTrigger = null
                            return pending.prompt
                        })
                        if (prompt) {
                            await ctx.session.prompt({
                                sessionID: invocation.sessionID,
                                text: prompt,
                                delivery: invocation.delivery,
                            })
                        }
                    },
                })
            }
        })
    }

    await ctx.rpc.register(rpc, {
        status: async () => ({ enabled: config.commands.enabled }),
        snapshot: (input) =>
            serial((input as { sessionID: string }).sessionID, async () => {
                const { state, messages } = await load((input as { sessionID: string }).sessionID)
                // Same pure data layer the V1 chat commands format.
                const context = analyzeContextTokens(state, messages)
                const stats = await buildStatsReport(state, logger)
                const canCompress =
                    (state.compressPermission ?? config.compress.permission) !== "deny" &&
                    (!state.isSubAgent || config.experimental.allowSubAgents)
                return {
                    manualMode: !!state.manualMode,
                    canCompress,
                    isSubAgent: state.isSubAgent,
                    ...((state.compressPermission ?? config.compress.permission) === "ask"
                        ? { blockedReason: "Permission 'ask' prompts on each compress call." }
                        : {}),
                    context,
                    stats: {
                        sessionTokens: stats.sessionTokens,
                        sessionSummaryTokens: stats.sessionSummaryTokens,
                        sessionDurationMs: stats.sessionDurationMs,
                        sessionTools: stats.sessionTools,
                        sessionMessages: stats.sessionMessages,
                        allTime: {
                            totalTokens: stats.allTime.totalTokens,
                            totalTools: stats.allTime.totalTools,
                            totalMessages: stats.allTime.totalMessages,
                            sessionCount: stats.allTime.sessionCount,
                        },
                    },
                }
            }),
        manual: (input) =>
            serial((input as { sessionID: string }).sessionID, async () => {
                const { state } = await load((input as { sessionID: string }).sessionID)
                state.manualMode = (input as { enabled: boolean }).enabled ? "active" : false
                await saveSessionState(state, logger)
                return {}
            }),
    })

    logger.info("DCP V2 initialized")
    return () => {
        sessions.clear()
        limits.clear()
    }
}
