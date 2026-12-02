/**
 * Proves the V2 project() -> mutate -> restore() contract for DCP's header anchors.
 *
 * The fork's signature feature prepends an `mNNNN` header to each message before
 * the model sees it. That is only safe if:
 *   1. a single pass injects exactly one anchor,
 *   2. a second pass does not stack a second anchor, and
 *   3. anchors never leak back into the native (persisted) message content.
 */
import assert from "node:assert/strict"
import test from "node:test"

import type { Message } from "@opencode/ai/effect"
import type { SessionMessage } from "@opencode/schema/session-message"

import { history, project } from "../lib/v2/messages"
import { stripHallucinationsFromString } from "../lib/messages/utils"

const SESSION = { id: "ses_test", agent: "build", model: { providerID: "p", id: "m" } }

function entry(
    id: string,
    text: string,
    created = 1000,
): SessionMessage.Info {
    return {
        id,
        type: "user",
        text,
        time: { created: new Date(created) },
        metadata: undefined,
    } as unknown as SessionMessage.Info
}

function nativeUser(id: string, text: string): Message {
    return { id, role: "user", content: [{ type: "text", text }] } as Message
}

function nativeAssistant(id: string, text: string): Message {
    return { id, role: "assistant", content: [{ type: "text", text }] } as Message
}

/** Mirrors what injectMessageIds does: prepend the message ref as a header. */
function injectHeader(parts: { type: string; text?: string }[], ref: string): void {
    const first = parts.find((part) => part.type === "text")
    if (first && typeof first.text === "string") {
        first.text = `${ref}\n\n${first.text}`
    }
}

function textOf(message: Message): string {
    return message.content
        .filter((part) => part.type === "text")
        .map((part) => (part as { text: string }).text)
        .join("")
}

const anchorsOf = (text: string): string[] => text.match(/^\s*m\d+/g) ?? []

test("header anchor is injected exactly once per message per turn", () => {
    const entries = [entry("msg_a", "hello"), entry("msg_b", "world", 2000)]
    const native = [nativeUser("msg_a", "hello"), nativeUser("msg_b", "world")]

    // --- Turn 1 ---------------------------------------------------------
    const view1 = project(native, entries, SESSION)
    assert.equal(view1.messages.length, 2)
    injectHeader(view1.messages[0]!.parts, "m0001")
    injectHeader(view1.messages[1]!.parts, "m0002")
    const restored1 = view1.restore()

    assert.deepEqual(anchorsOf(textOf(restored1[0]!)), ["m0001"])
    assert.deepEqual(anchorsOf(textOf(restored1[1]!)), ["m0002"])
    assert.equal(textOf(restored1[0]!), "m0001\n\nhello")

    // --- Turn 2: re-project the restored messages ------------------------
    const view2 = project(restored1, entries, SESSION)
    // The pipeline strips before re-injecting, so pre-injection the text is clean.
    assert.equal(view2.messages[0]!.parts[0]!.text, "hello")
    injectHeader(view2.messages[0]!.parts, "m0001")
    injectHeader(view2.messages[1]!.parts, "m0002")
    const restored2 = view2.restore()

    // Still exactly one anchor each - no duplication across turns.
    assert.deepEqual(anchorsOf(textOf(restored2[0]!)), ["m0001"])
    assert.deepEqual(anchorsOf(textOf(restored2[1]!)), ["m0002"])
    assert.equal(textOf(restored2[0]!), "m0001\n\nhello")
})

test("restore() never mutates the native message content in place", () => {
    const entries = [entry("msg_a", "original")]
    const native = [nativeUser("msg_a", "original")]
    const snapshot = JSON.stringify(native)

    const view = project(native, entries, SESSION)
    injectHeader(view.messages[0]!.parts, "m0001")
    view.restore()

    // Anchors must live only in DCP's view; the durable message stays clean.
    assert.equal(JSON.stringify(native), snapshot)
})

test("pre-injection strip removes leaked anchors from an earlier turn", () => {
    const entries = [entry("msg_a", "hello")]
    // Simulate a host that persisted the injected tag block into message content.
    const native = [nativeUser("msg_a", "<dcp-message-id>m0001</dcp-message-id>\n\nhello")]

    const view = project(native, entries, SESSION)
    // project() strips the stale tag block back out before the pipeline runs.
    assert.equal(view.messages[0]!.parts[0]!.text, "hello")

    injectHeader(view.messages[0]!.parts, "m0001")
    const restored = view.restore()
    assert.deepEqual(anchorsOf(textOf(restored[0]!)), ["m0001"])
    assert.equal(textOf(restored[0]!), "m0001\n\nhello")
})

test("pre-injection strip also removes a bare leading ref left by a partial strip", () => {
    const entries = [entry("msg_a", "hello")]
    const native = [nativeUser("msg_a", "m0001\n\nhello")]

    const view = project(native, entries, SESSION)
    assert.equal(view.messages[0]!.parts[0]!.text, "hello")
})

test("stripHallucinationsFromString removes trailing message-id suffix once", () => {
    const dirty = "answer text\nm0042</parameter>"
    const clean = stripHallucinationsFromString(dirty)
    // The suffix is gone; the preceding newline is retained (same as V1 behaviour).
    assert.equal(clean, "answer text\n")
    assert.ok(!clean.includes("m0042"))
    assert.ok(!clean.includes("</parameter>"))
    // Idempotent: a second pass is a no-op.
    assert.equal(stripHallucinationsFromString(clean), clean)
})

test("assistant text parts are stripped during projection", () => {
    const entries = [
        entry("msg_u", "question"),
        {
            id: "msg_a",
            type: "assistant",
            content: [{ type: "text", text: "response\nm0009</parameter>" }],
            model: { providerID: "p", id: "m", variant: undefined },
            agent: "build",
            tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
            time: { created: new Date(2000) },
        } as unknown as SessionMessage.Info,
    ]
    const native = [nativeUser("msg_u", "question"), nativeAssistant("msg_a", "response\nm0009</parameter>")]

    const view = project(native, entries, SESSION)
    const assistantText = view.messages[1]!.parts.find((part) => part.type === "text") as { text: string }
    // Suffix stripped (no leak into the next turn); trailing newline retained as in V1.
    assert.ok(!assistantText.text.includes("m0009"))
    assert.ok(!assistantText.text.includes("</parameter>"))
    assert.equal(assistantText.text, "response\n")

    const restored = view.restore()
    assert.ok(!textOf(restored[1]!).includes("m0009"))
    assert.equal(textOf(restored[1]!), "response\n")
})

test("DCP notifications are display-only and never enter model context", () => {
    const entries = [
        entry("msg_u", "question"),
        {
            id: "msg_notice",
            type: "synthetic",
            text: "DCP Commands\n  /dcp stats",
            metadata: { dcp: true, ignored: true },
            time: { created: new Date(3000) },
        } as unknown as SessionMessage.Info,
    ] as SessionMessage.Info[]

    const view = project([nativeUser("msg_u", "question")], entries, SESSION)

    // history() is what commands/RPC use; the DCP notice must be absent.
    const projected = history(entries, SESSION)
    const ids = projected.map((message) => message.info.id)
    assert.ok(!ids.includes("msg_notice"), "DCP notice leaked into model context")
    assert.deepEqual(ids, ["msg_u"])

    // A non-DCP synthetic message still projects normally.
    const other = [
        entry("msg_u", "question"),
        {
            id: "msg_synth",
            type: "synthetic",
            text: "host synthetic note",
            time: { created: new Date(3000) },
        } as unknown as SessionMessage.Info,
    ] as SessionMessage.Info[]
    assert.deepEqual(
        history(other, SESSION).map((message) => message.info.id),
        ["msg_u", "msg_synth"],
    )
})

test("restore() drops DCP notices from the outgoing model request", () => {
    const entries = [
        entry("msg_u", "question"),
        {
            id: "msg_notice",
            type: "synthetic",
            text: "DCP Commands\n  /dcp stats",
            metadata: { dcp: true, ignored: true },
            time: { created: new Date(3000) },
        } as unknown as SessionMessage.Info,
    ] as SessionMessage.Info[]

    const native = [
        nativeUser("msg_u", "question"),
        nativeUser("msg_notice", "DCP Commands\n  /dcp stats"),
    ]
    const view = project(native, entries, SESSION)

    // Not projected into DCP's view...
    assert.deepEqual(
        view.messages.map((message) => message.info.id),
        ["msg_u"],
    )
    // ...and dropped from the request the model actually receives, so the agent
    // cannot answer DCP's own output.
    const restored = view.restore()
    assert.deepEqual(
        restored.map((message) => message.id),
        ["msg_u"],
    )
    assert.ok(!JSON.stringify(restored).includes("DCP Commands"))
})
