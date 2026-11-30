// OpenCode V2 entrypoint for a plugin directory.
// The default export is the `{ id, setup, server }` definition from dist, which
// serves V1 hosts (callable) and V2 hosts (`.setup()`).
export { default } from "./dist/index.js"
