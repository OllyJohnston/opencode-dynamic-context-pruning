/** @jsxImportSource @opentui/solid */

import type { Plugin } from "@opencode/plugin/tui"
import { setup } from "./lib/v2/tui"

/**
 * TUI part for OpenCode V2.
 *
 * Only the V2 `setup` entry is exported. The inherited V1 `tui(api)` function
 * registered the same `dcp.panel` command with `slashName: "dcp"`, so when a
 * host invoked both, `/dcp` appeared twice in the palette. V2 hosts use
 * `setup`; V1 continues to use its own command handling.
 */
export default {
    id: "opencode-dcp",
    setup,
} satisfies Plugin.Definition
