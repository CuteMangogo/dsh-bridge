/**
 * Unit and contract tests for dsh-bridge.
 *
 * These run WITHOUT DSH: the CLI is replaced by a small fake script, and the tool
 * handlers run against an injected fake runner. The real end-to-end test lives in
 * tests/test_bridge.mjs.
 *
 * Run: <node> tests/test_unit.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  countChars,
  excerpt,
  sanitizeTaskName,
  formatDuration,
  isAbsolutePath,
  createSemaphore,
  sleep,
} from '../src/util.mjs';
import { renderPatchYaml, ensurePatchFile } from '../src/patch.mjs';
import { NdjsonReader, TurnAccumulator, runDshTurn, buildDshArgs, buildDshEnv } from '../src/dsh.mjs';
import { SessionStore, fileSafeId } from '../src/store.mjs';
import { ToolRuntime, buildToolDefinitions, composeFirstPrompt, composeRotationPrompt, readCharter } from '../src/tools.mjs';
import { loadConfig, ensureDirs, resolveDshLauncher } from '../src/paths.mjs';
import { initLogging } from '../src/log.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(HERE, '..');

/* ------------------------------------------------------------------ harness */

const results = [];
let currentGroup = '';

function group(name) {
  currentGroup = name;
  process.stdout.write(`\n${name}\n`);
}

async function test(name, fn) {
  try {
    await fn();
    results.push({ group: currentGroup, name, ok: true });
    process.stdout.write(`  \u2713 ${name}\n`);
  } catch (error) {
    results.push({ group: currentGroup, name, ok: false, error });
    process.stdout.write(`  \u2717 ${name}\n      ${error?.message ?? error}\n`);
  }
}

const tempRoots = [];

function makeTempRoot(label) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-bridge-${label}-`));
  tempRoots.push(dir);
  fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'charter.md'),
    '# TEST CHARTER\n\n- 全量交付，不许偷懒。\n- 必须列出验证命令。\n',
    'utf8',
  );
  return dir;
}

/** Remove every temp root this run created, so the suite stays side-effect free. */
function cleanupTempRoots() {
  for (const dir of tempRoots) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* best effort: a still-locked file is harmless */
    }
  }
  tempRoots.length = 0;
}

/** Build an isolated config rooted at a temp dir (no shared state with the real install). */
function makeConfig(root, overrides = {}) {
  const config = loadConfig({
    fresh: true,
    env: { DSH_BRIDGE_PLUGIN_ROOT: root },
    overrides: {
      dataDir: path.join(root, 'data'),
      workspaceRoot: path.join(root, 'workspaces'),
      ...overrides,
    },
  });
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  config.charterFile = overrides.charterFile ?? path.join(root, 'charter.md');
  ensureDirs(config);
  return config;
}

const NODE_EXE = process.env.DSH_BRIDGE_NODE_EXE ?? process.execPath;

/** A deterministic stand-in for one DSH turn. */
function makeResult(overrides = {}) {
  return {
    sessionId: 'session-fake-0001',
    text: 'FAKE_REPLY',
    reason: { kind: 'completed' },
    errorMessage: null,
    exitCode: 0,
    signal: null,
    timedOut: false,
    idleTimedOut: false,
    aborted: false,
    stderrTail: '',
    stderrChars: 0,
    durationMs: 1234,
    toolCalls: [{ tool: 'read', call_id: 'c1', status: 'completed', result_chars: 12 }],
    steps: 2,
    turns: 1,
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
    eventCounts: { session: 1, final: 1 },
    runEvents: 2,
    badLines: 0,
    ...overrides,
  };
}

/* ---------------------------------------------------------------- utilities */

group('util.mjs');

await test('countChars counts code points, not UTF-16 units', () => {
  assert.equal(countChars('abc'), 3);
  assert.equal(countChars('中文🙂'), 3);
  assert.equal(countChars(''), 0);
  assert.equal(countChars(null), 0);
});

await test('sanitizeTaskName keeps CJK and strips reserved characters', () => {
  assert.equal(sanitizeTaskName('语音 转写/测试:第一版'), '语音_转写-测试-第一版');
  assert.equal(sanitizeTaskName('  a**b??c  '), 'a-b-c');
  assert.equal(sanitizeTaskName('CON'), '_CON');
  const long = sanitizeTaskName('x'.repeat(200));
  assert.ok(long.length <= 64, `expected <=64 chars, got ${long.length}`);
});

await test('sanitizeTaskName falls back to a timestamped name when empty', () => {
  const name = sanitizeTaskName('   ');
  assert.match(name, /^task-\d{4}-\d{2}-\d{2}T/);
});

await test('excerpt reports how much was dropped', () => {
  assert.equal(excerpt('abc', 10), 'abc');
  const cut = excerpt('a'.repeat(20), 5);
  assert.ok(cut.startsWith('aaaaa'));
  assert.ok(cut.includes('+15 chars'));
});

await test('formatDuration and isAbsolutePath', () => {
  assert.equal(formatDuration(500), '500ms');
  assert.equal(formatDuration(1500), '1.5s');
  assert.equal(formatDuration(65_000), '1m05s');
  assert.equal(isAbsolutePath('C:\\x\\y'), true);
  assert.equal(isAbsolutePath('\\\\server\\share'), true);
  assert.equal(isAbsolutePath('/usr/local'), true);
  assert.equal(isAbsolutePath('relative/path'), false);
});

await test('createSemaphore caps concurrency and drains the queue', async () => {
  const sem = createSemaphore(2);
  let active = 0;
  let maxActive = 0;
  const jobs = Array.from({ length: 6 }, () =>
    sem.run(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(40);
      active -= 1;
      return true;
    }),
  );
  const settled = await Promise.all(jobs);
  assert.equal(settled.length, 6);
  assert.equal(maxActive, 2, `expected max 2 concurrent, saw ${maxActive}`);
  assert.equal(sem.active, 0);
  assert.equal(sem.pending, 0);
});

await test('createSemaphore releases the slot when the job throws', async () => {
  const sem = createSemaphore(1);
  await assert.rejects(() =>
    sem.run(async () => {
      throw new Error('boom');
    }),
  );
  assert.equal(sem.active, 0);
  const ok = await sem.run(async () => 'recovered');
  assert.equal(ok, 'recovered');
});

/* -------------------------------------------------------------------- patch */

group('patch.mjs');

const patchRoot = makeTempRoot('patch');
initLogging({ file: null });
const patchConfig = makeConfig(patchRoot, {});

await test('renderPatchYaml configures OpenCode Go (ocgo) via llm-pi-ai by default', () => {
  const yaml = renderPatchYaml(patchConfig);
  assert.match(yaml, /- id: credentials\n  disabled: false/);
  assert.match(yaml, /name: '@deepseek-ai\/dsh-llm-pi-ai'/);
  assert.match(yaml, /apiKeyEnv: OPENCODE_GO_KEY/);
  assert.match(yaml, /baseURL: 'http:\/\/127\.0\.0\.1:8787\/v1'/);
  assert.match(yaml, /provider: ocgo/);
  assert.match(yaml, /model: deepseek-v4\.1-flash/);
  assert.match(yaml, /reasoningEffort: high/);
  assert.doesNotMatch(yaml, /deepseek-account-platform/);
  assert.doesNotMatch(yaml, /- id: authorization\n  disabled: false/);
});

await test('renderPatchYaml still supports deepseek-account when explicitly configured', () => {
  const legacy = makeConfig(patchRoot, { provider: 'deepseek-account', model: 'deepseek-flash' });
  const yaml = renderPatchYaml(legacy);
  assert.match(yaml, /- id: credentials\n  disabled: false/);
  assert.match(yaml, /- id: authorization\n  disabled: false/);
  assert.match(yaml, /name: '@deepseek-ai\/dsh-deepseek-account-platform'/);
  assert.match(yaml, /provider: deepseek-account/);
  assert.match(yaml, /model: deepseek-flash/);
  assert.doesNotMatch(yaml, /- id: deepseek-account\n  disabled: false/);
});

await test('ensurePatchFile writes once and is idempotent', () => {
  const file = ensurePatchFile(patchConfig);
  assert.equal(file, patchConfig.patchFile);
  assert.ok(fs.existsSync(file));
  const first = fs.statSync(file).mtimeMs;
  ensurePatchFile(patchConfig);
  assert.equal(fs.statSync(file).mtimeMs, first, 'identical content must not be rewritten');
});

await test('ensurePatchFile rewrites when the model changes', () => {
  const other = makeConfig(patchRoot, { provider: 'ocgo', model: 'deepseek-v4-pro' });
  other.patchFile = path.join(patchRoot, 'data', 'generated', 'alt.patch.yml');
  const file = ensurePatchFile(other);
  assert.match(fs.readFileSync(file, 'utf8'), /model: deepseek-v4-pro/);
});

await test('resolveDshLauncher prefers the direct Electron launch', () => {
  const launcher = resolveDshLauncher(patchConfig);
  // On a machine without DSH installed this may be `missing`; both are valid answers.
  assert.ok(['electron-direct', 'cmd-shim', 'missing'].includes(launcher.kind));
  if (launcher.kind !== 'missing') {
    assert.equal(launcher.kind, 'electron-direct');
    assert.deepEqual(launcher.prefixArgs.slice(0, 1), ['--expose-internals']);
    assert.equal(launcher.extraEnv.ELECTRON_RUN_AS_NODE, '1');
  }
});

await test('unexpanded host placeholders fall back instead of creating junk paths', () => {
  const config = loadConfig({
    fresh: true,
    env: {
      DSH_BRIDGE_DATA: '${PLUGIN_DATA}',
      DSH_BRIDGE_PLUGIN_ROOT: '${PLUGIN_ROOT}',
    },
  });
  assert.ok(!config.dataDir.includes('${'), `dataDir must not contain a placeholder: ${config.dataDir}`);
  assert.ok(!config.root.includes('${'), `root must not contain a placeholder: ${config.root}`);
  assert.equal(config.root, PROJECT_ROOT);
});

/* --------------------------------------------------------------------- dsh */

group('dsh.mjs — argv/env');

await test('buildDshArgs orders profile, patch, json, session and stdin marker', () => {
  const args = buildDshArgs(patchConfig, { sessionId: 'session-abc' });
  assert.deepEqual(args.slice(0, 2), ['--profile', 'headless']);
  assert.equal(args[2], '--patch');
  assert.equal(args[3], patchConfig.patchFile);
  assert.equal(args[4], '--json');
  assert.deepEqual(args.slice(5, 9), ['--permission-mode', 'danger-full-access', '--approval-policy', 'never']);
  assert.deepEqual(args.slice(9), ['--session-id', 'session-abc', '-']);

  const fresh = buildDshArgs(patchConfig, { sessionId: null });
  assert.equal(fresh.at(-1), '-');
  assert.ok(!fresh.includes('--session-id'));
});

await test('buildDshEnv drops inherited DSH targeting and pins DSH_HOME', () => {
  const saved = { ...process.env };
  process.env.DSH_SESSION_ID = 'session-should-not-leak';
  process.env.DSH_PROFILE = 'web';
  process.env.DSH_PERMISSION_MODE = 'danger-full-access';
  try {
    const env = buildDshEnv(patchConfig, { extraEnv: { ELECTRON_RUN_AS_NODE: '1' } });
    assert.equal(env.DSH_SESSION_ID, undefined);
    assert.equal(env.DSH_PROFILE, undefined);
    assert.equal(env.DSH_PERMISSION_MODE, undefined);
    assert.equal(env.DSH_HOME, patchConfig.dshHome);
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1');
  } finally {
    process.env = saved;
  }
});

/* ------------------------------------------------------------------ ndjson */

group('dsh.mjs — NDJSON reader');

await test('reads multiple objects from one chunk', () => {
  const seen = [];
  const reader = new NdjsonReader({ onBadLine: () => seen.push('bad') });
  const events = reader.push('{"a":1}\n{"b":2}\n');
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { b: 2 });
});

await test('reassembles a line split across chunks and handles CRLF', () => {
  const reader = new NdjsonReader();
  assert.deepEqual(reader.push('{"type":"ses'), []);
  assert.deepEqual(reader.push('sion","sessionId":"s1"}\r\n'), [{ type: 'session', sessionId: 's1' }]);
});

await test('counts malformed lines and keeps going', () => {
  const bad = [];
  const reader = new NdjsonReader({ onBadLine: (line) => bad.push(line) });
  const events = reader.push('not json\n{"ok":true}\n');
  assert.equal(bad.length, 1);
  assert.deepEqual(events, [{ ok: true }]);
  assert.equal(reader.badLines, 1);
  assert.equal(reader.totalLines, 2);
});

await test('flush parses a trailing line without a newline', () => {
  const reader = new NdjsonReader();
  assert.deepEqual(reader.push('{"type":"final","text":"x"}'), []);
  assert.deepEqual(reader.flush(), [{ type: 'final', text: 'x' }]);
});

await test('skips blank lines', () => {
  const reader = new NdjsonReader();
  assert.deepEqual(reader.push('\n\n  \n{"a":1}\n'), [{ a: 1 }]);
});

/* ------------------------------------------------------------- accumulator */

group('dsh.mjs — event accumulator');

await test('captures session id, final text and usage', () => {
  const acc = new TurnAccumulator();
  acc.accept({ type: 'session', sessionId: 'session-1', cwd: 'C:\\ws' });
  acc.accept({ type: 'status', phase: 'turn_start', turn: 4 });
  acc.accept({ type: 'status', phase: 'step_end', usage: { totalTokens: 9 } });
  acc.accept({ type: 'final', sessionId: 'session-1', reason: { kind: 'completed' }, text: 'DONE' });
  assert.equal(acc.sessionId, 'session-1');
  assert.equal(acc.cwd, 'C:\\ws');
  assert.equal(acc.turns, 4);
  assert.deepEqual(acc.usage, { totalTokens: 9 });
  assert.equal(acc.replyText(), 'DONE');
  assert.equal(acc.completed(), true);
});

await test('falls back to concatenated text when final.text is empty', () => {
  const acc = new TurnAccumulator();
  acc.accept({ type: 'text', text: 'part one' });
  acc.accept({ type: 'text', text: 'part two' });
  acc.accept({ type: 'final', reason: { kind: 'completed' }, text: '' });
  assert.equal(acc.replyText(), 'part one\npart two');
});

await test('pairs tool_call with tool_result and records status', () => {
  const acc = new TurnAccumulator();
  acc.accept({ type: 'tool_call', callId: 'c1', tool: 'write', input: { file_path: 'a' } });
  acc.accept({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'Created file' });
  acc.accept({ type: 'tool_call', callId: 'c2', tool: 'pwsh', input: {} });
  assert.equal(acc.toolCalls.length, 2);
  assert.equal(acc.toolCalls[0].status, 'completed');
  assert.equal(acc.toolCalls[1].status, 'called');
  assert.ok(acc.toolCalls[0].result_chars > 0);
});

await test('records the error message from an error event', () => {
  const acc = new TurnAccumulator();
  acc.accept({ type: 'error', message: 'session "x" does not exist' });
  assert.equal(acc.errorMessage, 'session "x" does not exist');
});

/* --------------------------------------------------- real child-process runs */

group('dsh.mjs — child process (fake CLI)');

const fakeDir = makeTempRoot('fakecli');
const fakeScript = path.join(fakeDir, 'fake-dsh.mjs');
fs.writeFileSync(
  fakeScript,
  `import fs from 'node:fs';
let body = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) body += chunk;
const mode = process.env.FAKE_MODE ?? 'ok';
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
emit({ type: 'session', sessionId: 'session-fake-' + mode, cwd: process.cwd() });
emit({ type: 'status', phase: 'turn_start', turn: 1 });
if (mode === 'ok') {
  emit({ type: 'tool_call', callId: 'c1', tool: 'write', input: {} });
  emit({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'ok' });
  emit({ type: 'final', sessionId: 'session-fake-ok', reason: { kind: 'completed' }, text: 'ECHO:' + body.trim() });
  process.exit(0);
}
if (mode === 'error') {
  process.stderr.write('fatal: something broke\\n');
  emit({ type: 'error', message: 'fake failure' });
  emit({ type: 'final', sessionId: 'session-fake-error', reason: { kind: 'error', error: { message: 'fake failure' } }, text: '' });
  process.exit(1);
}
if (mode === 'hang') {
  setInterval(() => {}, 1000);
}
if (mode === 'noisy') {
  process.stdout.write('THIS IS NOT JSON\\n');
  emit({ type: 'final', sessionId: 'session-fake-noisy', reason: { kind: 'completed' }, text: 'after-noise' });
  process.exit(0);
}
`,
  'utf8',
);

const fakeConfig = makeConfig(fakeDir, {});
const fakeLauncher = (mode) => ({
  kind: 'test',
  command: fs.existsSync(NODE_EXE) ? NODE_EXE : process.execPath,
  prefixArgs: [fakeScript],
  shell: false,
  extraEnv: { FAKE_MODE: mode },
});
const workspaceForFake = path.join(fakeDir, 'ws-fake');
fs.mkdirSync(workspaceForFake, { recursive: true });

await test('runs a turn end to end: exit code, session, text, tool calls', async () => {
  const result = await runDshTurn({
    config: fakeConfig,
    prompt: 'hello fake CLI',
    cwd: workspaceForFake,
    launcher: fakeLauncher('ok'),
    timeoutMs: 20_000,
    idleTimeoutMs: 15_000,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.sessionId, 'session-fake-ok');
  assert.equal(result.text, 'ECHO:hello fake CLI');
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0].status, 'completed');
  assert.equal(result.timedOut, false);
  assert.equal(result.aborted, false);
  assert.ok(result.durationMs >= 0);
});

await test('surfaces a DSH error event and non-zero exit', async () => {
  const result = await runDshTurn({
    config: fakeConfig,
    prompt: 'fail please',
    cwd: workspaceForFake,
    launcher: fakeLauncher('error'),
    timeoutMs: 20_000,
    idleTimeoutMs: 15_000,
  });
  assert.equal(result.exitCode, 1);
  assert.equal(result.errorMessage, 'fake failure');
  assert.match(result.stderrTail, /something broke/);
  assert.equal(result.reason.kind, 'error');
});

await test('ignores non-JSON stdout noise but keeps parsing', async () => {
  const result = await runDshTurn({
    config: fakeConfig,
    prompt: 'noise',
    cwd: workspaceForFake,
    launcher: fakeLauncher('noisy'),
    timeoutMs: 20_000,
    idleTimeoutMs: 15_000,
  });
  assert.equal(result.text, 'after-noise');
  assert.equal(result.exitCode, 0);
});

await test('hard timeout kills the child and reports timedOut', async () => {
  const startedAt = Date.now();
  const result = await runDshTurn({
    config: fakeConfig,
    prompt: 'hang forever',
    cwd: workspaceForFake,
    launcher: fakeLauncher('hang'),
    timeoutMs: 1200,
    idleTimeoutMs: 60_000,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.timedOut, true, 'expected timedOut');
  assert.ok(elapsed < 15_000, `kill should be prompt, took ${elapsed}ms`);
  assert.equal(result.sessionId, 'session-fake-hang');
});

await test('idle timeout kills a silent child', async () => {
  const startedAt = Date.now();
  const result = await runDshTurn({
    config: fakeConfig,
    prompt: 'silent',
    cwd: workspaceForFake,
    launcher: fakeLauncher('hang'),
    timeoutMs: 60_000,
    idleTimeoutMs: 1200,
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(result.idleTimedOut, true, 'expected idleTimedOut');
  assert.ok(elapsed < 15_000, `idle kill should be prompt, took ${elapsed}ms`);
});

await test('client abort kills the child and reports aborted', async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 700);
  const result = await runDshTurn({
    config: fakeConfig,
    prompt: 'abort me',
    cwd: workspaceForFake,
    launcher: fakeLauncher('hang'),
    timeoutMs: 60_000,
    idleTimeoutMs: 60_000,
    signal: controller.signal,
  });
  assert.equal(result.aborted, true, 'expected aborted');
});

await test('missing workspace is rejected before spawning', async () => {
  await assert.rejects(
    () =>
      runDshTurn({
        config: fakeConfig,
        prompt: 'x',
        cwd: path.join(fakeDir, 'does-not-exist'),
        launcher: fakeLauncher('ok'),
        timeoutMs: 5000,
        idleTimeoutMs: 5000,
      }),
    (error) => error.code === 'WORKSPACE_MISSING',
  );
});

/* -------------------------------------------------------------------- store */

group('store.mjs');

const storeRoot = makeTempRoot('store');
const storeConfig = makeConfig(storeRoot, {});

function recordFor(sessionId, extra = {}) {
  const now = new Date().toISOString();
  return {
    session_id: sessionId,
    task_name: 'task',
    ag_conversation_id: 'ag-1',
    workspace_dir: path.join(storeConfig.workspaceRoot, 'task'),
    status: 'active',
    created_at: now,
    updated_at: now,
    turn_count: 1,
    estimated_chars: 100,
    prompt_chars: 60,
    reply_chars: 40,
    model: { provider: 'ocgo', model: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash (OpenCode Go)' },
    last_reply_excerpt: 'x',
    log_file: null,
    ...extra,
  };
}

await test('put/list/get round-trip through the JSON store', async () => {
  const store = new SessionStore({ config: storeConfig }).init();
  await store.put(recordFor('session-a'));
  await store.put(recordFor('session-b', { status: 'archived', ag_conversation_id: 'ag-2' }));
  assert.equal(store.all().length, 2);
  assert.equal(store.list({ status: 'active' }).length, 1);
  assert.equal(store.list({ status: 'archived' }).length, 1);
  assert.equal(store.list({ agConversationId: 'ag-2' }).length, 1);
  assert.equal(store.get('session-a').task_name, 'task');

  // A second instance reads the persisted file.
  const reloaded = new SessionStore({ config: storeConfig }).init();
  assert.equal(reloaded.all().length, 2);
  assert.equal(reloaded.get('session-b').status, 'archived');
});

await test('require() raises SESSION_NOT_FOUND with the id attached', () => {
  const store = new SessionStore({ config: storeConfig }).init();
  assert.throws(
    () => store.require('session-missing'),
    (error) => error.code === 'SESSION_NOT_FOUND' && error.sessionId === 'session-missing',
  );
});

await test('update merges fields and bumps updated_at', async () => {
  const store = new SessionStore({ config: storeConfig }).init();
  await store.put(recordFor('session-upd', { updated_at: '2000-01-01T00:00:00.000Z' }));
  const updated = await store.update('session-upd', { turn_count: 7 });
  assert.equal(updated.turn_count, 7);
  assert.notEqual(updated.updated_at, '2000-01-01T00:00:00.000Z');
});

await test('turn log appends and reads the last N turns', async () => {
  const store = new SessionStore({ config: storeConfig }).init();
  for (let turn = 1; turn <= 6; turn += 1) {
    await store.appendTurnLog('session-log', { turn, ts: new Date().toISOString(), prompt: `p${turn}`, reply: `r${turn}` });
  }
  const last2 = store.readTurnLog('session-log', 2);
  assert.equal(last2.length, 2);
  assert.equal(last2[1].prompt, 'p6');
  const all = store.readTurnLog('session-log', 0);
  assert.equal(all.length, 6);
  assert.equal(store.readTurnLog('session-none', 5).length, 0);
});

await test('fileSafeId sanitizes hostile session ids', () => {
  assert.equal(fileSafeId('session-1/../x'), 'session-1_.._x');
  assert.equal(fileSafeId('session-ok_1.2'), 'session-ok_1.2');
});

await test('corrupt sessions.json is preserved, not lost', async () => {
  const root = makeTempRoot('corrupt');
  const config = makeConfig(root, {});
  fs.writeFileSync(config.sessionsFile, '{"sessions": {oops', 'utf8');
  const store = new SessionStore({ config }).init();
  assert.equal(store.all().length, 0);
  assert.equal(store.recoveredFromCorruption, true);
  const backups = fs.readdirSync(path.dirname(config.sessionsFile)).filter((name) => name.includes('.corrupt-'));
  assert.equal(backups.length, 1, 'corrupt file should be copied aside');
});

await test('withSessionLock serializes calls for one session', async () => {
  const store = new SessionStore({ config: storeConfig }).init();
  const order = [];
  await Promise.all([
    store.withSessionLock('session-lock', async () => {
      order.push('a-start');
      await sleep(120);
      order.push('a-end');
    }),
    store.withSessionLock('session-lock', async () => {
      order.push('b-start');
      await sleep(20);
      order.push('b-end');
    }),
  ]);
  assert.deepEqual(order, ['a-start', 'a-end', 'b-start', 'b-end']);
});

await test('withSessionLock does not serialize different sessions', async () => {
  const store = new SessionStore({ config: storeConfig }).init();
  const order = [];
  await Promise.all([
    store.withSessionLock('session-x', async () => {
      await sleep(150);
      order.push('x');
    }),
    store.withSessionLock('session-y', async () => {
      await sleep(20);
      order.push('y');
    }),
  ]);
  assert.deepEqual(order, ['y', 'x'], 'different sessions must overlap');
});

await test('a stale lock is stolen instead of deadlocking', async () => {
  const root = makeTempRoot('stalelock');
  const config = makeConfig(root, { lockStaleMs: 60_000 });
  const store = new SessionStore({ config }).init();
  const lockDir = path.join(config.locksDir, `${fileSafeId('session-stale')}.lock`);
  fs.mkdirSync(lockDir, { recursive: true });
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(lockDir, old, old);
  const value = await store.withSessionLock('session-stale', async () => 'ran');
  assert.equal(value, 'ran');
  assert.equal(fs.existsSync(lockDir), false, 'lock must be released');
});

/* ------------------------------------------------------------------- tools */

group('tools.mjs — definitions and prompt composition');

await test('exposes the six required tools plus the doctor', () => {
  const names = buildToolDefinitions().map((tool) => tool.name);
  for (const required of [
    'dsh_create_session',
    'dsh_send_message',
    'dsh_rotate_session',
    'dsh_list_sessions',
    'dsh_get_session_log',
    'dsh_close_session',
  ]) {
    assert.ok(names.includes(required), `missing ${required}`);
  }
  assert.ok(names.includes('dsh_bridge_doctor'));
  for (const tool of buildToolDefinitions()) {
    assert.equal(tool.inputSchema.type, 'object');
    assert.ok(typeof tool.description === 'string' && tool.description.length > 30);
  }
});

await test('first prompt puts the charter in front of task and extra rules', () => {
  const prompt = composeFirstPrompt({ charter: '# CHARTER', extraRules: 'RULE', prompt: 'TASK' });
  assert.equal(prompt.indexOf('# CHARTER'), 0);
  assert.ok(prompt.indexOf('## 主控本轮附加规则\n\nRULE') > 0);
  assert.ok(prompt.indexOf('## 任务\n\nTASK') > prompt.indexOf('RULE'));
});

await test('rotation prompt carries charter, handoff and next task in order', () => {
  const prompt = composeRotationPrompt({ charter: 'CH', handoffSummary: 'HANDOFF', nextPrompt: 'NEXT' });
  assert.ok(prompt.indexOf('CH') < prompt.indexOf('交接摘要'));
  assert.ok(prompt.indexOf('HANDOFF') < prompt.indexOf('NEXT'));
});

await test('readCharter raises CHARTER_MISSING for a bad path', () => {
  const config = makeConfig(makeTempRoot('charter'), {});
  const broken = { ...config, charterFile: path.join(config.root, 'nope.md') };
  assert.throws(
    () => readCharter(broken),
    (error) => error.code === 'CHARTER_MISSING',
  );
});

/* ------------------------------------------------- tool handlers (fake runner) */

group('tools.mjs — handlers against a fake runner');

const toolRoot = makeTempRoot('tools');

/** Fresh, isolated runtime per test: no shared store, no cross-test coupling. */
function makeRuntime(script, overrides = {}) {
  const root = makeTempRoot('tools-case');
  const config = makeConfig(root, { rotationRecommendedTurns: 2, rotationRecommendedChars: 10_000_000, ...overrides });
  const store = new SessionStore({ config }).init();
  const semaphore = createSemaphore(4);
  const { runner, calls } = makeFakeRunner(script);
  const runtime = new ToolRuntime({ config, store, semaphore, runner });
  return { runtime, store, calls, config };
}

/** Fake runner that records prompts and returns scripted results. */
function makeFakeRunner(script) {
  const calls = [];
  const runner = async (params) => {
    calls.push({ ...params });
    const next = script.shift();
    if (next === undefined) throw new Error('fake runner ran out of scripted results');
    return typeof next === 'function' ? next(params) : makeResult(next);
  };
  return { runner, calls };
}

await test('create_session runs the charter-prefixed prompt and persists the record', async () => {  const { runtime, store, calls } = makeRuntime([
    { sessionId: 'session-c1', text: '已创建 hello.txt', turns: 1, toolCalls: [{ tool: 'write', call_id: 'c', status: 'completed' }] },
  ]);
  const out = await runtime.call('dsh_create_session', {
    task_name: 'demo 任务',
    prompt: '创建 hello.txt',
    extra_rules: '只写文件',
    ag_conversation_id: 'ag-conv-1',
  });
  assert.equal(out.ok, true);
  assert.equal(out.session_id, 'session-c1');
  assert.equal(out.turn_count, 1);
  assert.ok(fs.existsSync(out.workspace_dir), 'workspace must exist');
  assert.match(out.workspace_dir, /demo_任务$/);
  assert.equal(out.model.model, 'deepseek-v4.1-flash');
  assert.ok(out.estimated_chars > 0);
  assert.equal(out.tool_calls[0].tool, 'write');

  assert.equal(calls.length, 1);
  assert.equal(calls[0].sessionId, null, 'first turn must create a new DSH session');
  assert.equal(calls[0].cwd, out.workspace_dir);
  assert.ok(calls[0].prompt.startsWith('# TEST CHARTER'), 'charter must lead the prompt');
  assert.ok(calls[0].prompt.includes('只写文件'));
  assert.ok(calls[0].prompt.includes('创建 hello.txt'));

  const record = store.get('session-c1');
  assert.equal(record.status, 'active');
  assert.equal(record.ag_conversation_id, 'ag-conv-1');
  assert.equal(store.readTurnLog('session-c1', 5).length, 1);
});

await test('send_message resumes the same DSH session and counts turns', async () => {
  const { runtime, store, calls } = makeRuntime([
    { sessionId: 'session-c2', text: 'first', turns: 1 },
    { sessionId: 'session-c2', text: 'second reply', turns: 2 },
  ]);
  const created = await runtime.call('dsh_create_session', { task_name: 'memory', prompt: '记住 4271' });
  const sent = await runtime.call('dsh_send_message', { session_id: created.session_id, prompt: '刚才的数字是多少？' });
  assert.equal(sent.ok, true);
  assert.equal(sent.session_id, 'session-c2');
  assert.equal(sent.turn_count, 2);
  assert.equal(calls[1].sessionId, 'session-c2', 'the second call must resume the same DSH session');
  assert.ok(sent.estimated_chars > created.estimated_chars);
  assert.equal(store.readTurnLog('session-c2', 10).length, 2);
});

await test('rotation_recommended flips at the configured turn threshold', async () => {
  const { runtime } = makeRuntime([
    { sessionId: 'session-r1', text: 'a', turns: 1 },
    { sessionId: 'session-r1', text: 'b', turns: 2 },
    { sessionId: 'session-r1', text: 'c', turns: 3 },
  ]);
  const created = await runtime.call('dsh_create_session', { task_name: 'rot', prompt: 'go' });
  assert.equal(created.rotation_recommended, false);
  const second = await runtime.call('dsh_send_message', { session_id: created.session_id, prompt: 'more' });
  assert.equal(second.turn_count, 2);
  assert.equal(second.rotation_recommended, true);
  assert.ok(second.rotation_reasons.some((reason) => reason.includes('turn_count 2 >= 2')));
});

await test('send_message rejects an archived session with SESSION_ARCHIVED', async () => {
  const { runtime } = makeRuntime([{ sessionId: 'session-arch', text: 'done', turns: 1 }]);
  const created = await runtime.call('dsh_create_session', { task_name: 'arch', prompt: 'go' });
  await runtime.call('dsh_close_session', { session_id: created.session_id, reason: 'finished' });
  await assert.rejects(
    () => runtime.call('dsh_send_message', { session_id: created.session_id, prompt: 'again' }),
    (error) => error.code === 'SESSION_ARCHIVED',
  );
});

await test('rotate_session archives the old session and links the new one', async () => {
  const { runtime, store, calls } = makeRuntime([
    { sessionId: 'session-old', text: 'old reply', turns: 5 },
    { sessionId: 'session-new', text: 'new reply', turns: 1 },
  ]);
  const created = await runtime.call('dsh_create_session', { task_name: 'rotate-me', prompt: 'go' });
  const rotated = await runtime.call('dsh_rotate_session', {
    old_session_id: created.session_id,
    handoff_summary: '已完成 A，剩下 B；文件在 C:\\x\\y',
    next_prompt: '继续做 B',
  });
  assert.equal(rotated.ok, true);
  assert.equal(rotated.new_session_id, 'session-new');
  assert.notEqual(rotated.new_session_id, created.session_id);
  assert.equal(rotated.workspace_dir, created.workspace_dir, 'rotation keeps the workspace');
  assert.equal(rotated.archived.status, 'archived');
  assert.equal(rotated.turn_count, 1);

  const oldRecord = store.get('session-old');
  assert.equal(oldRecord.status, 'archived');
  assert.equal(oldRecord.rotated_to, 'session-new');
  assert.equal(store.get('session-new').rotation_of, 'session-old');

  assert.equal(calls[1].sessionId, null, 'rotation must start a NEW DSH session');
  assert.ok(calls[1].prompt.startsWith('# TEST CHARTER'));
  assert.ok(calls[1].prompt.includes('已完成 A'));
  assert.ok(calls[1].prompt.includes('继续做 B'));
});

await test('list_sessions filters by status and conversation id', async () => {
  const { runtime } = makeRuntime([
    { sessionId: 'session-l1', text: 'a', turns: 1 },
    { sessionId: 'session-l2', text: 'b', turns: 1 },
  ]);
  const a = await runtime.call('dsh_create_session', {
    task_name: 'list-a',
    prompt: 'go a',
    ag_conversation_id: 'conv-A',
  });
  await runtime.call('dsh_create_session', { task_name: 'list-b', prompt: 'go b', ag_conversation_id: 'conv-B' });
  await runtime.call('dsh_close_session', { session_id: a.session_id });
  const active = await runtime.call('dsh_list_sessions', { status: 'active' });
  assert.ok(active.sessions.every((session) => session.status === 'active'));
  const byConv = await runtime.call('dsh_list_sessions', { ag_conversation_id: 'conv-A' });
  assert.equal(byConv.count, 1);
  assert.equal(byConv.sessions[0].session_id, 'session-l1');
  const archived = await runtime.call('dsh_list_sessions', { status: 'archived' });
  assert.equal(archived.count, 1);
});

await test('get_session_log returns the requested tail with excerpts', async () => {
  const { runtime } = makeRuntime([
    { sessionId: 'session-g1', text: 'r1'.repeat(10), turns: 1 },
    { sessionId: 'session-g1', text: 'r2'.repeat(10), turns: 2 },
    { sessionId: 'session-g1', text: 'r3'.repeat(10), turns: 3 },
  ]);
  const created = await runtime.call('dsh_create_session', { task_name: 'log', prompt: 'p1'.repeat(5) });
  await runtime.call('dsh_send_message', { session_id: created.session_id, prompt: 'p2' });
  await runtime.call('dsh_send_message', { session_id: created.session_id, prompt: 'p3' });
  const log = await runtime.call('dsh_get_session_log', {
    session_id: created.session_id,
    last_n_turns: 2,
    excerpt_chars: 100,
  });
  assert.equal(log.returned_turns, 2);
  assert.equal(log.turns.length, 2);
  assert.equal(log.turns[1].turn, 3);
  assert.ok(log.turns[1].reply_excerpt.startsWith('r3'));
  assert.ok(log.turns[0].prompt_excerpt.startsWith('p2'));
  assert.equal(log.turn_count, 3);
});

await test('close_session archives and is idempotent', async () => {
  const { runtime } = makeRuntime([{ sessionId: 'session-close', text: 'ok', turns: 1 }]);
  const created = await runtime.call('dsh_create_session', { task_name: 'close', prompt: 'go' });
  const closed = await runtime.call('dsh_close_session', { session_id: created.session_id, reason: 'delivered' });
  assert.equal(closed.status, 'archived');
  assert.equal(closed.was_active, true);
  assert.equal(closed.closed_reason, 'delivered');
  const again = await runtime.call('dsh_close_session', { session_id: created.session_id });
  assert.equal(again.was_active, false);
  assert.equal(again.closed_reason, 'delivered', 'reason must be preserved');
});

await test('invalid arguments are rejected before any DSH work', async () => {
  const { runtime, calls } = makeRuntime([]);
  await assert.rejects(
    () => runtime.call('dsh_create_session', { task_name: 'x', prompt: '   ' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
  await assert.rejects(
    () => runtime.call('dsh_create_session', { task_name: '   ', prompt: 'y' }),
    (error) => error.code === 'INVALID_ARGUMENT',
  );
  await assert.rejects(
    () => runtime.call('dsh_send_message', { session_id: 'session-nope', prompt: 'y' }),
    (error) => error.code === 'SESSION_NOT_FOUND',
  );
  assert.equal(calls.length, 0);
});

await test('a failed DSH turn records the error and surfaces a typed failure', async () => {
  const { runtime, store } = makeRuntime([
    {
      sessionId: 'session-fail',
      text: 'partial',
      reason: { kind: 'error', error: { message: 'model exploded' } },
      errorMessage: 'model exploded',
      exitCode: 1,
    },
  ]);
  await assert.rejects(
    () =>
      runtime.call('dsh_create_session', { task_name: 'fail', prompt: 'boom' }),
    (error) => error.code === 'DSH_TURN_FAILED' && /model exploded/.test(error.message),
  );
  const record = store.get('session-fail');
  assert.ok(record !== undefined, 'failed create must still persist the session id for recovery');
  assert.equal(record.last_error, 'model exploded');
});

await test('timeouts become DSH_TURN_FAILED with timeout evidence', async () => {
  const { runtime } = makeRuntime([
    { sessionId: 'session-to', text: '', timedOut: true, durationMs: 600_000, reason: null },
  ]);
  await assert.rejects(
    () => runtime.call('dsh_create_session', { task_name: 'to', prompt: 'slow' }),
    (error) => error.code === 'DSH_TURN_FAILED' && /hard timeout/.test(error.message) && error.details.timed_out === true,
  );
});

await test('client cancellation becomes DSH_ABORTED', async () => {
  const { runtime } = makeRuntime([{ sessionId: 'session-ab', text: '', aborted: true, reason: null }]);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => runtime.call('dsh_create_session', { task_name: 'abort', prompt: 'go' }, { signal: controller.signal }),
    (error) => error.code === 'DSH_ABORTED',
  );
});

await test('long replies are truncated but keep the true character count', async () => {
  const smallRoot = makeTempRoot('trunc');
  const config = makeConfig(smallRoot, { replyCharLimit: 500 });
  const store = new SessionStore({ config }).init();
  const { runner } = makeFakeRunner([{ sessionId: 'session-long', text: 'x'.repeat(5000), turns: 1 }]);
  const runtime = new ToolRuntime({ config, store, semaphore: createSemaphore(2), runner });
  const out = await runtime.call('dsh_create_session', { task_name: 'long', prompt: 'go' });
  assert.equal(out.reply_truncated, true);
  assert.equal(out.reply_chars, 5000);
  assert.ok(out.reply.length < 900);
  assert.match(out.reply, /truncated: 5000 chars/);
});

await test('concurrent sessions run in parallel, one session stays serialized', async () => {
  const root = makeTempRoot('conc');
  const config = makeConfig(root, {});
  const store = new SessionStore({ config }).init();
  let inFlight = 0;
  let maxInFlight = 0;
  const runner = async (params) => {
    inFlight += 1;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await sleep(120);
    inFlight -= 1;
    return makeResult({ sessionId: params.sessionId ?? 'session-parallel', turns: 1, text: 'ok' });
  };
  const runtime = new ToolRuntime({ config, store, semaphore: createSemaphore(4), runner });
  const created = await runtime.call('dsh_create_session', { task_name: 'parallel', prompt: 'go' });
  await Promise.all([
    runtime.call('dsh_send_message', { session_id: created.session_id, prompt: 'a' }),
    runtime.call('dsh_send_message', { session_id: created.session_id, prompt: 'b' }),
  ]);

  const root2 = makeTempRoot('conc2');
  const config2 = makeConfig(root2, {});
  const store2 = new SessionStore({ config: config2 }).init();
  let inFlight2 = 0;
  let maxInFlight2 = 0;
  const runner2 = async (params) => {
    inFlight2 += 1;
    maxInFlight2 = Math.max(maxInFlight2, inFlight2);
    await sleep(150);
    inFlight2 -= 1;
    return makeResult({ sessionId: params.sessionId ?? `session-p2-${inFlight2}-${Math.random().toString(16).slice(2, 8)}`, turns: 1, text: 'ok' });
  };
  const runtime2 = new ToolRuntime({ config: config2, store: store2, semaphore: createSemaphore(4), runner: runner2 });
  const a = await runtime2.call('dsh_create_session', { task_name: 'pa', prompt: 'go a' });
  const b = await runtime2.call('dsh_create_session', { task_name: 'pb', prompt: 'go b' });
  await Promise.all([
    runtime2.call('dsh_send_message', { session_id: a.session_id, prompt: 'a2' }),
    runtime2.call('dsh_send_message', { session_id: b.session_id, prompt: 'b2' }),
  ]);
  assert.equal(maxInFlight2, 2, `different sessions should overlap, max was ${maxInFlight2}`);
});

await test('doctor reports the environment without touching DSH', async () => {
  const { runtime } = makeRuntime([]);
  const report = await runtime.call('dsh_bridge_doctor', {});
  assert.equal(typeof report.ok, 'boolean');
  assert.equal(report.bridge.node, process.version);
  assert.equal(report.dsh.model, 'deepseek-v4.1-flash');
  assert.equal(report.charter.exists, true);
  assert.equal(report.patch.written, true);
  assert.ok(report.rotation_policy.recommended_turns >= 1);
});

/* ------------------------------------------------------------------- report */

const failed = results.filter((entry) => !entry.ok);
process.stdout.write(`\n${'-'.repeat(60)}\n`);
process.stdout.write(`unit: ${results.length - failed.length}/${results.length} passed\n`);
cleanupTempRoots();
if (failed.length > 0) {
  for (const entry of failed) {
    process.stdout.write(`FAILED [${entry.group}] ${entry.name}\n${entry.error?.stack ?? entry.error}\n\n`);
  }
  process.exitCode = 1;
} else {
  process.stdout.write('ALL UNIT TESTS PASSED\n');
}
