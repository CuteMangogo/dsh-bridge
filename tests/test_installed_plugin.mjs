#!/usr/bin/env node
/**
 * Verify an INSTALLED plugin package exactly the way Antigravity will launch it.
 *
 *   node tests/test_installed_plugin.mjs [pluginDir] [--no-create]
 *
 * What it does:
 *   1. reads `<pluginDir>/mcp_config.json` and `<pluginDir>/plugin.json`;
 *   2. substitutes `${PLUGIN_ROOT}` / `${PLUGIN_DATA}` like the host does
 *      (PLUGIN_DATA gets a throwaway temp directory so real data is untouched);
 *   3. spawns the configured command with the configured args/env;
 *   4. runs the MCP handshake, calls `dsh_bridge_doctor`, and (unless --no-create)
 *      one real `dsh_create_session` to prove the packaged copy can reach DSH;
 *   5. closes stdin and asserts a clean exit.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const DEFAULT_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'dsh-bridge');
const args = process.argv.slice(2);
const NO_CREATE = args.includes('--no-create');
const pluginDir = path.resolve(args.find((arg) => !arg.startsWith('--')) ?? DEFAULT_DIR);

const say = (line = '') => process.stdout.write(`${line}\n`);
say(`installed-plugin check: ${pluginDir}`);

/* --------------------------------------------------------------- 1. files */

assert.ok(fs.existsSync(pluginDir), `plugin directory not found: ${pluginDir}`);
const pluginJson = JSON.parse(fs.readFileSync(path.join(pluginDir, 'plugin.json'), 'utf8'));
const mcpConfig = JSON.parse(fs.readFileSync(path.join(pluginDir, 'mcp_config.json'), 'utf8'));
assert.equal(pluginJson.name, 'dsh-bridge');
say(`  plugin.json   : ${pluginJson.name} v${pluginJson.version} — ${pluginJson.displayName}`);

const server = mcpConfig.mcpServers['dsh-bridge'];
assert.ok(server !== undefined, 'mcp_config.json has no dsh-bridge server entry');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bridge-plugin-data-'));
const substitute = (value) =>
  String(value).split('${PLUGIN_ROOT}').join(pluginDir).split('${PLUGIN_DATA}').join(dataDir);

const command = substitute(server.command);
const commandArgs = (server.args ?? []).map(substitute);
const env = {
  ...process.env,
  ...Object.fromEntries(Object.entries(server.env ?? {}).map(([key, value]) => [key, substitute(value)])),
};

say(`  command       : ${command}`);
say(`  args          : ${commandArgs.join(' ')}`);
say(`  env (bridge)  : ${JSON.stringify(Object.fromEntries(Object.entries(server.env ?? {})))}`);
say(`  temp data dir : ${dataDir}`);

assert.ok(fs.existsSync(command), `configured interpreter does not exist: ${command}`);
assert.ok(fs.existsSync(commandArgs[0].replace(/^"|"$/g, '')), `server entry does not exist: ${commandArgs[0]}`);

/* ---------------------------------------------------------- 2. MCP client */

const child = spawn(command, commandArgs, { cwd: pluginDir, env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
let stdoutRaw = '';
let stderrRaw = '';
let exitInfo = null;
let nextId = 1;
const pending = new Map();
let lineBuffer = '';

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  stdoutRaw += chunk;
  lineBuffer += chunk;
  for (;;) {
    const index = lineBuffer.indexOf('\n');
    if (index === -1) break;
    const line = lineBuffer.slice(0, index).replace(/\r$/, '');
    lineBuffer = lineBuffer.slice(index + 1);
    if (line.trim().length === 0) continue;
    const message = JSON.parse(line); // throws if the server polluted stdout
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.error) entry.reject(Object.assign(new Error(message.error.message), { rpc: message.error }));
      else entry.resolve(message.result);
    }
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => {
  stderrRaw += chunk;
  if (stderrRaw.length > 100_000) stderrRaw = stderrRaw.slice(-50_000);
});
child.on('exit', (code, signal) => {
  exitInfo = { code, signal };
  for (const [, entry] of pending) entry.reject(new Error(`server exited early: ${code}/${signal}`));
  pending.clear();
});

function request(method, params = {}, timeoutMs = 660_000) {
  const id = nextId++;
  const promise = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
    pending.set(id, {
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
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  return promise;
}

const callTool = async (name, toolArgs = {}) => {
  const result = await request('tools/call', { name, arguments: toolArgs });
  return { payload: JSON.parse(result.content[0].text), isError: result.isError === true };
};

const failures = [];
const check = async (name, fn) => {
  try {
    const note = (await fn()) ?? '';
    say(`  ✓ ${name}${note ? ` — ${note}` : ''}`);
  } catch (error) {
    failures.push({ name, error });
    say(`  ✗ ${name}\n      ${error.message}`);
  }
};

/* ------------------------------------------------------------- 3. checks */

await check('initialize handshake', async () => {
  const result = await request('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'installed-plugin-check', version: '0' },
  });
  assert.equal(result.serverInfo.name, 'dsh-bridge');
  return `${result.serverInfo.name} ${result.serverInfo.version}`;
});
child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);

await check('tools/list serves the packaged catalog', async () => {
  const result = await request('tools/list', {});
  assert.ok(result.tools.length >= 6);
  return `${result.tools.length} tools`;
});

await check('dsh_bridge_doctor from the installed copy', async () => {
  const { payload, isError } = await callTool('dsh_bridge_doctor');
  assert.equal(isError, false);
  assert.equal(payload.ok, true);
  assert.equal(payload.dsh.launcher_kind, 'electron-direct');
  assert.equal(payload.dsh.model, 'deepseek-v4.1-flash');
  assert.equal(payload.charter.exists, true, 'charter.md must ship inside the plugin');
  assert.equal(payload.patch.written, true);
  assert.equal(payload.bridge.root, pluginDir, 'PLUGIN_ROOT must point at the plugin folder');
  return `${payload.dsh.model_label} · data=${payload.bridge.data_dir}`;
});

if (!NO_CREATE) {
  await check('a real delegation works from the installed copy', async () => {
    const { payload, isError } = await callTool('dsh_create_session', {
      task_name: 'installed-plugin-smoke',
      prompt: '不要调用任何工具。用一句话说明你是哪个模型，然后以 INSTALLED_OK 结尾。',
      extra_rules: '这是安装验证，简短回答即可。',
    });
    assert.equal(isError, false, JSON.stringify(payload));
    assert.equal(payload.ok, true);
    assert.match(payload.session_id, /^session-/);
    assert.ok(payload.reply.length > 0);
    return `${payload.session_id} · ${payload.duration} · ${payload.reply_chars} chars`;
  });

  await check('the packaged install writes its own session store', async () => {
    const file = path.join(dataDir, 'sessions.json');
    assert.ok(fs.existsSync(file), `PLUGIN_DATA must receive sessions.json (${file})`);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(Object.keys(parsed.sessions).length >= 1);
    return `${Object.keys(parsed.sessions).length} record(s) in PLUGIN_DATA`;
  });
}

await check('stdout carried only JSON-RPC frames', async () => {
  for (const line of stdoutRaw.split('\n').filter((entry) => entry.trim().length > 0)) JSON.parse(line);
  assert.ok(!stdoutRaw.includes('[INFO]') && !stdoutRaw.includes('[WARN]'));
  return `${stdoutRaw.split('\n').filter((entry) => entry.trim().length > 0).length} frames`;
});

await check('clean exit on stdin close', async () => {
  child.stdin.end();
  const deadline = Date.now() + 30_000;
  while (exitInfo === null && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(exitInfo !== null, 'server did not exit');
  assert.equal(exitInfo.code, 0);
  return `exit=${exitInfo.code}`;
});

/* -------------------------------------------------------------- 4. report */

say('');
if (failures.length > 0) {
  say(`INSTALLED-PLUGIN CHECK FAILED (${failures.length})`);
  for (const failure of failures) say(`  ${failure.name}: ${failure.error.stack ?? failure.error}`);
  say('');
  say('--- server stderr (tail) ---');
  say(stderrRaw.slice(-4000));
  process.exitCode = 1;
} else {
  say('INSTALLED-PLUGIN CHECK PASSED');
}

try {
  fs.rmSync(dataDir, { recursive: true, force: true });
} catch {
  /* leave it; it is a temp dir */
}
