#!/usr/bin/env node
/**
 * Human-readable self-check for the dsh-bridge install.
 *
 * Run with the bundled runtime:
 *   "…\primary-runtime\dependencies\node\bin\node.exe" scripts/doctor.mjs
 *
 * Prints the same diagnostics as the `dsh_bridge_doctor` MCP tool.
 */
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig, ensureDirs, resolveDshLauncher, pathPresence, PROJECT_ROOT } from '../src/paths.mjs';
import { initLogging } from '../src/log.mjs';
import { ensurePatchFile } from '../src/patch.mjs';
import { SessionStore } from '../src/store.mjs';
import { ToolRuntime } from '../src/tools.mjs';
import { createSemaphore } from '../src/util.mjs';

const config = loadConfig();
ensureDirs(config);
initLogging({ file: config.bridgeLogFile, level: config.logLevel, maxBytes: config.logMaxBytes });

const store = new SessionStore({ config }).init();
const runtime = new ToolRuntime({ config, store, semaphore: createSemaphore(config.maxConcurrency) });
const report = await runtime.doctor();
const launcher = resolveDshLauncher(config);

const line = (label, value) => process.stdout.write(`${label.padEnd(26)} ${value}\n`);
const verdict = (ok) => (ok ? 'OK  ' : 'FAIL');

process.stdout.write('\n=== dsh-bridge doctor ===\n\n');
line('project root', PROJECT_ROOT);
line('node', `${process.version} (${process.execPath})`);
line('data dir', config.dataDir);
line('bridge log', config.bridgeLogFile);
line('workspace root', config.workspaceRoot);
line('charter', `${config.charterFile} (${report.charter.exists ? `${report.charter.chars} chars` : 'MISSING'})`);
line('headless patch', `${config.patchFile} ${report.patch.written ? '(written)' : '(FAILED)'}`);
line('launcher', `${launcher.kind} → ${launcher.command ?? 'n/a'}`);
line('DSH executable', `${verdict(report.dsh.exe.exists)} ${config.dshExe}`);
line('DSH cli.js', `${verdict(report.dsh.cli_js.exists)} ${config.dshCliJs}`);
line('dsh.cmd fallback', `${verdict(report.dsh.cmd_shim.exists)} ${config.dshCmd}`);
line('bundled node', `${verdict(report.dsh.node_exe.exists)} ${config.nodeExe}`);
line('DSH home', `${verdict(report.dsh.dsh_home.exists)} ${config.dshHome}`);
line('credentials file', `${verdict(report.dsh.credentials_file.exists)} ${path.join(config.dshHome, '.credentials.yaml')}`);
line('profile / provider', `${config.profile} / ${config.provider}`);
line('model', `${config.model} (${config.modelLabel})`);
line('permission / approval', `${config.permissionMode} / ${config.approvalPolicy}`);
line('timeout / idle', `${config.timeoutMs}ms / ${config.idleTimeoutMs}ms`);
line('max concurrency', String(config.maxConcurrency));
line('rotation policy', `${config.rotationRecommendedTurns} turns or ${config.rotationRecommendedChars} chars`);
line(
  'sessions',
  `${report.sessions.total} total (${report.sessions.active} active / ${report.sessions.archived} archived)`,
);

if (report.dsh.credentials_file.exists === false) {
  process.stdout.write(
    '\nWARNING: no .credentials.yaml for DSH_HOME. The account provider then has no grant; ' +
      'run the DSH desktop app once and sign in, or export DEEPSEEK_API_KEY.\n',
  );
}
if (launcher.kind === 'missing') {
  process.stdout.write('\nERROR: DSH cannot be launched from this install. Fix dshExe/dshCliJs/dshCmd in config/bridge.config.json.\n');
  process.exitCode = 1;
} else if (!report.charter.exists) {
  process.stdout.write('\nERROR: charter.md is missing; delegated sessions would start without standing rules.\n');
  process.exitCode = 1;
} else {
  process.stdout.write('\nRESULT: dsh-bridge looks runnable.\n');
}

// Fail loudly if the shipped example config drifted from the actual disk layout.
if (!fs.existsSync(path.join(config.root, 'config', 'bridge.config.json'))) {
  process.stdout.write(`\nWARNING: config/bridge.config.json not found under ${config.root}; running on built-in defaults.\n`);
}
if (!pathPresence(config.nodeExe).present && process.execPath !== config.nodeExe) {
  process.stdout.write('\nNOTE: the bundled node.exe path differs from the running interpreter; update config if you install elsewhere.\n');
}
