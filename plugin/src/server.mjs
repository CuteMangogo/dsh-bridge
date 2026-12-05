#!/usr/bin/env node
/**
 * dsh-bridge — an MCP (stdio) server that lets Google Antigravity delegate work
 * to the local DeepSeek Harness (DSH) running the deepseek-flash
 * (DeepSeek-V4.1-Flash) model.
 *
 * TRANSPORT CONTRACT
 *   stdout carries MCP JSON-RPC frames and nothing else. Diagnostics go to
 *   data/logs/bridge.log and stderr. `installConsoleRedirection()` runs before
 *   any other module can print.
 *
 * FRAMING
 *   The reader auto-detects newline-delimited JSON (current MCP stdio spec) and
 *   LSP-style `Content-Length` framing, and mirrors whichever the client used.
 */
import { installConsoleRedirection, initLogging, logger, logFilePath } from './log.mjs';
import { ensureDirs, loadConfig, resolveDshLauncher } from './paths.mjs';
import { ensurePatchFile } from './patch.mjs';
import { SessionStore } from './store.mjs';
import { ToolRuntime, buildToolDefinitions } from './tools.mjs';
import { killAllChildren } from './dsh.mjs';
import { createSemaphore } from './util.mjs';

// Redirect console before anything else can write to stdout.
installConsoleRedirection();

const SERVER_NAME = 'dsh-bridge';
const SERVER_VERSION = '1.0.0';
const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const KNOWN_PROTOCOL_VERSIONS = new Set(['2024-11-05', '2025-03-26', '2025-06-18']);
const SHUTDOWN_GRACE_MS = 15_000;

const INSTRUCTIONS = `dsh-bridge delegates work to a local DeepSeek Harness (DSH) worker running DeepSeek-V4.1-Flash.

Typical loop:
1. dsh_create_session({ task_name, prompt, extra_rules?, workspace_dir? }) — one session per delegated task. The bridge injects charter.md (DSH standing rules: unlimited-token policy, sub-task splitting, verifiable delivery format) in front of your prompt. Keep the returned session_id.
2. dsh_send_message({ session_id, prompt }) — continue the SAME worker; it remembers previous turns and its workspace. Parallel session_ids run in parallel; calls on one session_id are serialized.
3. dsh_get_session_log({ session_id, last_n_turns }) — verify what the worker actually did (prompts, reply excerpts, tool calls, timings) before accepting a deliverable.
4. dsh_rotate_session({ old_session_id, handoff_summary, next_prompt }) — when rotation_recommended=true (turns >= 15 or the character budget is exhausted) or the worker looks degraded. Archives the old session and starts a fresh one in the same workspace with your handoff.
5. dsh_list_sessions({ status }) / dsh_close_session({ session_id, reason }) — manage lifecycle.

Guidance: the worker cannot see this conversation, so pass complete instructions and absolute paths. Replies can be long; when reply_truncated=true the full text is in the session log the tool returns. Failures come back as isError results with code/message/details (stderr_tail, partial_reply) rather than exceptions.`;

/** Protocol errors thrown by the transport layer. */
class RpcError extends Error {
  constructor(code, message, data) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

/**
 * Incremental reader that supports both MCP stdio framings.
 * Mode is decided by the first non-whitespace bytes and then mirrored on output.
 */
class StdioReader {
  /** @param {(message: any) => void} onMessage */
  constructor(onMessage) {
    this.onMessage = onMessage;
    this.buffer = '';
    /** @type {'newline'|'headers'|null} */
    this.mode = null;
    this.parseErrors = 0;
    this.messageCount = 0;
  }

  /** @param {string} chunk */
  feed(chunk) {
    this.buffer += chunk;
    for (;;) {
      if (this.mode === null) {
        const trimmed = this.buffer.replace(/^[\r\n\t ]+/, '');
        if (trimmed.length === 0) {
          this.buffer = '';
          return;
        }
        this.mode = /^content-length\s*:/i.test(trimmed) ? 'headers' : 'newline';
        this.buffer = trimmed;
      }

      if (this.mode === 'headers') {
        const headerEnd = this.buffer.indexOf('\r\n\r\n');
        const headerEndLf = headerEnd === -1 ? this.buffer.indexOf('\n\n') : -1;
        const boundary = headerEnd !== -1 ? headerEnd : headerEndLf;
        const separatorLength = headerEnd !== -1 ? 4 : 2;
        if (boundary === -1) return;
        const headerText = this.buffer.slice(0, boundary);
        const match = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (match === null) {
          this.buffer = this.buffer.slice(boundary + separatorLength);
          this.parseErrors += 1;
          continue;
        }
        const length = Number.parseInt(match[1], 10);
        const bodyStart = boundary + separatorLength;
        if (this.buffer.length < bodyStart + length) return;
        const body = this.buffer.slice(bodyStart, bodyStart + length);
        this.buffer = this.buffer.slice(bodyStart + length);
        this.#emit(body);
        continue;
      }

      const newlineIndex = this.buffer.indexOf('\n');
      if (newlineIndex === -1) return;
      const line = this.buffer.slice(0, newlineIndex).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIndex + 1);
      if (line.trim().length === 0) continue;
      this.#emit(line);
    }
  }

  #emit(text) {
    this.messageCount += 1;
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.parseErrors += 1;
      this.onMessage({ __parseError: true, raw: text });
      return;
    }
    this.onMessage(parsed);
  }
}

/** Buffered request ids -> AbortController so `notifications/cancelled` can stop a turn. */
const pendingRequests = new Map();

/** Write one frame, mirroring whichever framing the client used. */
function writeFrame(payload, framing) {
  const json = JSON.stringify(payload);
  if (framing === 'headers') {
    process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    return;
  }
  process.stdout.write(`${json}\n`);
}

async function main() {
  const config = loadConfig();
  initLogging({
    file: config.bridgeLogFile,
    level: config.logLevel,
    maxBytes: config.logMaxBytes,
  });
  ensureDirs(config);

  const launcher = resolveDshLauncher(config);
  logger.info('dsh-bridge starting', {
    version: SERVER_VERSION,
    node: process.version,
    pid: process.pid,
    root: config.root,
    dataDir: config.dataDir,
    log: logFilePath(),
    launcher: launcher.kind,
    profile: config.profile,
    provider: config.provider,
    model: config.model,
    workspaceRoot: config.workspaceRoot,
    timeoutMs: config.timeoutMs,
    maxConcurrency: config.maxConcurrency,
  });

  try {
    ensurePatchFile(config);
    logger.info('headless patch ready', { file: config.patchFile });
  } catch (error) {
    logger.error('failed to write the headless patch overlay', {
      file: config.patchFile,
      message: error instanceof Error ? error.message : String(error),
    });
  }
  if (launcher.kind === 'missing') {
    logger.error('DSH launcher not found; every delegation will fail', {
      dshExe: config.dshExe,
      dshCliJs: config.dshCliJs,
      dshCmd: config.dshCmd,
    });
  }
  if (!process.env.DSH_BRIDGE_DATA) {
    logger.debug('DSH_BRIDGE_DATA not set; using the shipped data directory', { dataDir: config.dataDir });
  }

  const store = new SessionStore({ config }).init();
  const semaphore = createSemaphore(config.maxConcurrency);
  const runtime = new ToolRuntime({ config, store, semaphore });
  const tools = buildToolDefinitions();
  const toolIndex = new Map(tools.map((tool) => [tool.name, tool]));

  let shuttingDown = false;

  let reader = null;
  /**
   * Mirror the framing the client actually used. The reader decides it from the
   * first bytes it sees, and it sets `mode` BEFORE emitting the first message, so
   * the very first response already matches the client.
   */
  const currentFraming = () => (reader?.mode === 'headers' ? 'headers' : 'newline');

  reader = new StdioReader((message) => {
    if (message !== null && typeof message === 'object' && message.__parseError === true) {
      writeFrame(
        {
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: 'Parse error: stdin framing produced invalid JSON' },
        },
        currentFraming(),
      );
      return;
    }
    void dispatch(message).catch((error) => {
      logger.error('unhandled dispatch failure', {
        message: error instanceof Error ? error.message : String(error),
      });
    });
  });

  /** Answer one JSON-RPC message (request or notification). */
  async function dispatch(message) {
    if (Array.isArray(message)) {
      const responses = [];
      for (const item of message) {
        const response = await handleOne(item);
        if (response !== undefined) responses.push(response);
      }
      if (responses.length > 0) writeFrame(responses, currentFraming());
      return;
    }
    const response = await handleOne(message);
    if (response !== undefined) writeFrame(response, currentFraming());
  }

  /** @returns {Promise<any|undefined>} a response object, or undefined for notifications */
  async function handleOne(message) {
    if (message === null || typeof message !== 'object' || typeof message.method !== 'string') {
      const id = message !== null && typeof message === 'object' ? message.id ?? null : null;
      if (id === null) return undefined;
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid Request' } };
    }
    const { method, params } = message;
    const hasId = Object.hasOwn(message, 'id') && message.id !== null && message.id !== undefined;
    const id = hasId ? message.id : undefined;

    try {
      switch (method) {
        case 'initialize': {
          const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : null;
          const protocolVersion =
            requested !== null && KNOWN_PROTOCOL_VERSIONS.has(requested)
              ? requested
              : requested ?? DEFAULT_PROTOCOL_VERSION;
          logger.info('initialize', {
            client: params?.clientInfo ?? null,
            requestedProtocol: requested,
            protocolVersion,
          });
          return {
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: SERVER_NAME, version: SERVER_VERSION, title: 'DSH Bridge (DeepSeek Harness)' },
              instructions: INSTRUCTIONS,
            },
          };
        }
        case 'notifications/initialized':
        case 'initialized':
          logger.info('client initialized');
          return undefined;
        case 'notifications/cancelled': {
          const requestId = params?.requestId;
          const controller = pendingRequests.get(String(requestId));
          if (controller !== undefined) {
            logger.warn('client cancelled a request', { requestId });
            controller.abort();
          }
          return undefined;
        }
        case 'ping':
          return { jsonrpc: '2.0', id, result: {} };
        case 'tools/list':
          return {
            jsonrpc: '2.0',
            id,
            result: { tools: tools.map((tool) => ({ ...tool })) },
          };
        case 'tools/call': {
          const name = params?.name;
          if (typeof name !== 'string' || !toolIndex.has(name)) {
            throw new RpcError(-32602, `unknown tool: ${String(name)}`, { tool: name });
          }
          const args = params?.arguments ?? {};
          const controller = new AbortController();
          const key = String(id);
          pendingRequests.set(key, controller);
          const startedAt = Date.now();
          try {
            logger.info('tool call', { name, id, args: summarizeArgs(args) });
            const payload = await runtime.call(name, args, { signal: controller.signal });
            logger.info('tool call finished', {
              name,
              id,
              ms: Date.now() - startedAt,
              ok: payload?.ok !== false,
            });
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
                structuredContent: payload,
                isError: false,
              },
            };
          } catch (error) {
            const code = typeof error?.code === 'string' ? error.code : 'TOOL_FAILED';
            const body = {
              ok: false,
              code,
              message: error instanceof Error ? error.message : String(error),
              details: error?.details ?? null,
            };
            logger.warn('tool call failed', { name, id, code, message: body.message });
            return {
              jsonrpc: '2.0',
              id,
              result: {
                content: [{ type: 'text', text: JSON.stringify(body, null, 2) }],
                structuredContent: body,
                isError: true,
              },
            };
          } finally {
            pendingRequests.delete(key);
          }
        }
        case 'resources/list':
          return { jsonrpc: '2.0', id, result: { resources: [] } };
        case 'resources/templates/list':
          return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
        case 'prompts/list':
          return { jsonrpc: '2.0', id, result: { prompts: [] } };
        case 'logging/setLevel':
          return { jsonrpc: '2.0', id, result: {} };
        case 'shutdown':
          logger.info('client requested shutdown');
          shutdown('client shutdown request');
          return { jsonrpc: '2.0', id, result: {} };
        default:
          if (!hasId) {
            logger.debug('ignoring unknown notification', { method });
            return undefined;
          }
          throw new RpcError(-32601, `method not found: ${method}`, { method });
      }
    } catch (error) {
      if (error instanceof RpcError) {
        return { jsonrpc: '2.0', id: id ?? null, error: { code: error.code, message: error.message, data: error.data } };
      }
      logger.error('request handling crashed', {
        method,
        message: error instanceof Error ? error.message : String(error),
        stack: error instanceof Error ? error.stack : undefined,
      });
      return {
        jsonrpc: '2.0',
        id: id ?? null,
        error: {
          code: -32603,
          message: error instanceof Error ? error.message : 'internal error',
        },
      };
    }
  }

  /** Keep tool-call logs readable: never dump whole prompts into bridge.log. */
  function summarizeArgs(args) {
    if (args === null || typeof args !== 'object') return args;
    const summary = {};
    for (const [key, value] of Object.entries(args)) {
      if (typeof value === 'string') {
        summary[key] = value.length > 200 ? `${value.slice(0, 200)}…(+${value.length - 200})` : value;
      } else {
        summary[key] = value;
      }
    }
    return summary;
  }

  let shutdownStarted = false;
  function shutdown(reason, exitCode = 0) {
    if (shutdownStarted) return;
    shutdownStarted = true;
    shuttingDown = true;
    logger.info('shutting down', { reason, pending: pendingRequests.size });
    const waitStart = Date.now();
    const finish = () => {
      killAllChildren(reason);
      logger.info('dsh-bridge stopped', { reason, ms: Date.now() - waitStart });
      process.exit(exitCode);
    };
    if (pendingRequests.size === 0) {
      finish();
      return;
    }
    const deadline = waitStart + SHUTDOWN_GRACE_MS;
    const timer = setInterval(() => {
      if (pendingRequests.size === 0 || Date.now() > deadline) {
        clearInterval(timer);
        finish();
      }
    }, 100);
    if (typeof timer.unref === 'function') timer.unref();
  }

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    try {
      reader.feed(chunk);
    } catch (error) {
      logger.error('stdin reader failed', {
        message: error instanceof Error ? error.message : String(error),
      });
    }
  });
  process.stdin.on('end', () => shutdown('client closed stdin'));
  process.stdin.on('close', () => shutdown('client closed stdin'));
  process.stdin.on('error', (error) => {
    logger.warn('stdin error', { message: error instanceof Error ? error.message : String(error) });
    shutdown('stdin error');
  });

  process.stdout.on('error', (error) => {
    logger.error('stdout error (client likely gone)', {
      message: error instanceof Error ? error.message : String(error),
    });
    shutdown('stdout error', 1);
  });

  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => shutdown(`signal ${signal}`));
  }
  process.on('uncaughtException', (error) => {
    logger.error('uncaughtException', {
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
    });
  });
  process.on('unhandledRejection', (reason) => {
    logger.error('unhandledRejection', {
      message: reason instanceof Error ? reason.message : String(reason),
      stack: reason instanceof Error ? reason.stack : undefined,
    });
  });

  logger.info('dsh-bridge ready on stdio', {
    tools: tools.map((tool) => tool.name),
    sessions_loaded: store.all().length,
    framing: 'auto (newline | content-length)',
  });
}

main().catch((error) => {
  logger.error('fatal startup failure', {
    message: error instanceof Error ? error.message : String(error),
    stack: error instanceof Error ? error.stack : undefined,
  });
  process.exit(1);
});
