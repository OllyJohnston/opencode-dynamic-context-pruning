/**
 * Guards the V1 API surface while adding V2 support.
 *
 * The V2 port added optional trailing parameters to `prune`,
 * `injectCompressNudges` and `stripHallucinations`. Existing V1 callers must
 * keep working with their original argument counts and behaviour.
 */
import assert from "node:assert/strict"
import test from "node:test"

import * as hooks from "../lib/hooks"
import { prune } from "../lib/messages/prune"
import { injectCompressNudges } from "../lib/messages/inject/inject"
import { stripHallucinations } from "../lib/messages/utils"
import { createSessionState } from "../lib/state"
import type { PluginConfig } from "../lib/config"
import type { Logger } from "../lib/logger"
import type { WithParts } from "../lib/state"

const silentLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    saveContext: async () => {},
} as unknown as Logger

// Built structurally: importing `defaultConfig` at runtime pulls in
// jsonc-parser's broken ESM build under tsx.
const config: PluginConfig = {
    enabled: true,
    debug: false,
    pruneNotification: "off",
    pruneNotificationType: "chat",
    commands: { enabled: true, protectedTools: [] },
    manualMode: { enabled: false, automaticStrategies: true },
    turnProtection: { enabled: false, turns: 4 },
    experimental: { allowSubAgents: false, customPrompts: false },
    protectedFilePatterns: [],
    compress: {
        mode: "range",
        permission: "allow",
        showCompression: false,
        summaryBuffer: true,
        maxContextLimit: 100000,
        minContextLimit: 50000,
        nudgeFrequency: 2,
        iterationNudgeThreshold: 3,
        nudgeForce: "strong",
        protectedTools: [],
        protectTags: false,
        protectUserMessages: false,
    },
    strategies: {
        deduplication: { enabled: true, protectedTools: [] },
        purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
    },
}

function withText(text: string): WithParts {
    return {
        info: {
            id: "m1",
            role: "user",
            sessionID: "s",
            time: { created: 0 },
            agent: "build",
            model: { providerID: "p", modelID: "m" },
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [{ id: "m1:text", type: "text", text }],
    } as unknown as WithParts
}

test("prune works with the original 4-argument V1 call", () => {
    const state = createSessionState()
    const messages: WithParts[] = [withText("hello")]
    assert.doesNotThrow(() => prune(state, silentLogger, config, messages))
})

test("prune accepts the optional V2 summaryBase as a 5th argument", () => {
    const state = createSessionState()
    const messages: WithParts[] = [withText("hello")]
    const summaryBase = withText("")
    assert.doesNotThrow(() => prune(state, silentLogger, config, messages, summaryBase))
})

test("injectCompressNudges defaults createAnchors to true (V1 behaviour)", () => {
    // createAnchors defaults true: with no anchors and manual mode off, the
    // function proceeds past the early-return and does not throw.
    const state = createSessionState()
    state.sessionId = "s"
    const messages: WithParts[] = [withText("hello")]
    const prompts = {
        contextLimitNudge: "",
        turnNudge: "",
        iterationNudge: "",
    } as never
    assert.doesNotThrow(() =>
        injectCompressNudges(state, config, silentLogger, messages, prompts),
    )
})

test("injectCompressNudges accepts an explicit createAnchors=false (V2 compaction)", () => {
    const state = createSessionState()
    state.sessionId = "s"
    const messages: WithParts[] = [withText("hello")]
    const prompts = {
        contextLimitNudge: "",
        turnNudge: "",
        iterationNudge: "",
    } as never
    assert.doesNotThrow(() =>
        injectCompressNudges(state, config, silentLogger, messages, prompts, undefined, false),
    )
})

test("stripHallucinations keeps the 1-argument V1 call and accepts a format", () => {
    const messages: WithParts[] = [withText("answer\nm0042</parameter>")]
    assert.doesNotThrow(() => stripHallucinations(messages))
    const text = (messages[0]!.parts[0] as { text: string }).text
    assert.ok(!text.includes("m0042"))
    assert.ok(!text.includes("</parameter>"))

    // Explicit format argument is accepted and behaves the same for V1 text.
    const messages2: WithParts[] = [withText("answer\nm0043</parameter>")]
    assert.doesNotThrow(() => stripHallucinations(messages2, "compact"))
    assert.ok(!(messages2[0]!.parts[0] as { text: string }).text.includes("m0043"))
})

test("hooks.ts re-exports the V2 helpers without changing V1 exports", () => {
    assert.equal(typeof hooks.createSystemPromptHandler, "function")
    assert.equal(typeof hooks.createChatMessageTransformHandler, "function")
    assert.equal(typeof hooks.createCommandExecuteHandler, "function")
    assert.equal(typeof hooks.createTextCompleteHandler, "function")
    assert.equal(typeof hooks.createEventHandler, "function")
    // Newly surfaced for the V2 adapter:
    assert.equal(typeof hooks.syncCompressPermissionState, "function")
    assert.equal(typeof hooks.cacheSystemPromptTokens, "function")
    assert.equal(typeof hooks.filterMessagesInPlace, "function")
    assert.equal(typeof hooks.stripStaleMetadata, "function")
    assert.equal(typeof hooks.sendUnifiedNotification, "function")
})
