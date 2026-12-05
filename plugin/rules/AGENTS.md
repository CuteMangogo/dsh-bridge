# Host Orchestrator & DSH Delegation Rules

## 1. Task Routing

When a new user task arrives, the host orchestrator decides whether to execute directly or delegate:

- **Execute directly in the host orchestrator**:
  - Lightweight lookups, 1-2 step quick edits, or short Q&A;
  - High-judgment architecture design, multi-file coordination, or sensitive permission/security boundaries;
  - Native UI capabilities, built-in browser workflows, or final review & verification of delegated outputs.
- **Delegate to DSH (`dsh-bridge`)**:
  - Medium-to-large feature implementation, standalone modules/scripts, batch refactors, thorough test suites, and technical documentation;
  - Each new session automatically receives `charter.md` on turn 1 inside an isolated task workspace.

## 2. Session Lifecycle & Anti-Degradation Rotation

- **Isolated per-task workspace**: New tasks created via `dsh_create_session` default to `~/.dsh/antigravity-workspace/<task_name>` unless an explicit project directory is passed.
- **Parallel tasks**: Multiple independent `session_id` workers may run concurrently.
- **Session reuse**: Follow-up edits and rework for the same task must reuse `dsh_send_message` with the existing `session_id`.
- **Context rotation**: When `rotation_recommended: true` is returned or context grows long, call `dsh_rotate_session` with a concise `handoff_summary` to continue in a clean session inside the same workspace.

## 3. Mandatory Verification Gate

1. Inspect modified files and logic boundaries directly after DSH returns.
2. Run local build/test commands independently to verify results before reporting completion.
3. If verification fails, send concrete defect details back via `dsh_send_message` to the same `session_id` until all checks pass.
