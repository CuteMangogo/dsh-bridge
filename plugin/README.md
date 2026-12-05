# dsh-bridge (Antigravity Plugin Package)

Installable plugin bundle for Antigravity (`~/.gemini/config/plugins/dsh-bridge/`).

* **MCP server entry**: `src/server.mjs` (stdio JSON-RPC, zero external npm dependencies)
* **Manifest**: `plugin.json` / `mcp_config.json` (uses `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`)
* **Interpreter**: Uses `node` on `PATH` by default (or run `node scripts/sync-plugin.mjs` to bind your local DSH bundled `node.exe`)

## Quick Install

Copy `config/bridge.config.example.json` to `config/bridge.config.json` if you need custom path overrides, then copy `plugin/` into `~/.gemini/config/plugins/dsh-bridge/` (or run `node scripts/sync-plugin.mjs --install`).

Verify installation via MCP tool call:

```json
{ "name": "dsh_bridge_doctor", "arguments": {} }
```
