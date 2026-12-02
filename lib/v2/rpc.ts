/**
 * V2 RPC surface for DCP.
 *
 * Exposes the same pure data layer the V1 chat commands use
 * (`analyzeContextTokens`, `buildStatsReport`) so there is exactly one
 * calculation path for both hosts.
 *
 * Schemas are plain JSON Schema: RPC definitions must be portable, so they
 * cannot depend on the host's bundled zod instance.
 */

const emptyObject = {
    type: "object",
    properties: {},
    additionalProperties: false,
} as const

const sessionInput = {
    type: "object",
    properties: { sessionID: { type: "string" } },
    required: ["sessionID"],
    additionalProperties: false,
} as const

const contextOutput = {
    type: "object",
    properties: {
        system: { type: "number" },
        user: { type: "number" },
        assistant: { type: "number" },
        tools: { type: "number" },
        toolCount: { type: "number" },
        toolsInContextCount: { type: "number" },
        prunedTokens: { type: "number" },
        prunedToolCount: { type: "number" },
        prunedMessageCount: { type: "number" },
        total: { type: "number" },
    },
    required: [
        "system",
        "user",
        "assistant",
        "tools",
        "toolCount",
        "toolsInContextCount",
        "prunedTokens",
        "prunedToolCount",
        "prunedMessageCount",
        "total",
    ],
    additionalProperties: false,
} as const

const statsOutput = {
    type: "object",
    properties: {
        sessionTokens: { type: "number" },
        sessionSummaryTokens: { type: "number" },
        sessionDurationMs: { type: "number" },
        sessionTools: { type: "number" },
        sessionMessages: { type: "number" },
        allTime: {
            type: "object",
            properties: {
                totalTokens: { type: "number" },
                totalTools: { type: "number" },
                totalMessages: { type: "number" },
                sessionCount: { type: "number" },
            },
            required: ["totalTokens", "totalTools", "totalMessages", "sessionCount"],
            additionalProperties: false,
        },
    },
    required: [
        "sessionTokens",
        "sessionSummaryTokens",
        "sessionDurationMs",
        "sessionTools",
        "sessionMessages",
        "allTime",
    ],
    additionalProperties: false,
} as const

export const rpc = {
    id: "dcp",
    methods: {
        status: {
            input: emptyObject,
            output: {
                type: "object",
                properties: { enabled: { type: "boolean" } },
                required: ["enabled"],
                additionalProperties: false,
            },
        },
        snapshot: {
            input: sessionInput,
            output: {
                type: "object",
                properties: {
                    manualMode: { type: "boolean" },
                    canCompress: { type: "boolean" },
                    isSubAgent: { type: "boolean" },
                    blockedReason: { type: "string" },
                    context: contextOutput,
                    stats: statsOutput,
                },
                required: ["manualMode", "canCompress", "isSubAgent", "context", "stats"],
                additionalProperties: false,
            },
        },
        manual: {
            input: {
                type: "object",
                properties: {
                    sessionID: { type: "string" },
                    enabled: { type: "boolean" },
                },
                required: ["sessionID", "enabled"],
                additionalProperties: false,
            },
            output: emptyObject,
        },
        compress: {
            input: {
                type: "object",
                properties: {
                    sessionID: { type: "string" },
                    focus: { type: "string" },
                },
                required: ["sessionID"],
                additionalProperties: false,
            },
            output: {
                type: "object",
                properties: {
                    started: { type: "boolean" },
                    reason: { type: "string" },
                },
                required: ["started"],
                additionalProperties: false,
            },
        },
    },
    events: {},
} as const
