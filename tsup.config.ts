import { defineConfig } from "tsup"

export default defineConfig({
    entry: ["index.ts"],
    format: ["esm"],
    dts: false,
    // Do not wipe dist before writing: the host loads dist/index.js from this
    // directory, so a clean creates a window where a restart fails with ENOENT.
    clean: false,
    sourcemap: true,
    noExternal: ["jsonc-parser"], // Bundle this to fix its broken ESM imports
})
