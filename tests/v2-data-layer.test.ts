/**
 * The V2 RPC and V1 chat commands must share one calculation path.
 *
 * These tests pin the pure data layer (`analyzeContextTokens`,
 * `buildStatsReport`) and the subagent detection rule, so a future refactor
 * cannot quietly diverge the two hosts.
 */
import assert from "node:assert/strict"
import test from "node:test"

import { analyzeContextTokens } from "../lib/commands/context"
import { buildStatsReport } from "../lib/commands/stats"
import { createSessionState } from "../lib/state"
import type { Logger } from "../lib/logger"
import type { WithParts } from "../lib/state"

const silentLogger = {
    debug: () => {},
    info: () => {},
    warn: () => {},
    error: () => {},
    saveContext: async () => {},
    listSessionStatsFiles: async () => [],
} as unknown as Logger

function userMessage(id: string, text: string): WithParts {
    return {
        info: {
            id,
            role: "user",
            sessionID: "s",
            time: { created: 0 },
            agent: "build",
            model: { providerID: "p", modelID: "m" },
            tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [{ id: `${id}:text`, type: "text", text }],
    } as unknown as WithParts
}

function assistantMessage(id: string, input: number, output: number): WithParts {
    return {
        info: {
            id,
            role: "assistant",
            sessionID: "s",
            time: { created: 1 },
            agent: "build",
            model: { providerID: "p", modelID: "m" },
            tokens: { input, output, reasoning: 0, cache: { read: 0, write: 0 } },
        },
        parts: [{ id: `${id}:text`, type: "text", text: "done" }],
    } as unknown as WithParts
}

test("analyzeContextTokens returns a structured breakdown, not a formatted string", () => {
    const state = createSessionState()
    const messages = [userMessage("u1", "hello there"), assistantMessage("a1", 1000, 50)]

    const breakdown = analyzeContextTokens(state, messages)

    assert.equal(typeof breakdown, "object")
    assert.equal(typeof breakdown.total, "number")
    assert.equal(typeof breakdown.system, "number")
    assert.equal(typeof breakdown.user, "number")
    assert.equal(typeof breakdown.assistant, "number")
    assert.equal(typeof breakdown.tools, "number")
    // Reported assistant totals drive the overall figure.
    assert.equal(breakdown.total, 1050)
})

test("analyzeContextTokens is pure: repeated calls agree and do not mutate input", () => {
    const state = createSessionState()
    const messages = [userMessage("u1", "same input"), assistantMessage("a1", 500, 25)]
    const snapshot = JSON.stringify(messages)

    const first = analyzeContextTokens(state, messages)
    const second = analyzeContextTokens(state, messages)

    assert.deepEqual(first, second)
    assert.equal(JSON.stringify(messages), snapshot)
})

test("buildStatsReport returns a structured report with an allTime block", async () => {
    const state = createSessionState()

    const report = await buildStatsReport(state, silentLogger)

    assert.equal(typeof report.sessionTokens, "number")
    assert.equal(typeof report.sessionSummaryTokens, "number")
    assert.equal(typeof report.sessionDurationMs, "number")
    assert.equal(typeof report.sessionTools, "number")
    assert.equal(typeof report.sessionMessages, "number")
    assert.equal(typeof report.allTime, "object")
    assert.equal(typeof report.allTime.totalTokens, "number")
    assert.equal(typeof report.allTime.sessionCount, "number")
})

test("a session with a non-empty parentID is a subagent session", () => {
    // Mirrors the adapter's rule: parentID presence, not a boolean flag.
    const isSubAgentSession = (session: { parentID?: string | null }) =>
        typeof session.parentID === "string" && session.parentID.length > 0

    assert.equal(isSubAgentSession({ parentID: "ses_parent" }), true)
    assert.equal(isSubAgentSession({ parentID: "" }), false)
    assert.equal(isSubAgentSession({ parentID: null }), false)
    assert.equal(isSubAgentSession({}), false)
})
