/**
 * Runs one DSH turn through the `headless` profile and turns its newline-delimited
 * JSON event stream into a structured result.
 *
 * Measured contract (DSH 0.2.2-rc.1, verified on this machine):
 *   <exe> --expose-internals <cli.js> --profile headless --patch <yml> --json \
 *         [--session-id <sid>] --permission-mode <mode> --approval-policy never -
 *   - the task text is read from stdin when the positional argument is `-`
 *   - stdout carries ONE JSON object per line; diagnostics go to stderr
 *   - event types: session | status | thinking | text | tool_call | tool_result | error | final
 *   - `{"type":"session","sessionId":...,"cwd":...}` announces a new or resumed session
 *   - `{"type":"final","sessionId":...,"reason":{...},"text":"..."}` is the durable result
 *   - exit code is 0 on a completed turn, 1 on a fatal error (e.g. unknown --session-id)
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { logger } from './log.mjs';
import { ensurePatchFile } from './patch.mjs';
import { resolveDshLauncher } from './paths.mjs';
import { countChars, formatDuration, sleep } from './util.mjs';

const MAX_LINE_BYTES = 8 * 1024 * 1024;
const RETAINED_EVENT_CHARS = 4000;
const MAX_RETAINED_TOOL_CALLS = 200;
const STDERR_TAIL_CHARS = 8000;

/** Live child processes, for shutdown cleanup. */
const liveChildren = new Set();

/** Kill a Windows process tree; falls back to a plain signal elsewhere. */
export function killProcessTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === 'win32') {
    try {
      spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      return;
    } catch {
      /* fall through to child.kill */
    }
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* already gone */
  }
}

/** Terminate every DSH child this process started (used on bridge shutdown). */
export function killAllChildren(reason = 'bridge shutdown') {
  for (const child of liveChildren) {
    logger.warn('killing live DSH child', { pid: child.pid, reason });
    killProcessTree(child.pid);
  }
  liveChildren.clear();
}

/** Build the argv for one headless turn. */
export function buildDshArgs(config, { sessionId = null, promptViaStdin = true } = {}) {
  const args = [
    '--profile',
    config.profile,
    '--patch',
    ensurePatchFile(config),
    '--json',
    '--permission-mode',
    config.permissionMode,
    '--approval-policy',
    config.approvalPolicy,
  ];
  if (sessionId !== null) args.push('--session-id', sessionId);
  if (promptViaStdin) args.push('-');
  return args;
}

/**
 * Environment for a DSH child: inherits this process, but drops DSH variables
 * that would silently re-target the child (profile, session, permission mode).
 */
export function buildDshEnv(config, launcher) {
  const env = { ...process.env, ...launcher.extraEnv };
  for (const name of [
    'DSH_SESSION_ID',
    'DSH_PROFILE',
    'DSH_PROFILE_DIR',
    'DSH_WEB_URL',
    'DSH_SHELL',
    'DSH_PERMISSION_MODE',
    'DSH_DESKTOP_NODE_EXECUTABLE',
  ]) {
    delete env[name];
  }
  if (typeof config.dshHome === 'string' && config.dshHome.length > 0) {
    env.DSH_HOME = config.dshHome;
  }
  return env;
}

/**
 * Incremental newline-delimited JSON reader that never throws on malformed input.
 * Malformed lines are reported through `onBadLine` and skipped.
 */
export class NdjsonReader {
  constructor({ onBadLine } = {}) {
    this.buffer = '';
    this.onBadLine = onBadLine ?? (() => {});
    this.badLines = 0;
    this.totalLines = 0;
  }

  /** Feed a chunk; returns the parsed objects completed by it. */
  push(chunk) {
    this.buffer += chunk;
    if (this.buffer.length > MAX_LINE_BYTES) {
      this.onBadLine('buffer overflow without newline; discarding');
      this.buffer = '';
      return [];
    }
    const parts = this.buffer.split('\n');
    this.buffer = parts.pop() ?? '';
    const out = [];
    for (const raw of parts) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      if (line.trim().length === 0) continue;
      this.totalLines += 1;
      try {
        out.push(JSON.parse(line));
      } catch {
        this.badLines += 1;
        this.onBadLine(line);
      }
    }
    return out;
  }

  /** Parse any trailing line without a newline. */
  flush() {
    const rest = this.buffer;
    this.buffer = '';
    if (rest.trim().length === 0) return [];
    this.totalLines += 1;
    try {
      return [JSON.parse(rest.replace(/\r$/, ''))];
    } catch {
      this.badLines += 1;
      this.onBadLine(rest);
      return [];
    }
  }
}

/** Accumulates the meaningful parts of the event stream without unbounded memory. */
export class TurnAccumulator {
  constructor() {
    this.sessionId = null;
    this.cwd = null;
    this.finalText = null;
    this.finalReason = null;
    this.errorMessage = null;
    this.textParts = [];
    this.toolCalls = [];
    this.toolCallIndex = new Map();
    this.steps = 0;
    this.turns = 0;
    this.usage = null;
    this.eventCounts = {};
    this.lastEventAt = null;
    this.runEvents = 0;
  }

  /** @param {any} event one parsed JSON object from the DSH stream */
  accept(event) {
    this.runEvents += 1;
    this.lastEventAt = Date.now();
    const type = typeof event?.type === 'string' ? event.type : 'unknown';
    this.eventCounts[type] = (this.eventCounts[type] ?? 0) + 1;

    switch (type) {
      case 'session':
        if (typeof event.sessionId === 'string') this.sessionId = event.sessionId;
        if (typeof event.cwd === 'string') this.cwd = event.cwd;
        break;
      case 'status':
        if (event.phase === 'turn_start' && Number.isInteger(event.turn)) this.turns = event.turn;
        if (event.phase === 'step_start') this.steps += 1;
        if (event.phase === 'step_end' && event.usage !== undefined) this.usage = event.usage;
        break;
      case 'text':
        if (typeof event.text === 'string' && event.text.length > 0) {
          const text = event.text.length > RETAINED_EVENT_CHARS
            ? `${event.text.slice(0, RETAINED_EVENT_CHARS)}…`
            : event.text;
          this.textParts.push(text);
          if (this.textParts.length > 200) this.textParts.splice(0, this.textParts.length - 200);
        }
        break;
      case 'tool_call': {
        if (this.toolCalls.length >= MAX_RETAINED_TOOL_CALLS) break;
        const record = {
          tool: typeof event.tool === 'string' ? event.tool : 'unknown',
          call_id: typeof event.callId === 'string' ? event.callId : null,
          status: 'called',
        };
        if (record.call_id !== null) this.toolCallIndex.set(record.call_id, record);
        this.toolCalls.push(record);
        break;
      }
      case 'tool_result': {
        const record = this.toolCallIndex.get(event.callId);
        if (record !== undefined) {
          record.status = typeof event.status === 'string' ? event.status : 'completed';
          if (typeof record.tool === 'string' && event.result !== undefined) {
            const size = countChars(typeof event.result === 'string' ? event.result : '');
            if (size > 0) record.result_chars = size;
          }
        }
        break;
      }
      case 'error':
        if (typeof event.message === 'string') this.errorMessage = event.message;
        break;
      case 'final':
        if (typeof event.sessionId === 'string') this.sessionId = event.sessionId;
        this.finalText = typeof event.text === 'string' ? event.text : '';
        this.finalReason = event.reason ?? null;
        if (this.finalReason?.error?.message && this.errorMessage === null) {
          this.errorMessage = this.finalReason.error.message;
        }
        break;
      default:
        break;
    }
  }

  /** Best available reply text: the durable final message, else concatenated text. */
  replyText() {
    if (this.finalText !== null && this.finalText.trim().length > 0) return this.finalText;
    return this.textParts.join('\n').trim();
  }

  /** Did the turn finish without a model/tool error? */
  completed() {
    const kind = this.finalReason?.kind;
    return kind === 'completed';
  }
}

/**
 * Run one DSH turn.
 *
 * @param {object} params
 * @param {any} params.config effective bridge config
 * @param {string} params.prompt task text written to stdin
 * @param {string} params.cwd workspace directory the child runs in
 * @param {string|null} [params.sessionId] resume this DSH session
 * @param {number} [params.timeoutMs] hard wall-clock limit
 * @param {number} [params.idleTimeoutMs] kill when the stream stays silent this long
 * @param {any} [params.launcher] override the launcher (tests inject a fake)
 * @param {AbortSignal} [params.signal] client cancellation; kills the child tree
 * @returns {Promise<{sessionId: string|null, text: string, reason: any, errorMessage: string|null,
 *   exitCode: number|null, signal: string|null, timedOut: boolean, idleTimedOut: boolean, aborted: boolean,
 *   stderrTail: string, durationMs: number, toolCalls: any[], steps: number, turns: number,
 *   usage: any, eventCounts: Record<string, number>, runEvents: number, badLines: number}>}
 */
export async function runDshTurn({
  config,
  prompt,
  cwd,
  sessionId = null,
  timeoutMs = config.timeoutMs,
  idleTimeoutMs = config.idleTimeoutMs,
  launcher = null,
  signal = null,
}) {
  const activeLauncher = launcher ?? resolveDshLauncher(config);
  if (activeLauncher.kind === 'missing' || typeof activeLauncher.command !== 'string') {
    throw Object.assign(
      new Error(
        'DSH CLI not found: neither the Electron executable + cli.js nor dsh.cmd exists at the configured paths',
      ),
      { code: 'DSH_CLI_MISSING' },
    );
  }
  if (!fs.existsSync(cwd)) {
    throw Object.assign(new Error(`workspace directory does not exist: ${cwd}`), {
      code: 'WORKSPACE_MISSING',
    });
  }

  const args = [...activeLauncher.prefixArgs, ...buildDshArgs(config, { sessionId })];
  const env = buildDshEnv(config, activeLauncher);
  const startedAt = Date.now();
  const accumulator = new TurnAccumulator();
  let stderrTail = '';
  let stderrChars = 0;
  let badLines = 0;

  const reader = new NdjsonReader({
    onBadLine: (line) => {
      const preview = typeof line === 'string' ? line.slice(0, 240) : String(line);
      logger.warn('non-JSON line on DSH stdout (ignored)', { preview });
    },
  });

  let child;
  try {
    child = spawn(activeLauncher.command, args, {
      cwd,
      env,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    throw Object.assign(
      new Error(`failed to spawn DSH: ${error instanceof Error ? error.message : String(error)}`),
      { code: 'DSH_SPAWN_FAILED', cause: error },
    );
  }

  liveChildren.add(child);
  logger.info('DSH turn started', {
    pid: child.pid,
    cwd,
    sessionId,
    launcher: activeLauncher.kind,
    promptChars: countChars(prompt),
    timeoutMs,
  });

  /** @type {{timedOut: boolean, idleTimedOut: boolean, aborted: boolean}} */
  const flags = { timedOut: false, idleTimedOut: false, aborted: false };
  let abortListener = null;
  if (signal !== null && typeof signal === 'object') {
    abortListener = () => {
      flags.aborted = true;
      logger.warn('client cancelled the turn; killing child', { pid: child.pid });
      killProcessTree(child.pid);
    };
    if (signal.aborted) abortListener();
    else signal.addEventListener('abort', abortListener, { once: true });
  }
  let idleTimer = null;
  const bumpIdle = () => {
    if (idleTimer !== null) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      flags.idleTimedOut = true;
      logger.warn('DSH idle timeout reached; killing child', { pid: child.pid, idleTimeoutMs });
      killProcessTree(child.pid);
    }, idleTimeoutMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  };

  const hardTimer = setTimeout(() => {
    flags.timedOut = true;
    logger.warn('DSH hard timeout reached; killing child', { pid: child.pid, timeoutMs });
    killProcessTree(child.pid);
  }, timeoutMs);
  if (typeof hardTimer.unref === 'function') hardTimer.unref();

  bumpIdle();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    bumpIdle();
    for (const event of reader.push(chunk)) {
      accumulator.accept(event);
      if (event?.type === 'tool_call') {
        logger.debug('DSH tool call', { tool: event.tool, callId: event.callId });
      }
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    bumpIdle();
    stderrChars += chunk.length;
    stderrTail = `${stderrTail}${chunk}`;
    if (stderrTail.length > STDERR_TAIL_CHARS) {
      stderrTail = stderrTail.slice(-STDERR_TAIL_CHARS);
    }
  });

  // A child that dies before reading stdin raises EPIPE here; the close handler
  // below reports the real cause, so this listener only prevents a crash.
  child.stdin.on('error', (error) => {
    logger.debug('DSH stdin write failed (child likely exited already)', {
      message: error instanceof Error ? error.message : String(error),
    });
  });

  const closed = new Promise((resolve) => {
    child.on('error', (error) => {
      logger.error('DSH child process error', { message: error.message });
      resolve({ code: null, signal: null, spawnError: error });
    });
    child.on('close', (code, signal) => resolve({ code, signal, spawnError: null }));
  });

  // Feed the task body, then close stdin so the CLI knows the prompt is complete.
  // Writing can happen synchronously for large prompts; guard against callers
  // that pass a non-string.
  const body = typeof prompt === 'string' ? prompt : String(prompt ?? '');
  try {
    child.stdin.write(body.endsWith('\n') ? body : `${body}\n`, 'utf8');
    child.stdin.end();
  } catch (error) {
    logger.warn('failed writing prompt to DSH stdin', {
      message: error instanceof Error ? error.message : String(error),
    });
  }

  const exit = await closed;
  if (idleTimer !== null) clearTimeout(idleTimer);
  clearTimeout(hardTimer);
  if (signal !== null && abortListener !== null && typeof signal.removeEventListener === 'function') {
    signal.removeEventListener('abort', abortListener);
  }
  liveChildren.delete(child);

  for (const event of reader.flush()) accumulator.accept(event);

  const durationMs = Date.now() - startedAt;
  const exitCode = typeof exit.code === 'number' ? exit.code : null;
  const forced = flags.timedOut || flags.idleTimedOut || flags.aborted;

  if (!forced && exitCode !== 0 && accumulator.finalText === null && accumulator.errorMessage === null) {
    accumulator.errorMessage = `DSH exited with code ${String(exitCode)}${
      exit.signal ? ` (signal ${exit.signal})` : ''
    }${stderrTail.trim().length > 0 ? `: ${stderrTail.trim().slice(-600)}` : ''}`;
  }

  const result = {
    sessionId: accumulator.sessionId,
    text: accumulator.replyText(),
    reason: accumulator.finalReason,
    errorMessage: accumulator.errorMessage,
    exitCode,
    signal: exit.signal ?? null,
    timedOut: flags.timedOut,
    idleTimedOut: flags.idleTimedOut,
    aborted: flags.aborted,
    stderrTail,
    stderrChars,
    durationMs,
    toolCalls: accumulator.toolCalls,
    steps: accumulator.steps,
    turns: accumulator.turns,
    usage: accumulator.usage,
    eventCounts: accumulator.eventCounts,
    runEvents: accumulator.runEvents,
    badLines: reader.badLines,
  };

  logger.info('DSH turn finished', {
    pid: child.pid,
    sessionId: result.sessionId,
    exitCode,
    timedOut: result.timedOut,
    idleTimedOut: result.idleTimedOut,
    aborted: result.aborted,
    duration: formatDuration(durationMs),
    replyChars: countChars(result.text),
    toolCalls: result.toolCalls.length,
    eventCounts: result.eventCounts,
    error: result.errorMessage ?? undefined,
  });

  return result;
}

/** Give the OS a beat after killing a tree so the next spawn starts clean. */
export async function settleAfterKill(ms = 250) {
  await sleep(ms);
}
