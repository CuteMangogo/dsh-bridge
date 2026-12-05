/**
 * End-to-end acceptance test for dsh-bridge.
 *
 * It speaks real MCP JSON-RPC to a real server child process, which in turn
 * spawns the real local DeepSeek Harness CLI (DeepSeek-V4.1-Flash). Nothing is
 * mocked: if a delegated agent fails to create a file, this test fails.
 *
 * Covers:
 *   1. initialize → tools/list handshake, plus strict stdout purity (every byte
 *      on the server's stdout must be a JSON-RPC frame);
 *   2. dsh_create_session really wakes DSH and produces a deliverable on disk;
 *   3. dsh_send_message keeps the same DSH session (context memory);
 *   4. dsh_list_sessions / dsh_get_session_log / dsh_rotate_session / dsh_close_session;
 *   5. parallel sessions through the MCP transport;
 *   6. Content-Length framing compatibility and graceful shutdown.
 *
 * Run: <node> tests/test_bridge.mjs [--full] [--keep]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');
const SERVER_ENTRY = path.join(PROJECT_ROOT, 'src', 'server.mjs');

const NODE_EXE = process.env.DSH_BRIDGE_NODE_EXE ?? process.execPath;

const ARGS = new Set(process.argv.slice(2));
const KEEP_TEMP = ARGS.has('--keep');
const FULL = ARGS.has('--full');

const MARKER_FILE = 'e2e_marker.txt';
const MARKER_CONTENT = 'dsh-bridge-e2e-ok';
const HANDOFF_CODE = 'BLUE-7788';
const CALL_TIMEOUT_MS = 660_000; // server-side default is 600s; leave headroom

/* ------------------------------------------------------------------ harness */

const results = [];
let currentStep = '';

function step(name) {
  currentStep = name;
  process.stdout.write(`\n▶ ${name}\n`);
}

function record(name, ok, error, extra = {}) {
  results.push({ step: currentStep, name, ok, error, extra });
  if (ok) {
    process.stdout.write(`  ✓ ${name}${extra.note ? ` — ${extra.note}` : ''}\n`);
  } else {
    process.stdout.write(`  ✗ ${name}\n      ${error?.message ?? error}\n`);
  }
}

async function check(name, fn) {
  try {
    const extra = (await fn()) ?? {};
    record(name, true, null, extra);
    return extra;
  } catch (error) {
    record(name, false, error);
    return null;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* -------------------------------------------------------------- MCP client */

class McpClient {
  /**
   * @param {{framing?: 'newline'|'headers', env?: Record<string,string>, label?: string}} options
   */
  constructor({ framing = 'newline', env = {}, label = 'main' } = {}) {
    this.framing = framing;
    this.label = label;
    this.nextId = 1;
    this.pending = new Map();
    this.stdoutRaw = '';
    this.stderrRaw = '';
    this.lineBuffer = '';
    this.headerBuffer = Buffer.alloc(0);
    this.exitInfo = null;
    this.notifications = [];

    this.child = spawn(NODE_EXE, [SERVER_ENTRY], {
      cwd: PROJECT_ROOT,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...env, DSH_BRIDGE_PLUGIN_ROOT: PROJECT_ROOT },
    });

    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.stdoutRaw += chunk;
      this.#consume(chunk);
    });
    this.child.stderr.setEncoding('utf8');
    this.child.stderr.on('data', (chunk) => {
      this.stderrRaw += chunk;
      if (this.stderrRaw.length > 200_000) this.stderrRaw = this.stderrRaw.slice(-100_000);
    });
    this.child.on('exit', (code, signal) => {
      this.exitInfo = { code, signal };
      for (const [, entry] of this.pending) {
        entry.reject(new Error(`server exited before answering (code=${code}, signal=${signal})`));
      }
      this.pending.clear();
    });
  }

  /** Parse newline-delimited JSON responses; used for the default framing run. */
  #consume(chunk) {
    if (this.framing === 'headers') {
      this.headerBuffer = Buffer.concat([this.headerBuffer, Buffer.from(chunk, 'utf8')]);
      for (;;) {
        const text = this.headerBuffer.toString('utf8');
        const boundary = text.indexOf('\r\n\r\n');
        if (boundary === -1) return;
        const header = text.slice(0, boundary);
        const match = /content-length\s*:\s*(\d+)/i.exec(header);
        if (match === null) {
          this.headerBuffer = Buffer.alloc(0);
          return;
        }
        const length = Number.parseInt(match[1], 10);
        const bodyStart = Buffer.byteLength(text.slice(0, boundary + 4), 'utf8');
        if (this.headerBuffer.length < bodyStart + length) return;
        const body = this.headerBuffer.subarray(bodyStart, bodyStart + length).toString('utf8');
        this.headerBuffer = this.headerBuffer.subarray(bodyStart + length);
        this.#dispatch(JSON.parse(body));
      }
      return;
    }
    this.lineBuffer += chunk;
    for (;;) {
      const index = this.lineBuffer.indexOf('\n');
      if (index === -1) return;
      const line = this.lineBuffer.slice(0, index).replace(/\r$/, '');
      this.lineBuffer = this.lineBuffer.slice(index + 1);
      if (line.trim().length === 0) continue;
      this.#dispatch(JSON.parse(line));
    }
  }

  #dispatch(message) {
    if (message.id !== undefined && message.id !== null && this.pending.has(message.id)) {
      const entry = this.pending.get(message.id);
      this.pending.delete(message.id);
      if (message.error) entry.reject(Object.assign(new Error(message.error.message), { rpc: message.error }));
      else entry.resolve(message.result);
      return;
    }
    this.notifications.push(message);
  }

  #write(payload) {
    const json = JSON.stringify(payload);
    if (this.framing === 'headers') {
      this.child.stdin.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    } else {
      this.child.stdin.write(`${json}\n`);
    }
  }

  /** Send a JSON-RPC request and await its result. */
  request(method, params = {}, { timeoutMs = CALL_TIMEOUT_MS } = {}) {
    const id = this.nextId++;
    const payload = { jsonrpc: '2.0', id, method, ...(params === null ? {} : { params }) };
    const promise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`timeout after ${timeoutMs}ms waiting for ${method}`));
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
      this.pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    this.#write(payload);
    return promise;
  }

  /** Send a notification (no response expected). */
  notify(method, params = {}) {
    this.#write({ jsonrpc: '2.0', method, ...(params === null ? {} : { params }) });
  }

  /** Call one MCP tool; returns `{ payload, isError, raw }`. */
  async callTool(name, args, options = {}) {
    const result = await this.request('tools/call', { name, arguments: args }, options);
    const text = result?.content?.[0]?.text ?? '';
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { raw: text };
    }
    return { payload, isError: result?.isError === true, raw: result, structured: result?.structuredContent };
  }

  /** Ask the server to exit and wait for the process. */
  async close() {
    this.child.stdin.end();
    const deadline = Date.now() + 30_000;
    while (this.exitInfo === null && Date.now() < deadline) await sleep(100);
    if (this.exitInfo === null) {
      this.child.kill();
      await sleep(500);
    }
    return this.exitInfo;
  }
}

/* --------------------------------------------------------------------- setup */

const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-bridge-e2e-${stamp}-`));
const dataDir = path.join(tempRoot, 'data');
const workspaceRoot = path.join(tempRoot, 'workspaces');
fs.mkdirSync(workspaceRoot, { recursive: true });

const SERVER_ENV = {
  DSH_BRIDGE_DATA: dataDir,
  DSH_BRIDGE_WORKSPACE_ROOT: workspaceRoot,
  DSH_BRIDGE_LOG_LEVEL: 'debug',
};

process.stdout.write(`dsh-bridge E2E\n  project : ${PROJECT_ROOT}\n  data    : ${dataDir}\n  ws root : ${workspaceRoot}\n  node    : ${NODE_EXE}\n`);

const client = new McpClient({ env: SERVER_ENV });
const startedAt = Date.now();

/* ------------------------------------------------------------------- 1. MCP */

step('1. MCP handshake and tool catalog');

let initResult = null;
await check('initialize returns protocol, capabilities and serverInfo', async () => {
  initResult = await client.request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: { roots: { listChanged: false } },
    clientInfo: { name: 'antigravity-e2e', version: '0.0.1' },
  });
  assert.equal(initResult.protocolVersion, '2024-11-05');
  assert.equal(initResult.serverInfo.name, 'dsh-bridge');
  assert.equal(initResult.capabilities.tools.listChanged, false);
  assert.ok(initResult.instructions.includes('dsh_create_session'));
  return { note: `${initResult.serverInfo.name} ${initResult.serverInfo.version}` };
});

client.notify('notifications/initialized');

let toolNames = [];
await check('tools/list exposes the six required tools', async () => {
  const listed = await client.request('tools/list', {});
  toolNames = listed.tools.map((tool) => tool.name);
  for (const required of [
    'dsh_create_session',
    'dsh_send_message',
    'dsh_rotate_session',
    'dsh_list_sessions',
    'dsh_get_session_log',
    'dsh_close_session',
  ]) {
    assert.ok(toolNames.includes(required), `missing tool ${required}`);
  }
  const create = listed.tools.find((tool) => tool.name === 'dsh_create_session');
  assert.deepEqual(create.inputSchema.required.sort(), ['prompt', 'task_name']);
  return { note: toolNames.join(', ') };
});

await check('ping answers and unknown methods return JSON-RPC -32601', async () => {
  const pong = await client.request('ping', {});
  assert.deepEqual(pong, {});
  await assert.rejects(
    () => client.request('does/not/exist', {}),
    (error) => error.rpc?.code === -32601,
  );
});

await check('stdout stays pure JSON-RPC (log lines never leak)', async () => {
  // Give any stray write a moment to land, then inspect every byte received so far.
  await sleep(300);
  const lines = client.stdoutRaw.split('\n').filter((line) => line.trim().length > 0);
  assert.ok(lines.length >= 3, `expected several frames, saw ${lines.length}`);
  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error(`non-JSON bytes on stdout: ${JSON.stringify(line.slice(0, 200))}`);
    }
    assert.equal(parsed.jsonrpc, '2.0', `frame without jsonrpc: ${line.slice(0, 160)}`);
  }
  assert.ok(!client.stdoutRaw.includes('[INFO]'), 'log lines leaked to stdout');
  assert.ok(!client.stdoutRaw.includes('[WARN]'), 'log lines leaked to stdout');
  return { note: `${lines.length} frames, all valid JSON-RPC` };
});

await check('dsh_bridge_doctor reports a runnable environment', async () => {
  const { payload, isError } = await client.callTool('dsh_bridge_doctor', {});
  assert.equal(isError, false);
  assert.equal(payload.ok, true, `doctor not ok: ${JSON.stringify(payload.dsh)}`);
  assert.equal(payload.dsh.launcher_kind, 'electron-direct');
  assert.equal(payload.dsh.exe.exists, true);
  assert.equal(payload.dsh.cli_js.exists, true);
  assert.equal(payload.dsh.model, 'deepseek-v4.1-flash');
  assert.equal(payload.charter.exists, true);
  assert.equal(payload.patch.written, true);
  return {
    note: `${payload.dsh.model_label} · launcher=${payload.dsh.launcher_kind} · charter=${payload.charter.chars} chars`,
  };
});

/* ------------------------------------------------------- 2. create session */

step('2. dsh_create_session — real DSH turn, real deliverable');

const createPrompt = [
  `在你的工作目录里创建一个文件 ${MARKER_FILE}，内容必须恰好是 ${MARKER_CONTENT}（一行，结尾可有换行，不要有其它字符）。`,
  '创建后用 read 工具回读一次确认内容，然后在最终回复里写明文件的绝对路径和回读到的内容。',
].join('\n');

let created = null;
await check('create_session returns a live session and a real reply', async () => {
  const { payload, isError } = await client.callTool('dsh_create_session', {
    task_name: 'E2E 标记文件',
    prompt: createPrompt,
    extra_rules: '这是自动化验收任务，请一次做完，不要反问。',
    ag_conversation_id: 'ag-e2e-run',
  });
  assert.equal(isError, false, `create failed: ${JSON.stringify(payload)}`);
  assert.equal(payload.ok, true);
  assert.match(payload.session_id, /^session-/);
  assert.ok(payload.reply.length > 10, 'reply is suspiciously short');
  assert.equal(payload.turn_count, 1);
  assert.ok(payload.estimated_chars > 100);
  assert.equal(payload.model.model, 'deepseek-v4.1-flash');
  created = payload;
  return {
    note: `${payload.session_id} · ${payload.duration} · ${payload.reply_chars} reply chars · ${payload.tool_calls.length} tool calls`,
  };
});

await check('the delegated worker really wrote the marker file', async () => {
  assert.ok(created !== null, 'create step failed, nothing to verify');
  const file = path.join(created.workspace_dir, MARKER_FILE);
  assert.ok(fs.existsSync(file), `expected ${file} to exist`);
  const content = fs.readFileSync(file, 'utf8');
  assert.equal(content.trim(), MARKER_CONTENT);
  return { note: `${file} (${content.trim().length} bytes)` };
});

await check('charter.md was injected in front of the first prompt', async () => {
  assert.ok(created !== null);
  const logFile = path.join(dataDir, 'logs', 'sessions', `${created.session_id}.jsonl`);
  assert.ok(fs.existsSync(logFile), `missing turn log ${logFile}`);
  const firstTurn = JSON.parse(fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)[0]);
  assert.ok(firstTurn.prompt.startsWith('# DSH 执行引擎守则'), 'charter must lead the prompt');
  assert.ok(firstTurn.prompt.includes('## 任务'));
  assert.ok(firstTurn.prompt.includes(MARKER_FILE));
  assert.ok(firstTurn.prompt.includes('这是自动化验收任务'));
  return { note: `prompt ${firstTurn.prompt_chars} chars, charter first` };
});

/* -------------------------------------------------------- 3. send_message */

step('3. dsh_send_message — same DSH session keeps its context');

await check('a follow-up question is answered from memory', async () => {
  assert.ok(created !== null);
  const { payload, isError } = await client.callTool('dsh_send_message', {
    session_id: created.session_id,
    prompt: `不要调用任何工具。只回答一个问题：刚才你创建的那个文件的文件名是什么？只输出文件名。`,
  });
  assert.equal(isError, false, `send failed: ${JSON.stringify(payload)}`);
  assert.equal(payload.ok, true);
  assert.equal(payload.session_id, created.session_id, 'session id must not change');
  assert.equal(payload.turn_count, 2);
  assert.ok(
    payload.reply.includes(MARKER_FILE),
    `reply did not mention ${MARKER_FILE}: ${payload.reply.slice(0, 300)}`,
  );
  assert.equal(payload.rotation_recommended, false);
  return { note: `turn 2 · ${payload.duration} · reply mentions ${MARKER_FILE}` };
});

/* ----------------------------------------------------------- 4. list / log */

step('4. dsh_list_sessions and dsh_get_session_log');

await check('list_sessions shows the active session', async () => {
  assert.ok(created !== null);
  const { payload } = await client.callTool('dsh_list_sessions', { status: 'active' });
  assert.equal(payload.ok, true);
  assert.equal(payload.count, 1);
  const summary = payload.sessions[0];
  assert.equal(summary.session_id, created.session_id);
  assert.equal(summary.status, 'active');
  assert.equal(summary.turn_count, 2);
  assert.equal(summary.ag_conversation_id, 'ag-e2e-run');
  assert.ok(summary.estimated_chars > 0);
  return { note: `${summary.turn_count} turns · ${summary.estimated_chars} chars` };
});

await check('list_sessions filters by ag_conversation_id', async () => {
  const { payload } = await client.callTool('dsh_list_sessions', { ag_conversation_id: 'ag-other' });
  assert.equal(payload.count, 0);
  return { note: 'unrelated conversation sees nothing' };
});

await check('get_session_log returns both turns with excerpts', async () => {
  assert.ok(created !== null);
  const { payload } = await client.callTool('dsh_get_session_log', {
    session_id: created.session_id,
    last_n_turns: 5,
  });
  assert.equal(payload.ok, true);
  assert.equal(payload.returned_turns, 2);
  assert.equal(payload.turns[1].turn, 2);
  assert.ok(payload.turns[1].prompt_excerpt.includes('文件名'));
  assert.ok(payload.turns[1].reply_excerpt.includes(MARKER_FILE));
  assert.ok(Array.isArray(payload.turns[0].tool_calls));
  return { note: `turns 1-2, log ${path.basename(payload.log_file)}` };
});

/* ------------------------------------------------------------ 5. rotation */

step('5. dsh_rotate_session — handoff to a fresh worker');

let rotated = null;
await check('rotate creates a new session in the same workspace and carries the handoff', async () => {
  assert.ok(created !== null);
  const { payload, isError } = await client.callTool('dsh_rotate_session', {
    old_session_id: created.session_id,
    handoff_summary: [
      `上一轮任务：在工作目录创建 ${MARKER_FILE}，内容为 ${MARKER_CONTENT}，已完成并回读确认。`,
      `交接暗号：${HANDOFF_CODE}（请原样记住）。`,
    ].join('\n'),
    next_prompt: `不要调用任何工具。请回答两件事：① 交接摘要里的暗号是什么？② 上一轮创建的文件叫什么名字？`,
  });
  assert.equal(isError, false, `rotate failed: ${JSON.stringify(payload)}`);
  assert.equal(payload.ok, true);
  assert.match(payload.new_session_id, /^session-/);
  assert.notEqual(payload.new_session_id, created.session_id);
  assert.equal(payload.workspace_dir, created.workspace_dir, 'rotation must reuse the workspace');
  assert.equal(payload.turn_count, 1);
  assert.equal(payload.archived.session_id, created.session_id);
  assert.equal(payload.archived.status, 'archived');
  assert.ok(payload.reply.includes(HANDOFF_CODE), `handoff code missing from reply: ${payload.reply.slice(0, 300)}`);
  assert.ok(payload.reply.includes(MARKER_FILE), 'handoff context lost');
  rotated = payload;
  return { note: `${created.session_id} → ${payload.new_session_id}` };
});

await check('rotation is reflected in list_sessions on both sides', async () => {
  const active = await client.callTool('dsh_list_sessions', { status: 'active' });
  const archived = await client.callTool('dsh_list_sessions', { status: 'archived' });
  assert.equal(active.payload.count, 1);
  assert.equal(active.payload.sessions[0].session_id, rotated.new_session_id);
  assert.equal(archived.payload.count, 1);
  assert.equal(archived.payload.sessions[0].session_id, created.session_id);
  assert.equal(archived.payload.sessions[0].rotated_to, rotated.new_session_id);
  assert.equal(active.payload.sessions[0].rotation_of, created.session_id);
  return { note: 'active=1, archived=1, links intact' };
});

await check('an archived session refuses further messages', async () => {
  const { payload, isError } = await client.callTool('dsh_send_message', {
    session_id: created.session_id,
    prompt: 'ping',
  });
  assert.equal(isError, true);
  assert.equal(payload.code, 'SESSION_ARCHIVED');
  return { note: 'SESSION_ARCHIVED as designed' };
});

/* -------------------------------------------------- 6. parallel sessions */

step('6. Parallel sessions over one server process');

let parallelA = null;
let parallelB = null;
await check('two sessions run concurrently and both deliver', async () => {
  const [a, b] = await Promise.all([
    client.callTool('dsh_create_session', {
      task_name: '并行 A',
      prompt: '不要调用工具。用一句话（不超过 20 字）说明你是 DeepSeek-V4.1-Flash，然后结束。',
      ag_conversation_id: 'ag-e2e-parallel',
    }),
    client.callTool('dsh_create_session', {
      task_name: '并行 B',
      prompt: '不要调用工具。数一下 "1,2,3" 里有几个数字，只回答数字个数。',
      ag_conversation_id: 'ag-e2e-parallel',
    }),
  ]);
  assert.equal(a.isError, false, `A failed: ${JSON.stringify(a.payload)}`);
  assert.equal(b.isError, false, `B failed: ${JSON.stringify(b.payload)}`);
  assert.notEqual(a.payload.session_id, b.payload.session_id);
  assert.notEqual(a.payload.workspace_dir, b.payload.workspace_dir);
  parallelA = a.payload;
  parallelB = b.payload;
  return { note: `A=${a.payload.duration}, B=${b.payload.duration}` };
});

await check('unknown session_id produces a typed tool error, not a crash', async () => {
  const { payload, isError } = await client.callTool('dsh_send_message', {
    session_id: 'session-does-not-exist',
    prompt: 'hi',
  });
  assert.equal(isError, true);
  assert.equal(payload.code, 'SESSION_NOT_FOUND');
  return { note: 'SESSION_NOT_FOUND' };
});

/* ------------------------------------------------------------- 7. closing */

step('7. dsh_close_session and lifecycle bookkeeping');

await check('close archives the rotated session', async () => {
  const { payload } = await client.callTool('dsh_close_session', {
    session_id: rotated.new_session_id,
    reason: 'e2e delivered',
  });
  assert.equal(payload.ok, true);
  assert.equal(payload.status, 'archived');
  assert.equal(payload.was_active, true);
  assert.equal(payload.closed_reason, 'e2e delivered');
  return { note: payload.session_id };
});

await check('closing the parallel sessions leaves nothing active', async () => {
  for (const session of [parallelA, parallelB]) {
    if (session === null) continue;
    await client.callTool('dsh_close_session', { session_id: session.session_id, reason: 'e2e cleanup' });
  }
  const active = await client.callTool('dsh_list_sessions', { status: 'active' });
  assert.equal(active.payload.count, 0);
  const archived = await client.callTool('dsh_list_sessions', { status: 'archived' });
  assert.equal(archived.payload.count, 4, `expected 4 archived sessions, saw ${archived.payload.count}`);
  return { note: '0 active / 4 archived' };
});

await check('sessions.json is valid JSON with every record accounted for', async () => {
  const file = path.join(dataDir, 'sessions.json');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ids = Object.keys(parsed.sessions);
  assert.equal(ids.length, 4);
  for (const id of ids) {
    assert.match(id, /^session-/);
    assert.ok(parsed.sessions[id].workspace_dir.startsWith(workspaceRoot));
    assert.ok(fs.existsSync(path.join(dataDir, 'logs', 'sessions', `${id}.jsonl`)));
  }
  return { note: `${ids.length} records, every turn log present` };
});

/* --------------------------------------------------- 8. stdout purity again */

step('8. stdout purity and graceful shutdown');

await check('every stdout byte received is a valid JSON-RPC frame', async () => {
  await sleep(300);
  const lines = client.stdoutRaw.split('\n').filter((line) => line.trim().length > 0);
  for (const line of lines) {
    const parsed = JSON.parse(line);
    assert.equal(parsed.jsonrpc, '2.0');
  }
  return { note: `${lines.length} frames total, zero noise` };
});

await check('bridge log exists and records the run', async () => {
  const logFile = path.join(dataDir, 'logs', 'bridge.log');
  assert.ok(fs.existsSync(logFile));
  const text = fs.readFileSync(logFile, 'utf8');
  assert.ok(text.includes('dsh-bridge ready on stdio'));
  assert.ok(text.includes('tool call'));
  const lines = text.trim().split('\n').length;
  return { note: `${lines} log lines at ${logFile}` };
});

await check('server exits cleanly when the client closes stdin', async () => {
  const exit = await client.close();
  assert.ok(exit !== null, 'server did not exit');
  assert.equal(exit.code, 0, `expected exit code 0, saw ${JSON.stringify(exit)}`);
  return { note: `exit=${exit.code}, total ${Math.round((Date.now() - startedAt) / 1000)}s` };
});

/* ------------------------------------------- 9. Content-Length framing mode */

step('9. Content-Length framing compatibility (separate server instance)');

const headerClient = new McpClient({ env: SERVER_ENV, framing: 'headers', label: 'headers' });
await check('handshake works when the client uses LSP-style framing', async () => {
  const init = await headerClient.request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'framing-test', version: '0' },
  });
  assert.equal(init.serverInfo.name, 'dsh-bridge');
  assert.equal(init.protocolVersion, '2025-06-18');
  const listed = await headerClient.request('tools/list', {});
  assert.ok(listed.tools.some((tool) => tool.name === 'dsh_create_session'));
  const doctor = await headerClient.callTool('dsh_bridge_doctor', {});
  assert.equal(doctor.payload.ok, true);
  return { note: 'initialize + tools/list + tools/call over Content-Length' };
});

await check('the Content-Length server also answers in Content-Length frames', async () => {
  assert.ok(headerClient.stdoutRaw.startsWith('Content-Length:'), `unexpected output start: ${headerClient.stdoutRaw.slice(0, 80)}`);
  const exit = await headerClient.close();
  assert.equal(exit.code, 0);
  return { note: 'framing mirrored correctly' };
});

/* ------------------------------------------------------------------ report */

const failed = results.filter((entry) => !entry.ok);
process.stdout.write(`\n${'='.repeat(66)}\n`);
process.stdout.write(`E2E: ${results.length - failed.length}/${results.length} checks passed in ${Math.round((Date.now() - startedAt) / 1000)}s\n`);
process.stdout.write(`data dir: ${dataDir}\n`);
if (failed.length > 0) {
  process.stdout.write('\nFAILURES\n');
  for (const entry of failed) {
    process.stdout.write(`✗ [${entry.step}] ${entry.name}\n  ${entry.error?.message ?? entry.error}\n`);
  }
  process.stdout.write('\n--- server stderr (tail) ---\n');
  process.stdout.write(`${client.stderrRaw.slice(-4000)}\n`);
  process.stdout.write('\n--- bridge.log (tail) ---\n');
  try {
    const logFile = path.join(dataDir, 'logs', 'bridge.log');
    process.stdout.write(`${fs.readFileSync(logFile, 'utf8').slice(-6000)}\n`);
  } catch {
    process.stdout.write('(no bridge.log)\n');
  }
  process.exitCode = 1;
} else {
  process.stdout.write('ALL E2E CHECKS PASSED\n');
}

if (!KEEP_TEMP && failed.length === 0) {
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    process.stdout.write('temp data removed (pass --keep to preserve it)\n');
  } catch (error) {
    process.stdout.write(`temp data left behind at ${tempRoot}: ${error.message}\n`);
  }
}
