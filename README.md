# Dynamic Context Pruning Plugin Extended (OpenCode V1 + V2)

[![ko-fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/dansmolsky)
[![GitHub](https://img.shields.io/badge/github-OllyJohnston%2Fopencode--dynamic--context--pruning-181717?logo=github)](https://github.com/OllyJohnston/opencode-dynamic-context-pruning/tree/message-anchoring-clean)

Automatically reduces token usage in OpenCode by managing conversation context.

> This fork is not published to npm. Install it from GitHub — see [Installation](#installation).

![DCP in action](assets/images/dcp-hero.png)

## Compatibility

Supports both OpenCode **V1** (hook API) and **V2** (plugin parts). One package ships both:

| | OpenCode V1 | OpenCode V2 |
| --- | --- | --- |
| Entry points | `.` | `.` (server) + `./tui` (panel) |
| Config key | `plugin` | `plugins` |
| Slash commands | `/dcp context`, `stats`, `sweep`, `manual`, `compress`, `decompress`, `recompress` | `/dcp` opens the panel |
| Output | chat notifications and toasts | TUI panel, RPC snapshot |

Under V2:

- **Output lives in the TUI panel.** V2 has no model-invisible chat channel — `synthetic()` text enters the model's context — so DCP keeps chat clean and surfaces status, context and stats in the panel instead.
- **`/dcp` opens the panel.** The panel exposes Context, Stats, the manual-mode toggle and Compress. Slash arguments are accepted but unused.
- **Server-side subcommand dispatch is V1-only for now.** `/dcp sweep`, `/dcp decompress` and `/dcp recompress` are not wired under V2; use the panel actions instead.
- **RPC methods** `dcp.status`, `dcp.snapshot`, `dcp.manual` and `dcp.compress` are registered on the plugin server, for hosts and scripts.
- **Subagents** are detected via `session.parentID` and skipped unless `experimental.allowSubAgents` is enabled.

## How This Fork Differs

This repository is a fork of [Opencode-DCP/opencode-dynamic-context-pruning](https://github.com/Opencode-DCP/opencode-dynamic-context-pruning), maintained by [OllyJohnston](https://github.com/OllyJohnston). It exists to make autonomous compression reliable on smaller and mid-size models — it was originally hardened against **Qwen 3.6**, which lost track of message IDs and chose fragmented ranges under the upstream design. Upstream is tracked selectively: individual upstream fixes are cherry-picked rather than merged wholesale.

### Compression engine

The injection engine and prompts were substantially reworked:

- **Header-style anchoring.** Message IDs and system reminders now sit at the *start* of each message instead of the end, so the model reads a message's `mNNNN`/`bN` anchor *before* its content. This removes the "back-to-front" confusion and start/end swaps that made `compress` select the wrong ranges.
- **Token-aware thresholds.** Triggers are percentages of the live model context window (`maxContextLimit: "60%"`, `minContextLimit: "40%"`) rather than fixed token counts, with optional per-model overrides (`modelMaxLimits` / `modelMinLimits`). The usable budget is derived from the model limit as `context − output`.
- **Base + incremental token counting.** Current usage is anchored to the latest assistant message's reported tokens and incremented for messages after it, rather than trusting a single reported total; the cache-token double-count that could fire premature nudges has been removed.
- **Summary buffer.** Tokens held in active summaries extend the effective max threshold, so DCP's own compressions do not immediately re-trigger nudges.
- **Contiguous "visual filter" sweeps.** Prompts force compression from the top of the window, starting immediately after the most recent summary block, so history stays `[summaries] → [active discussion]` instead of fragments.
- **Compression-first policy.** A mandatory post-compression STOP rule and high-authority nudges ("CRITICAL WARNING", "MANDATORY RECOVERY") ensure the model compresses before continuing.
- **Anti-hallucination ID rules.** Strict "never guess or numerically increment IDs" rules, with arithmetic-verified boundaries and a fixed 5-message safety gap at the bottom of history.
- **Parse-safe payloads.** The compress tool description and range prompt both require JSON-escaped summaries and cap each summary at roughly 5 KB, splitting long ranges into multiple entries. The host parses tool arguments before the plugin runs, so one malformed string silently discards the whole call.

### Other differences

- **More aggressive compression defaults**, deliberate for small-context windows:

  | Setting | This fork | Upstream |
  | --- | --- | --- |
  | `compress.maxContextLimit` | `"60%"` | `100000` |
  | `compress.minContextLimit` | `"40%"` | `50000` |
  | `compress.nudgeFrequency` | `2` | `5` |
  | `compress.iterationNudgeThreshold` | `3` | `15` |
  | `compress.nudgeForce` | `"strong"` | `"soft"` |

- **Automatic updates removed.** The auto-update subsystem is omitted, so a forked checkout is never replaced by an npm release.
- **V2 adapter and TUI panel included.** Upstream's V2 server adapter (`lib/v2`) and TUI panel (`lib/tui`) are ported, so DCP works under V2 as well as V1. Beyond the port, this fork adds:
  - **A working panel action set** — Context, Stats, manual-mode toggle and a Compress action that triggers a real compression.
  - **Pruned messages actually leave the request.** V2 projection rebuilds messages from a restore step; without an explicit removal set, compressed messages were re-emitted and context never shrank.
  - **A single `/dcp` entry.** Only the V2 `setup` export is registered, so the palette no longer lists `/dcp` twice.
  - **Build and packaging fixes** — the build no longer deletes `dist/`, so a restart during a build cannot leave a plugin that silently fails to load.
  - **Upstream fixes cherry-picked selectively** — Windows path normalisation, `compress-pending` reset, primary-prompt internal-agent detection, and trailing `mNNNN`/message-id suffix stripping.

  The sandbox/lab/logger test harness (`scripts/sandbox`, `tests/lab`, `tests/logger`) is still not included.

> [!NOTE]
> These defaults are deliberate for small (~100k) context windows. On a large-context model, raise `compress.maxContextLimit` and `compress.minContextLimit` (or set absolute token counts) to match upstream.

## Installation

The fork's default branch is [`message-anchoring-clean`](https://github.com/OllyJohnston/opencode-dynamic-context-pruning/tree/message-anchoring-clean). The `master` branch still holds the old upstream merge base and is not used.

With the OpenCode V2 CLI:

```bash
opencode plugin add github:OllyJohnston/opencode-dynamic-context-pruning
```

`plugin add` installs the package and writes it into the global configuration. Older CLIs used `opencode plugin <spec> --global` instead.

The package builds itself on install via the `prepare` script. If your installer skips lifecycle scripts, the plugin will fail to load with `ENOENT ... dist/index.js` — build once in the checkout:

```bash
npm install && npm run build
```

For a local checkout, point the config at the directory. The config key differs by version — V2 uses **`plugins`**, V1 used `plugin`:

```jsonc
{
  // OpenCode V2
  "plugins": ["/absolute/path/to/opencode-dynamic-context-pruning"]
}
```

```jsonc
{
  // OpenCode V1
  "plugin": ["/absolute/path/to/opencode-dynamic-context-pruning"]
}
```

> [!IMPORTANT]
> OpenCode V2 keeps a long-lived background server. After changing plugin code, a new terminal alone is not enough — run `opencode service restart` (or use `opencode --standalone`), otherwise the old plugin stays loaded and your changes appear to have no effect.

## How It Works

DCP reduces context size through a compress tool and automatic cleanup. Your session history is never modified — DCP replaces pruned content with placeholders before sending requests to your LLM.

### Compress

Compress is a tool exposed to your model that replaces closed, stale conversation content with high-fidelity technical summaries. You can think of this as a much smarter version of Opencode's compaction process. Instead of triggering statically when your session reaches its maximum context and on the entire coding session, Compress allows the model to pick when to activate based on task completion, and to only compress the specific messages that are no longer needed verbatim.

DCP supports two compression modes:

- `range` mode compresses contiguous spans of conversation into one or more summaries.
- `message` mode (experimental) compresses individual raw messages independently, letting the model manage context much more surgically.

In `range` mode, when a new compression overlaps an earlier one, the earlier summary is nested inside the new one so information is preserved through layers of compression rather than diluted away. In both modes, protected tool outputs (such as subagents and skills) and protected file patterns are kept in compression summaries, ensuring that the most important information is never lost. You can also enable `protectUserMessages` to preserve your messages verbatim during compression, though note that large prompts (e.g. copy-pasting log files in the prompt) will then never be compressed away.

### Deduplication

Identifies repeated tool calls (same tool, same arguments) and keeps only the most recent output. Recalculated when the compress tool runs, so prompt cache is only impacted alongside compression.

### Purge Errors

Prunes inputs from errored tool calls after a configurable number of turns (default: 4). Error messages are preserved; only the potentially large input content is removed. Recalculated on compress tool use.

## Configuration

DCP uses its own config file, searched in order:

1. Global: `~/.config/opencode/dcp.jsonc` (or `dcp.json`), created automatically on first run
2. Custom config directory: `$OPENCODE_CONFIG_DIR/dcp.jsonc` (or `dcp.json`), if `OPENCODE_CONFIG_DIR` is set
3. Project: `.opencode/dcp.jsonc` (or `dcp.json`) in your project's `.opencode` directory

Each level overrides the previous, so project settings take priority over global. Restart OpenCode after making config changes.

> [!NOTE]
> If you use models with smaller context windows, such as GitHub Copilot models or local models, lower `compress.minContextLimit` and `compress.maxContextLimit` in your configuration to match the available context.

> [!IMPORTANT]
> Defaults are applied automatically. Expand this if you want to review or override settings.

<details>
<summary><strong>Default Configuration</strong> (click to expand)</summary>

```jsonc
{
    "$schema": "https://raw.githubusercontent.com/OllyJohnston/opencode-dynamic-context-pruning/message-anchoring-clean/dcp.schema.json",
    // Enable or disable the plugin
    "enabled": true,
    // Enable debug logging to ~/.config/opencode/logs/dcp/
    "debug": false,
    // Notification display: "off", "minimal", or "detailed"
    "pruneNotification": "detailed",
    // Notification type: "chat" (in-conversation) or "toast" (system toast)
    "pruneNotificationType": "chat",
    // Slash commands configuration
    "commands": {
        "enabled": true,
        // Additional tools to protect from pruning via commands (e.g., /dcp sweep)
        "protectedTools": [],
    },
    // Manual mode: disables autonomous context management,
    // tools only run when explicitly triggered via /dcp commands
    "manualMode": {
        "enabled": false,
        // When true, automatic cleanup (deduplication, purgeErrors)
        // still runs even in manual mode
        "automaticStrategies": true,
    },
    // Protect from pruning for <turns> message turns past tool invocation
    "turnProtection": {
        "enabled": false,
        "turns": 4,
    },
    // Experimental settings
    "experimental": {
        // Allow DCP processing in subagent sessions
        "allowSubAgents": false,
        // Enable user-editable prompt overrides under dcp-prompts directories
        // When false (default), prompt override files/directories are ignored
        "customPrompts": false,
    },
    // Protect file operations from pruning via glob patterns
    // Patterns match tool parameters.filePath (e.g. read/write/edit)
    "protectedFilePatterns": [],
    // Unified context compression tool and behavior settings
    "compress": {
        // Compression mode: "range" (compress spans into block summaries)
        // or experimental "message" (compress individual raw messages)
        "mode": "range",
        // Permission mode: "allow" (no prompt), "ask" (prompt), "deny" (tool not registered)
        "permission": "allow",
        // Show compression content in a chat notification
        "showCompression": false,
        // Let active summary tokens extend the effective maxContextLimit
        "summaryBuffer": true,
        // Critical upper threshold: above this, DCP injects urgent
        // compression nudges (based on nudgeFrequency), so compression is
        // much more likely. Accepts: number or "X%" of model context window.
        "maxContextLimit": "60%",
        // Below threshold for reminder nudges: below this, turn/iteration
        // reminders are off (compression less likely). At/above this, reminders
        // are on. Accepts: number or "X%" of model context window.
        "minContextLimit": "40%",
        // Optional per-model override for maxContextLimit by providerID/modelID.
        // If present, this wins over the global maxContextLimit.
        // Accepts: number or "X%".
        // Example:
        // "modelMaxLimits": {
        //     "openai/gpt-5.3-codex": 120000,
        //     "anthropic/claude-sonnet-4.6": "80%"
        // },
        // Optional per-model override for minContextLimit.
        // If present, this wins over the global minContextLimit.
        // "modelMinLimits": {
        //     "openai/gpt-5.3-codex": 50000,
        //     "anthropic/claude-sonnet-4.6": "25%"
        // },
        // How often the context-limit nudge fires after threshold met (1 = every fetch, 5 = every 5th)
        // For smaller models (100k ctx) this needs to be much more frequent due to how quickly context fills up
        "nudgeFrequency": 2,
        // Start adding compression reminders after this many
        // user turns have happened since last compression
        // For smaller models (100k ctx) this needs to be much more frequent
        "iterationNudgeThreshold": 3,
        // Controls nudge placement and visibility:
        // Smaller models (100k ctx) need strong nudges due to criticality of noticing it
        // "strong" = Prepend to User message as a header (High visibility/Anchoring)
        // "soft" = Append to Assistant message as a footer (Legacy style)
        "nudgeForce": "strong",
        // Tool names whose completed outputs are appended to the compression
        "protectedTools": [],
        // Preserve text wrapped in <protect>...</protect> when compressed
        "protectTags": false,
        // Preserve your messages during compression.
        // Warning: large copy-pasted prompts will never be compressed away
        "protectUserMessages": false,
    },
    // Automatic pruning strategies
    "strategies": {
        // Remove duplicate tool calls (same tool with same arguments)
        "deduplication": {
            "enabled": true,
            // Additional tools to protect from pruning
            "protectedTools": [],
        },
        // Prune tool inputs for errored tools after X turns
        "purgeErrors": {
            "enabled": true,
            // Number of turns before errored tool inputs are pruned
            "turns": 4,
            // Additional tools to protect from pruning
            "protectedTools": [],
        },
    },
}
```

</details>

### Commands

On **V1**, `/dcp` is a slash command with subcommands:

- `/dcp` — Shows available DCP commands
- `/dcp context` — Shows a breakdown of your current session's token usage by category (system, user, assistant, tools, etc.) and how much has been saved through pruning.
- `/dcp stats` — Shows cumulative pruning statistics across all sessions.
- `/dcp sweep` — Prunes all tools since the last user message. Accepts an optional count: `/dcp sweep 10` prunes the last 10 tools. Respects `commands.protectedTools`.
- `/dcp manual [on|off]` — Toggle manual mode or set explicit state. When on, the AI will not autonomously use context management tools.
- `/dcp compress [focus]` — Trigger a single compress tool execution. Optional focus text directs what content to compress, following the active `compress.mode`.
- `/dcp decompress <n>` — Restore a specific active compression by ID (for example `/dcp decompress 2`). Running without an argument shows available compression IDs, token sizes, and topics.
- `/dcp recompress <n>` — Re-apply a user-decompressed compression by ID (for example `/dcp recompress 2`). Running without an argument shows recompressible IDs, token sizes, and topics.

On **V2**, `/dcp` opens the panel instead of printing to chat. The panel is the whole surface:

- **Context** — the same token breakdown `/dcp context` shows on V1.
- **Stats** — session and all-time pruning statistics.
- **Manual mode** — toggle autonomous context management on or off.
- **Compress** — trigger a manual compression.

The panel is backed by the plugin server's RPC methods (`dcp.status`, `dcp.snapshot`, `dcp.manual`, `dcp.compress`), so the same data is available to scripts.

### Prompt Overrides

DCP exposes six editable prompts:

- `system`
- `compress-range`
- `compress-message`
- `context-limit-nudge`
- `turn-nudge`
- `iteration-nudge`

This feature is disabled by default. Set `experimental.customPrompts` to `true` in your DCP config to activate it.

When enabled, managed defaults are written to `~/.config/opencode/dcp-prompts/defaults/` as plain-text prompt files. A single `README.md` in that directory explains each prompt and how to create overrides.

To customize behavior, add a file with the same name under an overrides directory and edit it as plain text.

To reset an override, delete the matching file from your overrides directory.

### Protected Tools

By default, these tools are always protected from pruning:
`task`, `skill`, `todowrite`, `todoread`, `compress`, `batch`, `plan_enter`, `plan_exit`, `write`, `edit`

The `protectedTools` arrays in `commands` and `strategies` add to this default list.

For the `compress` tool, `compress.protectedTools` ensures specific tool outputs are appended to the compressed summary. By default it includes `task`, `skill`, `todowrite`, and `todoread`.

## Impact on Prompt Caching

LLM providers cache prompts based on exact prefix matching. When DCP prunes content, it changes messages, which invalidates cached prefixes from that point forward.

**Trade-off:** You lose some cache reads but gain token savings from reduced context size and fewer hallucinations from stale context. In most cases, especially in long sessions, the savings outweigh the cache miss cost.

> [!NOTE]
> In testing, cache hit rates were approximately 85% with DCP vs 90% without.

**No impact for:**

- **Request-based billing** — Providers like GitHub Copilot that charge per request, not tokens.
- **Uniform token pricing** — Providers like Cerebras that bill cached and uncached tokens at the same rate.

## License

AGPL-3.0-or-later
