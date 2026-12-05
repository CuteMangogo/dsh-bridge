/**
 * MCP tool definitions and handlers for dsh-bridge.
 *
 * Every handler returns `{ content, structuredContent, isError }`-shaped data for
 * the JSON-RPC layer in `server.mjs`; nothing here touches stdout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { logger } from './log.mjs';
import { ensurePatchFile } from './patch.mjs';
import { pathPresence, resolveDshLauncher } from './paths.mjs';
import { runDshTurn, settleAfterKill } from './dsh.mjs';
import { SessionStore } from './store.mjs';
import { countChars, excerpt, formatDuration, isAbsolutePath, nowIso, sanitizeTaskName } from './util.mjs';

/** Typed error helper: `code` is surfaced to the主控 Agent verbatim. */
function fail(code, message, details = {}) {
  return Object.assign(new Error(message), { code, details });
}

/** Read charter.md at call time so edits take effect immediately. */
export function readCharter(config) {
  const file = config.charterFile;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw fail(
      'CHARTER_MISSING',
      `charter.md cannot be read at ${file}; the delegated DSH session would start without its standing rules`,
      { charter_file: file, reason: error instanceof Error ? error.message : String(error) },
    );
  }
  if (text.trim().length === 0) {
    throw fail('CHARTER_EMPTY', `charter.md at ${file} is empty`, { charter_file: file });
  }
  return text.trimEnd();
}

/** Resolve a requested workspace: absolute stays as is, relative anchors at workspaceRoot. */
export function resolveWorkspaceDir(config, { workspaceDir, taskName }) {
  if (typeof workspaceDir === 'string' && workspaceDir.trim().length > 0) {
    const raw = workspaceDir.trim();
    const resolved = isAbsolutePath(raw) ? path.resolve(raw) : path.resolve(config.workspaceRoot, raw);
    return { dir: resolved, derived: false };
  }
  const folder = sanitizeTaskName(taskName);
  return { dir: path.join(config.workspaceRoot, folder), derived: true };
}

/** First-turn prompt: charter first, then extra rules, then the actual task. */
export function composeFirstPrompt({ charter, extraRules, prompt }) {
  const blocks = [charter];
  if (typeof extraRules === 'string' && extraRules.trim().length > 0) {
    blocks.push(`## 主控本轮附加规则\n\n${extraRules.trim()}`);
  }
  blocks.push(`## 任务\n\n${prompt.trim()}`);
  return `${blocks.join('\n\n---\n\n')}\n`;
}

/** Rotation prompt: charter first, then the handoff, then the next task. */
export function composeRotationPrompt({ charter, handoffSummary, nextPrompt }) {
  return [
    charter,
    `## 交接摘要（上一会话上下文，接续使用）\n\n${handoffSummary.trim()}`,
    `## 接续任务\n\n${nextPrompt.trim()}`,
  ].join('\n\n---\n\n') + '\n';
}

/** Turn a runner result into the payload fields shared by create/send/rotate. */
function describeRun(config, result) {
  const replyChars = countChars(result.text);
  const limit = config.replyCharLimit;
  const truncated = replyChars > limit;
  const reply = truncated ? `${[...result.text].slice(0, limit).join('')}\n\n[truncated: ${replyChars} chars total; full text in the session turn log]` : result.text;
  return {
    reply,
    reply_chars: replyChars,
    reply_truncated: truncated,
    duration_ms: result.durationMs,
    duration: formatDuration(result.durationMs),
    tool_calls: result.toolCalls.map((call) => ({
      tool: call.tool,
      status: call.status,
      ...(call.result_chars !== undefined ? { result_chars: call.result_chars } : {}),
    })),
    steps: result.steps,
    dsh_turns: result.turns,
    usage: result.usage,
  };
}

/** Rotation advisory shared by create/send/rotate. */
function rotationAdvisory(config, record) {
  const reasons = [];
  if (record.turn_count >= config.rotationRecommendedTurns) {
    reasons.push(`turn_count ${record.turn_count} >= ${config.rotationRecommendedTurns}`);
  }
  if (record.estimated_chars >= config.rotationRecommendedChars) {
    reasons.push(`estimated_chars ${record.estimated_chars} >= ${config.rotationRecommendedChars}`);
  }
  return {
    rotation_recommended: reasons.length > 0,
    ...(reasons.length > 0 ? { rotation_reasons: reasons } : {}),
  };
}

const SESSION_ID_SCHEMA = {
  type: 'string',
  description: 'Bridged DSH session id returned by dsh_create_session (e.g. "session-3f…").',
  minLength: 1,
};

const TIMEOUT_SCHEMA = {
  type: 'integer',
  description:
    'Optional per-call wall-clock limit in milliseconds (30000–3600000). Defaults to the bridge timeout (600000 = 10 min).',
  minimum: 30000,
  maximum: 3600000,
};

/** MCP `tools/list` payload. */
export function buildToolDefinitions() {
  return [
    {
      name: 'dsh_create_session',
      title: 'Create a DSH task session',
      description:
        'Create a NEW persistent DeepSeek Harness (DeepSeek-V4.1-Flash) session in its own workspace and run the first turn. ' +
        'The bridge injects charter.md (the DSH standing rules) in front of your prompt automatically. ' +
        'Use one session per delegated task; keep the returned session_id and reuse it with dsh_send_message so the worker keeps context. ' +
        'Returns session_id, workspace_dir, reply, turn_count and estimated_chars.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          task_name: {
            type: 'string',
            description:
              'Short human name of the task. Also used to derive the default workspace folder name.',
            minLength: 1,
          },
          prompt: {
            type: 'string',
            description: 'The task to delegate. Be complete: the worker cannot see this conversation.',
            minLength: 1,
          },
          workspace_dir: {
            type: 'string',
            description:
              'Optional absolute workspace directory for the worker. Defaults to <workspaceRoot>\\<sanitized task_name>. Relative paths anchor at the bridge workspace root.',
          },
          extra_rules: {
            type: 'string',
            description:
              'Optional extra rules appended after charter.md for this task only (acceptance criteria, forbidden actions, output format).',
          },
          ag_conversation_id: {
            type: 'string',
            description:
              'Optional identifier of the calling Antigravity conversation, used only to group sessions in dsh_list_sessions.',
          },
          timeout_ms: TIMEOUT_SCHEMA,
        },
        required: ['task_name', 'prompt'],
      },
    },
    {
      name: 'dsh_send_message',
      title: 'Continue a DSH task session',
      description:
        'Send another turn to an EXISTING DSH session, reusing its context (the same worker memory and workspace). ' +
        'Calls on the same session_id are serialized; different session_ids run in parallel. ' +
        'Sets rotation_recommended=true once the session gets long (turns >= 15 or estimated_chars over the threshold) — ' +
        'then call dsh_rotate_session to hand off to a fresh worker.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: SESSION_ID_SCHEMA,
          prompt: {
            type: 'string',
            description: 'The follow-up instruction or question for the same worker.',
            minLength: 1,
          },
          timeout_ms: TIMEOUT_SCHEMA,
        },
        required: ['session_id', 'prompt'],
      },
    },
    {
      name: 'dsh_rotate_session',
      title: 'Rotate a DSH session (anti-degradation handoff)',
      description:
        'Archive an old session and start a fresh DSH session in the SAME workspace, with charter.md + your handoff summary + the next task injected as its first turn. ' +
        'Use when the old context is too long or the worker looks degraded. Returns the new session_id and its first reply.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          old_session_id: SESSION_ID_SCHEMA,
          handoff_summary: {
            type: 'string',
            description:
              'What the new worker must know: goal, decisions already made, file paths, what is done, what remains.',
            minLength: 1,
          },
          next_prompt: {
            type: 'string',
            description: 'The concrete next instruction for the new worker.',
            minLength: 1,
          },
          timeout_ms: TIMEOUT_SCHEMA,
        },
        required: ['old_session_id', 'handoff_summary', 'next_prompt'],
      },
    },
    {
      name: 'dsh_list_sessions',
      title: 'List bridged DSH sessions',
      description:
        'List sessions managed by the bridge: session_id, task_name, workspace_dir, status, turn_count, estimated_chars, timestamps and a reply excerpt.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ag_conversation_id: {
            type: 'string',
            description: 'Optional filter: only sessions created with this Antigravity conversation id.',
          },
          status: {
            type: 'string',
            enum: ['active', 'archived', 'all'],
            description: 'Filter by lifecycle status. Defaults to all.',
          },
        },
      },
    },
    {
      name: 'dsh_get_session_log',
      title: 'Read a DSH session transcript',
      description:
        'Read the bridge-side transcript of a session: prompts, reply excerpts, tool calls, timings and status for the last N turns. ' +
        'Use it to verify what the worker actually did before accepting the deliverable.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: SESSION_ID_SCHEMA,
          last_n_turns: {
            type: 'integer',
            description: 'How many of the most recent turns to return (default 5, 0 or less = all).',
            minimum: 0,
            maximum: 500,
          },
          excerpt_chars: {
            type: 'integer',
            description: 'Character budget for each prompt and reply excerpt (default 600).',
            minimum: 100,
            maximum: 8000,
          },
        },
        required: ['session_id'],
      },
    },
    {
      name: 'dsh_close_session',
      title: 'Close a DSH session',
      description:
        'Archive a session so it no longer shows as active. The record and its transcript are kept for audit; the DSH session itself is not deleted.',
      inputSchema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          session_id: SESSION_ID_SCHEMA,
          reason: {
            type: 'string',
            description: 'Optional short reason recorded on the session (e.g. "task delivered").',
          },
        },
        required: ['session_id'],
      },
    },
    {
      name: 'dsh_bridge_doctor',
      title: 'Diagnose the DSH bridge',
      description:
        'Read-only self-check: DSH executable/cli.js/node paths, generated patch file, charter.md, data directory, sessions and the effective model configuration. ' +
        'Run it first when a tool call fails with a configuration error.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    },
  ];
}

export class ToolRuntime {
  /**
   * @param {{config: any, store: SessionStore, semaphore: any, runner?: typeof runDshTurn}} options
   * `runner` is injectable so unit tests can drive the handlers without spawning DSH.
   */
  constructor({ config, store, semaphore, runner = runDshTurn }) {
    this.config = config;
    this.store = store;
    this.semaphore = semaphore;
    this.runner = runner;
  }

  /** Convert a runner result into a record shape used by create/send/rotate. */
  #newRecordBase({ taskName, agConversationId, workspaceDir, extraRules, prompt }) {
    const now = nowIso();
    return {
      session_id: null,
      task_name: taskName,
      ag_conversation_id: agConversationId ?? null,
      workspace_dir: workspaceDir,
      status: 'active',
      created_at: now,
      updated_at: now,
      closed_at: null,
      closed_reason: null,
      turn_count: 0,
      estimated_chars: 0,
      prompt_chars: 0,
      reply_chars: 0,
      model: {
        provider: this.config.provider,
        model: this.config.model,
        name: this.config.modelLabel,
      },
      profile: this.config.profile,
      permission_mode: this.config.permissionMode,
      extra_rules: extraRules ?? null,
      first_prompt: prompt,
      last_reply: '',
      last_reply_excerpt: '',
      last_error: null,
      last_latency_ms: null,
      dsh_turns_observed: 0,
      rotation_of: null,
      rotated_to: null,
      log_file: null,
    };
  }

  /** Run one turn under the global concurrency cap and translate failures. */
  async #execute({ prompt, cwd, sessionId, timeoutMs, signal = null }) {
    const effectiveTimeout = Math.min(
      Math.max(Number.parseInt(String(timeoutMs ?? this.config.timeoutMs), 10) || this.config.timeoutMs, 30_000),
      3_600_000,
    );
    const idle = Math.min(this.config.idleTimeoutMs, effectiveTimeout);
    const result = await this.semaphore.run(() =>
      this.runner({
        config: this.config,
        prompt,
        cwd,
        sessionId,
        timeoutMs: effectiveTimeout,
        idleTimeoutMs: idle,
        signal,
      }),
    );
    if (result.timedOut || result.idleTimedOut || result.aborted) {
      await settleAfterKill();
    }
    return result;
  }

  /** Turn a failed runner result into a typed error carrying evidence. */
  #failure(result, { code = 'DSH_TURN_FAILED' } = {}) {
    const timeout = result.timedOut
      ? `hard timeout after ${formatDuration(result.durationMs)}`
      : result.idleTimedOut
        ? `idle timeout (no event for ${formatDuration(this.config.idleTimeoutMs)})`
        : result.aborted
          ? 'cancelled by the client'
          : null;
    const message =
      timeout ??
      result.errorMessage ??
      `DSH exited with code ${String(result.exitCode)} and produced no final message`;
    return fail(result.aborted ? 'DSH_ABORTED' : code, message, {
      session_id: result.sessionId,
      exit_code: result.exitCode,
      timed_out: result.timedOut,
      idle_timed_out: result.idleTimedOut,
      aborted: result.aborted === true,
      duration_ms: result.durationMs,
      stderr_tail: typeof result.stderrTail === 'string' ? result.stderrTail.slice(-2000) : '',
      partial_reply: excerpt(result.text ?? '', 1200),
      tool_calls: (result.toolCalls ?? []).map((call) => ({ tool: call.tool, status: call.status })),
    });
  }

  /** dsh_create_session */
  async createSession(args, context = {}) {
    const taskName = String(args.task_name ?? '').trim();
    const prompt = String(args.prompt ?? '').trim();
    if (taskName.length === 0) throw fail('INVALID_ARGUMENT', 'task_name must not be empty');
    if (prompt.length === 0) throw fail('INVALID_ARGUMENT', 'prompt must not be empty');

    const charter = readCharter(this.config);
    const { dir: workspaceDir, derived } = resolveWorkspaceDir(this.config, {
      workspaceDir: args.workspace_dir,
      taskName,
    });
    fs.mkdirSync(workspaceDir, { recursive: true });

    const firstPrompt = composeFirstPrompt({
      charter,
      extraRules: typeof args.extra_rules === 'string' ? args.extra_rules : '',
      prompt,
    });

    logger.info('dsh_create_session', {
      taskName,
      workspaceDir,
      workspace_derived: derived,
      promptChars: countChars(firstPrompt),
      timeout: args.timeout_ms ?? this.config.timeoutMs,
    });

    const result = await this.#execute({
      prompt: firstPrompt,
      cwd: workspaceDir,
      sessionId: null,
      timeoutMs: args.timeout_ms,
      signal: context?.signal ?? null,
    });

    if (result.sessionId === null || result.sessionId === undefined) {
      throw this.#failure(result, { code: 'DSH_NO_SESSION' });
    }

    const record = this.#newRecordBase({
      taskName,
      agConversationId: args.ag_conversation_id,
      workspaceDir,
      extraRules: typeof args.extra_rules === 'string' ? args.extra_rules : null,
      prompt: excerpt(firstPrompt, 2000),
    });
    record.session_id = result.sessionId;
    record.turn_count = 1;
    record.prompt_chars = countChars(firstPrompt);
    record.reply_chars = countChars(result.text);
    record.estimated_chars = record.prompt_chars + record.reply_chars;
    record.last_reply = excerpt(result.text, 4000);
    record.last_reply_excerpt = SessionStore.excerptOf(result.text);
    record.last_latency_ms = result.durationMs;
    record.dsh_turns_observed = result.turns;
    record.log_file = null;

    const turnEntry = {
      turn: 1,
      ts: nowIso(),
      kind: 'create',
      workspace_dir: workspaceDir,
      prompt: firstPrompt,
      reply: result.text,
      prompt_chars: record.prompt_chars,
      reply_chars: record.reply_chars,
      duration_ms: result.durationMs,
      reason: result.reason,
      tool_calls: result.toolCalls,
      steps: result.steps,
      usage: result.usage,
      ...(result.errorMessage !== null && result.errorMessage !== undefined
        ? { error: result.errorMessage }
        : {}),
    };
    record.log_file = await this.store.appendTurnLog(result.sessionId, turnEntry);

    const failed = !(result.reason?.kind === 'completed' || (result.exitCode === 0 && result.text.length > 0));
    if (failed) {
      record.last_error = result.errorMessage ?? `DSH turn did not complete (exit ${String(result.exitCode)})`;
      await this.store.put(record);
      throw this.#failure(result);
    }

    await this.store.put(record);
    const description = describeRun(this.config, result);
    return {
      ok: true,
      session_id: record.session_id,
      workspace_dir: workspaceDir,
      workspace_derived: derived,
      task_name: taskName,
      ag_conversation_id: record.ag_conversation_id,
      reply: description.reply,
      reply_chars: description.reply_chars,
      reply_truncated: description.reply_truncated,
      turn_count: record.turn_count,
      estimated_chars: record.estimated_chars,
      rotation_recommended: false,
      model: record.model,
      duration_ms: description.duration_ms,
      duration: description.duration,
      steps: description.steps,
      tool_calls: description.tool_calls,
      usage: description.usage,
      log_file: record.log_file,
      charter_file: this.config.charterFile,
    };
  }

  /** dsh_send_message */
  async sendMessage(args, context = {}) {
    const sessionId = String(args.session_id ?? '').trim();
    const prompt = String(args.prompt ?? '').trim();
    if (sessionId.length === 0) throw fail('INVALID_ARGUMENT', 'session_id must not be empty');
    if (prompt.length === 0) throw fail('INVALID_ARGUMENT', 'prompt must not be empty');

    const existing = this.store.require(sessionId);
    if (existing.status !== 'active') {
      throw fail(
        'SESSION_ARCHIVED',
        `session ${sessionId} is ${existing.status}; continue with dsh_create_session or dsh_rotate_session instead`,
        { session_id: sessionId, status: existing.status },
      );
    }
    if (!fs.existsSync(existing.workspace_dir)) {
      fs.mkdirSync(existing.workspace_dir, { recursive: true });
      logger.warn('workspace recreated before send', { sessionId, workspaceDir: existing.workspace_dir });
    }

    return this.store.withSessionLock(sessionId, async () => {
      const record = this.store.require(sessionId);
      logger.info('dsh_send_message', {
        sessionId,
        turn: record.turn_count + 1,
        promptChars: countChars(prompt),
      });

      const result = await this.#execute({
        prompt,
        cwd: record.workspace_dir,
        sessionId,
        timeoutMs: args.timeout_ms,
        signal: context?.signal ?? null,
      });

      const actualSessionId = result.sessionId ?? sessionId;
      const promptChars = countChars(prompt);
      const replyChars = countChars(result.text);
      const nextTurn = record.turn_count + 1;

      record.turn_count = nextTurn;
      record.prompt_chars = (record.prompt_chars ?? 0) + promptChars;
      record.reply_chars = (record.reply_chars ?? 0) + replyChars;
      record.estimated_chars = record.prompt_chars + record.reply_chars;
      record.last_reply = excerpt(result.text, 4000);
      record.last_reply_excerpt = SessionStore.excerptOf(result.text);
      record.last_latency_ms = result.durationMs;
      record.dsh_turns_observed = Math.max(record.dsh_turns_observed ?? 0, result.turns ?? 0);
      record.updated_at = nowIso();

      const turnEntry = {
        turn: nextTurn,
        ts: nowIso(),
        kind: 'send',
        prompt,
        reply: result.text,
        prompt_chars: promptChars,
        reply_chars: replyChars,
        duration_ms: result.durationMs,
        reason: result.reason,
        tool_calls: result.toolCalls,
        steps: result.steps,
        usage: result.usage,
        ...(result.errorMessage !== null && result.errorMessage !== undefined
          ? { error: result.errorMessage }
          : {}),
      };
      record.log_file = await this.store.appendTurnLog(actualSessionId, turnEntry);

      const failed = !(result.reason?.kind === 'completed' || (result.exitCode === 0 && result.text.length > 0));
      if (failed) {
        record.last_error = result.errorMessage ?? `DSH turn did not complete (exit ${String(result.exitCode)})`;
        await this.store.save();
        throw this.#failure(result);
      }
      record.last_error = null;
      await this.store.save();

      const description = describeRun(this.config, result);
      const advisory = rotationAdvisory(this.config, record);
      return {
        ok: true,
        session_id: actualSessionId,
        workspace_dir: record.workspace_dir,
        task_name: record.task_name,
        reply: description.reply,
        reply_chars: description.reply_chars,
        reply_truncated: description.reply_truncated,
        turn_count: record.turn_count,
        estimated_chars: record.estimated_chars,
        ...advisory,
        model: record.model,
        duration_ms: description.duration_ms,
        duration: description.duration,
        steps: description.steps,
        tool_calls: description.tool_calls,
        usage: description.usage,
        log_file: record.log_file,
      };
    });
  }

  /** dsh_rotate_session */
  async rotateSession(args, context = {}) {
    const oldSessionId = String(args.old_session_id ?? '').trim();
    const handoffSummary = String(args.handoff_summary ?? '').trim();
    const nextPrompt = String(args.next_prompt ?? '').trim();
    if (oldSessionId.length === 0) throw fail('INVALID_ARGUMENT', 'old_session_id must not be empty');
    if (handoffSummary.length === 0) throw fail('INVALID_ARGUMENT', 'handoff_summary must not be empty');
    if (nextPrompt.length === 0) throw fail('INVALID_ARGUMENT', 'next_prompt must not be empty');

    const oldRecord = this.store.require(oldSessionId);
    if (oldRecord.status !== 'active') {
      throw fail(
        'SESSION_ARCHIVED',
        `session ${oldSessionId} is already ${oldRecord.status}; rotate an active session instead`,
        { session_id: oldSessionId, status: oldRecord.status },
      );
    }

    const charter = readCharter(this.config);
    const workspaceDir = oldRecord.workspace_dir;
    fs.mkdirSync(workspaceDir, { recursive: true });
    const prompt = composeRotationPrompt({ charter, handoffSummary, nextPrompt });

    return this.store.withSessionLock(oldSessionId, async () => {
      logger.info('dsh_rotate_session', {
        oldSessionId,
        workspaceDir,
        handoffChars: countChars(handoffSummary),
        promptChars: countChars(prompt),
      });

      const result = await this.#execute({
        prompt,
        cwd: workspaceDir,
        sessionId: null, // a genuinely new DSH session, same workspace
        timeoutMs: args.timeout_ms,
        signal: context?.signal ?? null,
      });

      if (result.sessionId === null || result.sessionId === undefined) {
        throw this.#failure(result, { code: 'DSH_NO_SESSION' });
      }

      const failed = !(result.reason?.kind === 'completed' || (result.exitCode === 0 && result.text.length > 0));

      const newRecord = this.#newRecordBase({
        taskName: oldRecord.task_name,
        agConversationId: oldRecord.ag_conversation_id,
        workspaceDir,
        extraRules: oldRecord.extra_rules,
        prompt: excerpt(prompt, 2000),
      });
      newRecord.session_id = result.sessionId;
      newRecord.turn_count = 1;
      newRecord.prompt_chars = countChars(prompt);
      newRecord.reply_chars = countChars(result.text);
      newRecord.estimated_chars = newRecord.prompt_chars + newRecord.reply_chars;
      newRecord.last_reply = excerpt(result.text, 4000);
      newRecord.last_reply_excerpt = SessionStore.excerptOf(result.text);
      newRecord.last_latency_ms = result.durationMs;
      newRecord.dsh_turns_observed = result.turns;
      newRecord.rotation_of = oldSessionId;
      newRecord.handoff_summary = handoffSummary;
      if (failed) {
        newRecord.last_error = result.errorMessage ?? `DSH turn did not complete (exit ${String(result.exitCode)})`;
      }

      const turnEntry = {
        turn: 1,
        ts: nowIso(),
        kind: 'rotate',
        rotation_of: oldSessionId,
        workspace_dir: workspaceDir,
        handoff_summary: handoffSummary,
        prompt,
        reply: result.text,
        prompt_chars: newRecord.prompt_chars,
        reply_chars: newRecord.reply_chars,
        duration_ms: result.durationMs,
        reason: result.reason,
        tool_calls: result.toolCalls,
        steps: result.steps,
        usage: result.usage,
        ...(result.errorMessage !== null && result.errorMessage !== undefined
          ? { error: result.errorMessage }
          : {}),
      };
      newRecord.log_file = await this.store.appendTurnLog(result.sessionId, turnEntry);
      await this.store.put(newRecord);

      oldRecord.status = 'archived';
      oldRecord.closed_at = nowIso();
      oldRecord.closed_reason = `rotated → ${result.sessionId}`;
      oldRecord.rotated_to = result.sessionId;
      oldRecord.updated_at = nowIso();
      await this.store.save();

      if (failed) {
        const failure = this.#failure(result);
        failure.details = { ...(failure.details ?? {}), new_session_id: result.sessionId };
        throw failure;
      }

      const description = describeRun(this.config, result);
      return {
        ok: true,
        old_session_id: oldSessionId,
        new_session_id: result.sessionId,
        workspace_dir: workspaceDir,
        task_name: newRecord.task_name,
        reply: description.reply,
        reply_chars: description.reply_chars,
        reply_truncated: description.reply_truncated,
        turn_count: newRecord.turn_count,
        estimated_chars: newRecord.estimated_chars,
        rotation_recommended: false,
        archived: {
          session_id: oldSessionId,
          status: 'archived',
          turn_count: oldRecord.turn_count,
          estimated_chars: oldRecord.estimated_chars,
          closed_at: oldRecord.closed_at,
        },
        model: newRecord.model,
        duration_ms: description.duration_ms,
        duration: description.duration,
        steps: description.steps,
        tool_calls: description.tool_calls,
        usage: description.usage,
        log_file: newRecord.log_file,
      };
    });
  }

  /** dsh_list_sessions */
  async listSessions(args) {
    const status = ['active', 'archived', 'all'].includes(args.status) ? args.status : 'all';
    const agConversationId =
      typeof args.ag_conversation_id === 'string' && args.ag_conversation_id.trim().length > 0
        ? args.ag_conversation_id.trim()
        : null;
    const records = this.store.list({ agConversationId, status });
    return {
      ok: true,
      count: records.length,
      filter: { ag_conversation_id: agConversationId, status },
      sessions: records.map((record) => this.store.summarize(record)),
    };
  }

  /** dsh_get_session_log */
  async getSessionLog(args) {
    const sessionId = String(args.session_id ?? '').trim();
    if (sessionId.length === 0) throw fail('INVALID_ARGUMENT', 'session_id must not be empty');
    const record = this.store.require(sessionId);
    const lastN = Number.isInteger(args.last_n_turns) ? args.last_n_turns : 5;
    const excerptChars = Number.isInteger(args.excerpt_chars) ? args.excerpt_chars : 600;
    const turns = this.store.readTurnLog(sessionId, lastN);
    return {
      ok: true,
      session_id: sessionId,
      task_name: record.task_name,
      ag_conversation_id: record.ag_conversation_id,
      workspace_dir: record.workspace_dir,
      status: record.status,
      model: record.model,
      turn_count: record.turn_count,
      estimated_chars: record.estimated_chars,
      created_at: record.created_at,
      updated_at: record.updated_at,
      closed_at: record.closed_at ?? null,
      closed_reason: record.closed_reason ?? null,
      rotation_of: record.rotation_of ?? null,
      rotated_to: record.rotated_to ?? null,
      log_file: this.store.turnLogPath(sessionId),
      returned_turns: turns.length,
      turns: turns.map((turn) => ({
        turn: turn.turn,
        at: turn.ts,
        kind: turn.kind ?? 'send',
        prompt_chars: turn.prompt_chars ?? countChars(turn.prompt ?? ''),
        reply_chars: turn.reply_chars ?? countChars(turn.reply ?? ''),
        duration_ms: turn.duration_ms ?? null,
        reason: turn.reason ?? null,
        steps: turn.steps ?? null,
        tool_calls: Array.isArray(turn.tool_calls)
          ? turn.tool_calls.map((call) => ({ tool: call.tool, status: call.status }))
          : [],
        prompt_excerpt: excerpt(typeof turn.prompt === 'string' ? turn.prompt : '', excerptChars),
        reply_excerpt: excerpt(typeof turn.reply === 'string' ? turn.reply : '', excerptChars),
        ...(turn.error ? { error: turn.error } : {}),
      })),
    };
  }

  /** dsh_close_session */
  async closeSession(args) {
    const sessionId = String(args.session_id ?? '').trim();
    if (sessionId.length === 0) throw fail('INVALID_ARGUMENT', 'session_id must not be empty');
    return this.store.withSessionLock(sessionId, async () => {
      const record = this.store.require(sessionId);
      const wasActive = record.status === 'active';
      record.status = 'archived';
      record.closed_at = record.closed_at ?? nowIso();
      record.closed_reason = typeof args.reason === 'string' && args.reason.trim().length > 0
        ? args.reason.trim()
        : record.closed_reason ?? 'closed by dsh_close_session';
      record.updated_at = nowIso();
      await this.store.save();
      logger.info('dsh_close_session', { sessionId, wasActive, reason: record.closed_reason });
      return {
        ok: true,
        session_id: sessionId,
        status: record.status,
        was_active: wasActive,
        closed_at: record.closed_at,
        closed_reason: record.closed_reason,
        turn_count: record.turn_count,
        estimated_chars: record.estimated_chars,
        log_file: this.store.turnLogPath(sessionId),
      };
    });
  }

  /** dsh_bridge_doctor */
  async doctor() {
    const config = this.config;
    const launcher = resolveDshLauncher(config);
    const fileState = (file) => {
      // Directories (DSH_HOME) and .asar members need different probes than plain files.
      try {
        const stat = fs.statSync(file);
        return {
          exists: true,
          path: file,
          kind: stat.isDirectory() ? 'directory' : 'file',
          bytes: stat.isDirectory() ? undefined : stat.size,
          mtime: stat.mtime.toISOString(),
        };
      } catch {
        const presence = pathPresence(file);
        if (!presence.present) return { exists: false, path: file };
        // Inside app.asar: the archive is readable but its members are not statable here.
        return { exists: true, path: file, via: presence.via };
      }
    };

    let patch = { path: config.patchFile, written: false, error: null };
    try {
      ensurePatchFile(config);
      patch = { ...patch, written: true, ...fileState(config.patchFile) };
    } catch (error) {
      patch.error = error instanceof Error ? error.message : String(error);
    }

    let charter = { path: config.charterFile, ...fileState(config.charterFile), chars: 0 };
    try {
      charter = { ...charter, chars: countChars(readCharter(config)) };
    } catch (error) {
      charter.error = error instanceof Error ? error.message : String(error);
    }

    const credentialsFile = path.join(config.dshHome, '.credentials.yaml');
    const credentialsState = fileState(credentialsFile);
    const sessions = this.store.all();
    return {
      ok: launcher.kind !== 'missing',
      bridge: {
        version: '1.0.0',
        node: process.version,
        pid: process.pid,
        platform: `${process.platform}-${process.arch}`,
        root: config.root,
        data_dir: config.dataDir,
        log_file: config.bridgeLogFile,
        sessions_file: config.sessionsFile,
      },
      dsh: {
        launcher_kind: launcher.kind,
        command: launcher.command,
        exe: fileState(config.dshExe),
        cli_js: fileState(config.dshCliJs),
        cmd_shim: fileState(config.dshCmd),
        node_exe: fileState(config.nodeExe),
        dsh_home: fileState(config.dshHome),
        credentials_file: credentialsState,
        profile: config.profile,
        provider: config.provider,
        model: config.model,
        model_label: config.modelLabel,
        permission_mode: config.permissionMode,
        approval_policy: config.approvalPolicy,
        timeout_ms: config.timeoutMs,
        idle_timeout_ms: config.idleTimeoutMs,
        max_concurrency: config.maxConcurrency,
        semaphore: { active: this.semaphore.active, pending: this.semaphore.pending },
      },
      patch,
      charter,
      sessions: {
        total: sessions.length,
        active: sessions.filter((record) => record.status === 'active').length,
        archived: sessions.filter((record) => record.status === 'archived').length,
        recovered_from_corruption: this.store.recoveredFromCorruption,
      },
      rotation_policy: {
        recommended_turns: config.rotationRecommendedTurns,
        recommended_chars: config.rotationRecommendedChars,
      },
      workspace_root: config.workspaceRoot,
    };
  }

  /** Dispatch by tool name; unknown names raise UNKNOWN_TOOL for the server layer. */
  async call(name, args, context = {}) {
    switch (name) {
      case 'dsh_create_session':
        return this.createSession(args ?? {}, context);
      case 'dsh_send_message':
        return this.sendMessage(args ?? {}, context);
      case 'dsh_rotate_session':
        return this.rotateSession(args ?? {}, context);
      case 'dsh_list_sessions':
        return this.listSessions(args ?? {});
      case 'dsh_get_session_log':
        return this.getSessionLog(args ?? {});
      case 'dsh_close_session':
        return this.closeSession(args ?? {});
      case 'dsh_bridge_doctor':
        return this.doctor();
      default:
        throw fail('UNKNOWN_TOOL', `unknown tool: ${String(name)}`, { tool: name });
    }
  }
}
