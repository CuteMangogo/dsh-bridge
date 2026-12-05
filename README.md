# dsh-bridge

A **zero-dependency, pure Node.js ESM** MCP (`Model Context Protocol`) stdio bridge that lets a host agent orchestrator (such as Google Antigravity) delegate long-running engineering tasks to a local **DeepSeek Harness (DSH)** worker runtime.

---

## Why `dsh-bridge`?

- **Zero external dependencies**: Pure Node.js ESM (`node >= 20`) — no `npm install` required.
- **Strict stdio protocol hygiene**: `stdout` emits only JSON-RPC frames (`newline` & `Content-Length` framing supported); all diagnostics go to `data/logs/bridge.log` and `stderr`.
- **True persistent multi-turn sessions**: Resumes real DSH sessions via `--session-id` inside isolated per-task workspaces (`~/.dsh/antigravity-workspace/<task_name>`), with per-session file locks (`locks/`).
- **Direct process tree control**: Launches DSH Electron directly with `ELECTRON_RUN_AS_NODE=1` (falling back to `dsh.cmd`), enforcing hard timeouts, idle timeouts, and clean process-tree termination on cancellation.
- **Anti-degradation session rotation**: Tracks turn count and reply size, surfacing `rotation_recommended: true` and providing `dsh_rotate_session` to hand off a structured `handoff_summary` to a fresh worker in the same workspace.
- **Charter-enforced quality rules**: Automatically prepends `charter.md` on the first turn of every new session.

---

## Exposed MCP Tools (7)

| Tool | Description |
| --- | --- |
| `dsh_create_session` | Create a new isolated DSH worker session with `charter.md` injected on turn 1 |
| `dsh_send_message` | Send follow-up instructions or review feedback to an existing `session_id` |
| `dsh_rotate_session` | Start a fresh session in the same workspace with a `handoff_summary` when context grows long |
| `dsh_list_sessions` | List tracked sessions, status, turn counts, and workspace paths |
| `dsh_get_session_log` | Read bounded session transcript/log output for independent verification |
| `dsh_close_session` | Close and archive a completed bridge session |
| `dsh_bridge_doctor` | Read-only environment, launcher, credential, and headless profile health check |

---

## Architecture

```text
+-----------------------------------+          JSON-RPC over stdio           +-----------------------------------+
| Host Orchestrator                 |  <---------------------------------->  | dsh-bridge (src/server.mjs)       |
| (Antigravity / MCP Client)        |                                        |  - src/tools.mjs (7 MCP tools)    |
+-----------------------------------+                                        |  - src/store.mjs (sessions/locks) |
                                                                             |  - src/patch.mjs (headless yaml)  |
                                                                             |  - src/dsh.mjs   (process runner) |
                                                                             +-----------------+-----------------+
                                                                                               | spawn (ELECTRON_RUN_AS_NODE=1)
                                                                                               v
                                                                             +-----------------------------------+
                                                                             | Local DeepSeek Harness (DSH CLI)  |
                                                                             | Isolated per-task workspace       |
                                                                             +-----------------------------------+
```

---

## Directory Structure

```text
dsh-bridge/
├── package.json
├── charter.md                          # Worker charter injected on turn 1
├── config/
│   └── bridge.config.example.json      # Example overrides (copy to bridge.config.json)
├── src/
│   ├── server.mjs                      # MCP stdio JSON-RPC server
│   ├── tools.mjs                       # 7 MCP tool handlers
│   ├── dsh.mjs                         # DSH CLI subprocess & timeout manager
│   ├── store.mjs                       # Persistent session store & locks
│   ├── patch.mjs                       # Headless profile patch generator
│   ├── paths.mjs                       # Dynamic path & env resolution
│   ├── log.mjs                         # Rotating file/stderr logger
│   └── util.mjs                        # Helpers
├── scripts/
│   ├── doctor.mjs                      # CLI environment diagnostic
│   └── sync-plugin.mjs                 # Materialize/install Antigravity plugin folder
├── plugin/                             # Ready-to-install Antigravity plugin layout
│   ├── plugin.json
│   ├── mcp_config.json
│   ├── rules/AGENTS.md
│   └── ...
└── tests/
    ├── test_unit.mjs                   # Offline unit test suite
    ├── test_bridge.mjs                 # Live E2E MCP + DSH test suite
    └── test_installed_plugin.mjs       # Installed plugin smoke test
```

---

## Configuration

All paths resolve dynamically from `os.homedir()` and `%LOCALAPPDATA%` by default (`src/paths.mjs`).  
To customize binaries, model provider, timeouts, or concurrency:

1. Copy `config/bridge.config.example.json` to `config/bridge.config.json` and edit as needed, **or**
2. Set environment variables (`DSH_BRIDGE_DSH_EXE`, `DSH_BRIDGE_DSH_HOME`, `DSH_BRIDGE_WORKSPACE_ROOT`, `DSH_BRIDGE_PROVIDER`, `DSH_BRIDGE_MODEL`, etc.).

---

## Installation & Testing

```bash
# Run offline unit tests
npm run test:unit

# Check local DSH environment
npm run doctor

# Build and install into ~/.gemini/config/plugins/dsh-bridge
npm run install-plugin
```

---

## License

[MIT](LICENSE) © 2026 CuteMangogo
