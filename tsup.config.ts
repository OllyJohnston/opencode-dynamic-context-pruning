import { defineConfig } from "tsup"

export default defineConfig({
    entry: ["index.ts", "tui.tsx"],
    format: ["esm"],
    dts: false,
    // Do not wipe dist before writing: the host loads dist/index.js from this
    // directory, so a clean creates a window where a restart fails with ENOENT.
    clean: false,
    sourcemap: true,
    esbuildOptions(options) {
        // The TUI entry is TSX compiled against @opentui/solid's JSX runtime.
        options.jsx = "automatic"
        options.jsxImportSource = "@opentui/solid"
    },
    // Host-supplied or peer-provided at runtime; never bundle them.
    external: ["solid-js", "solid-js/web", "@opentui/core", "@opentui/solid", "@opencode/plugin", "@opencode-ai/plugin", "@opencode/ai", "@opencode/client", "@opencode/schema"],
    noExternal: ["jsonc-parser"], // Bundle this to fix its broken ESM imports
})
