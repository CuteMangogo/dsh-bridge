/**
 * Configuration and path resolution for dsh-bridge.
 *
 * Precedence: built-in defaults < config/bridge.config.json < environment.
 * The environment wins so that a plugin install can be re-pointed without
 * editing the shipped JSON.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SRC_DIR = import.meta.dirname;
/** Project (or installed plugin) root: the folder that holds `src/`, `config/`, `charter.md`. */
export const PROJECT_ROOT = path.resolve(SRC_DIR, '..');

const HOME_DIR = os.homedir();
const LOCAL_APP_DATA = process.env.LOCALAPPDATA || path.join(HOME_DIR, 'AppData', 'Local');
const DSH_PROGRAMS_DIR = path.join(LOCAL_APP_DATA, 'Programs', 'DeepSeek Harness');
const DEFAULT_DSH_HOME = path.join(HOME_DIR, '.dsh');

const DEFAULTS = {
  dshExe: path.join(DSH_PROGRAMS_DIR, 'DeepSeek Harness.exe'),
  dshCliJs: path.join(
    DSH_PROGRAMS_DIR,
    'resources',
    'app.asar',
    'dsh',
    'node_modules',
    '@deepseek-ai',
    'dsh-desktop-host',
    'lib',
    'cli.js',
  ),
  dshCmd: path.join(DSH_PROGRAMS_DIR, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'),
  nodeExe: path.join(
    DSH_PROGRAMS_DIR,
    'resources',
    'runtime',
    'primary-runtime',
    'dependencies',
    'node',
    'bin',
    'node.exe',
  ),
  pythonExe: path.join(
    DSH_PROGRAMS_DIR,
    'resources',
    'runtime',
    'primary-runtime',
    'dependencies',
    'python',
    'python.exe',
  ),
  dshHome: DEFAULT_DSH_HOME,
  workspaceRoot: path.join(DEFAULT_DSH_HOME, 'antigravity-workspace'),
  profile: 'headless',
  provider: 'ocgo',
  model: 'deepseek-v4.1-flash',
  modelLabel: 'DeepSeek V4.1 Flash (OpenCode Go)',
  reasoningEffort: 'high',
  ocgoBaseUrl: 'http://127.0.0.1:8787/v1',
  ocgoApiKeyEnv: 'OPENCODE_GO_KEY',
  permissionMode: 'danger-full-access',
  approvalPolicy: 'never',
  timeoutMs: 600_000,
  idleTimeoutMs: 300_000,
  maxConcurrency: 4,
  rotationRecommendedTurns: 15,
  rotationRecommendedChars: 150_000,
  replyCharLimit: 20_000,
  lockStaleMs: 900_000,
  lockWaitMs: 960_000,
  logMaxBytes: 8_388_608,
  logLevel: 'info',
  dataDir: null,
  charterFile: null,
};

const ENV_MAP = {
  DSH_BRIDGE_DSH_EXE: 'dshExe',
  DSH_BRIDGE_DSH_CLI_JS: 'dshCliJs',
  DSH_BRIDGE_DSH_CMD: 'dshCmd',
  DSH_BRIDGE_NODE_EXE: 'nodeExe',
  DSH_BRIDGE_PYTHON_EXE: 'pythonExe',
  DSH_BRIDGE_DSH_HOME: 'dshHome',
  DSH_BRIDGE_WORKSPACE_ROOT: 'workspaceRoot',
  DSH_BRIDGE_PROFILE: 'profile',
  DSH_BRIDGE_PROVIDER: 'provider',
  DSH_BRIDGE_MODEL: 'model',
  DSH_BRIDGE_MODEL_LABEL: 'modelLabel',
  DSH_BRIDGE_REASONING_EFFORT: 'reasoningEffort',
  DSH_BRIDGE_OCGO_BASE_URL: 'ocgoBaseUrl',
  DSH_BRIDGE_OCGO_API_KEY_ENV: 'ocgoApiKeyEnv',
  DSH_BRIDGE_PERMISSION_MODE: 'permissionMode',
  DSH_BRIDGE_APPROVAL_POLICY: 'approvalPolicy',
  DSH_BRIDGE_TIMEOUT_MS: 'timeoutMs',
  DSH_BRIDGE_IDLE_TIMEOUT_MS: 'idleTimeoutMs',
  DSH_BRIDGE_MAX_CONCURRENCY: 'maxConcurrency',
  DSH_BRIDGE_ROTATION_TURNS: 'rotationRecommendedTurns',
  DSH_BRIDGE_ROTATION_CHARS: 'rotationRecommendedChars',
  DSH_BRIDGE_REPLY_CHAR_LIMIT: 'replyCharLimit',
  DSH_BRIDGE_LOCK_STALE_MS: 'lockStaleMs',
  DSH_BRIDGE_LOCK_WAIT_MS: 'lockWaitMs',
  DSH_BRIDGE_LOG_MAX_BYTES: 'logMaxBytes',
  DSH_BRIDGE_LOG_LEVEL: 'logLevel',
  DSH_BRIDGE_DATA: 'dataDir',
  DSH_BRIDGE_CHARTER: 'charterFile',
};

const NUMERIC_KEYS = new Set([
  'timeoutMs',
  'idleTimeoutMs',
  'maxConcurrency',
  'rotationRecommendedTurns',
  'rotationRecommendedChars',
  'replyCharLimit',
  'lockStaleMs',
  'lockWaitMs',
  'logMaxBytes',
]);

function readJsonFile(file) {
  try {
    if (!fs.existsSync(file)) return null;
    const text = fs.readFileSync(file, 'utf8');
    if (text.trim().length === 0) return null;
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function envOverrides(env) {
  const out = {};
  for (const [name, key] of Object.entries(ENV_MAP)) {
    const raw = env[name];
    if (raw === undefined || raw === null) continue;
    const value = String(raw).trim();
    if (value.length === 0) continue;
    if (NUMERIC_KEYS.has(key)) {
      const parsed = Number.parseInt(value, 10);
      if (Number.isFinite(parsed)) out[key] = parsed;
      continue;
    }
    out[key] = value;
  }
  return out;
}

/** Clamp one numeric setting into a range that cannot hang or spin the bridge. */
function clampInt(value, min, max, fallback) {
  const parsed = Number.parseInt(String(value), 10);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(max, Math.max(min, parsed));
}

/** True when a host placeholder such as `${PLUGIN_DATA}` was never expanded. */
export function hasPlaceholder(value) {
  return typeof value === 'string' && value.includes('${');
}

/** Root that holds shipped assets; a plugin install overrides it via env. */
function resolveRoot(env) {
  const override = env.DSH_BRIDGE_PLUGIN_ROOT;
  if (typeof override === 'string' && override.trim().length > 0 && !hasPlaceholder(override)) {
    return path.resolve(override.trim());
  }
  return PROJECT_ROOT;
}

let cached = null;

/**
 * Load the effective configuration, expanding every derived path.
 * @param {{fresh?: boolean, env?: NodeJS.ProcessEnv, overrides?: object}} [options]
 */
export function loadConfig(options = {}) {
  const env = options.env ?? process.env;
  if (cached !== null && options.fresh !== true && options.overrides === undefined) return cached;

  const root = resolveRoot(env);
  const configFile = path.join(root, 'config', 'bridge.config.json');
  const fileConfig = readJsonFile(configFile) ?? {};

  const merged = { ...DEFAULTS, ...fileConfig, ...envOverrides(env), ...(options.overrides ?? {}) };

  const dataDirRaw =
    typeof merged.dataDir === 'string' && merged.dataDir.trim().length > 0 && !hasPlaceholder(merged.dataDir)
      ? merged.dataDir.trim()
      : path.join(root, 'data');
  const dataDir = path.resolve(dataDirRaw);

  const workspaceRoot = path.resolve(merged.workspaceRoot);
  const charterRaw =
    typeof merged.charterFile === 'string' && merged.charterFile.trim().length > 0
      ? path.resolve(merged.charterFile.trim())
      : path.join(root, 'charter.md');

  /** @type {any} */
  const config = {
    root,
    configFile,
    dataDir,
    logsDir: path.join(dataDir, 'logs'),
    bridgeLogFile: path.join(dataDir, 'logs', 'bridge.log'),
    sessionLogsDir: path.join(dataDir, 'logs', 'sessions'),
    sessionsFile: path.join(dataDir, 'sessions.json'),
    locksDir: path.join(dataDir, 'locks'),
    generatedDir: path.join(dataDir, 'generated'),
    patchFile: path.join(dataDir, 'generated', 'headless.patch.yml'),
    charterFile: charterRaw,
    dshExe: merged.dshExe,
    dshCliJs: merged.dshCliJs,
    dshCmd: merged.dshCmd,
    nodeExe: merged.nodeExe,
    pythonExe: merged.pythonExe,
    dshHome: merged.dshHome,
    workspaceRoot,
    profile: merged.profile,
    provider: merged.provider,
    model: merged.model,
    modelLabel: merged.modelLabel,
    reasoningEffort: merged.reasoningEffort,
    ocgoBaseUrl: merged.ocgoBaseUrl,
    ocgoApiKeyEnv: merged.ocgoApiKeyEnv,
    permissionMode: merged.permissionMode,
    approvalPolicy: merged.approvalPolicy,
    timeoutMs: clampInt(merged.timeoutMs, 30_000, 3_600_000, DEFAULTS.timeoutMs),
    idleTimeoutMs: clampInt(merged.idleTimeoutMs, 30_000, 1_800_000, DEFAULTS.idleTimeoutMs),
    maxConcurrency: clampInt(merged.maxConcurrency, 1, 32, DEFAULTS.maxConcurrency),
    rotationRecommendedTurns: clampInt(
      merged.rotationRecommendedTurns,
      1,
      1000,
      DEFAULTS.rotationRecommendedTurns,
    ),
    rotationRecommendedChars: clampInt(
      merged.rotationRecommendedChars,
      1000,
      10_000_000,
      DEFAULTS.rotationRecommendedChars,
    ),
    replyCharLimit: clampInt(merged.replyCharLimit, 500, 1_000_000, DEFAULTS.replyCharLimit),
    lockStaleMs: clampInt(merged.lockStaleMs, 60_000, 7_200_000, DEFAULTS.lockStaleMs),
    lockWaitMs: clampInt(merged.lockWaitMs, 30_000, 7_200_000, DEFAULTS.lockWaitMs),
    logMaxBytes: clampInt(merged.logMaxBytes, 65_536, 512 * 1024 * 1024, DEFAULTS.logMaxBytes),
    logLevel: merged.logLevel,
  };

  if (options.overrides === undefined) cached = config;
  return config;
}

/** Reset the memoized configuration (tests build a fresh config per case). */
export function resetConfigCache() {
  cached = null;
}

/** Create the directories the bridge writes into. Safe to call repeatedly. */
export function ensureDirs(config) {
  for (const dir of [
    config.dataDir,
    config.logsDir,
    config.sessionLogsDir,
    config.locksDir,
    config.generatedDir,
    config.workspaceRoot,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}

/**
 * Does this path resolve to something we can rely on?
 *
 * Paths INSIDE an `app.asar` archive are invisible to a plain Node process
 * (`fs.stat` reports ENOENT even though Electron reads them fine), so for those
 * we check that the enclosing `.asar` file exists instead.
 * @returns {{present: boolean, via: 'direct'|'asar'|'missing'}}
 */
export function pathPresence(file) {
  if (typeof file !== 'string' || file.trim().length === 0) {
    return { present: false, via: 'missing' };
  }
  try {
    if (fs.statSync(file).isFile()) return { present: true, via: 'direct' };
    return { present: false, via: 'missing' };
  } catch {
    const asarIndex = file.toLowerCase().indexOf('.asar');
    if (asarIndex === -1) return { present: false, via: 'missing' };
    const archive = file.slice(0, asarIndex + '.asar'.length);
    try {
      if (fs.statSync(archive).isFile()) return { present: true, via: 'asar' };
    } catch {
      /* archive missing too */
    }
    return { present: false, via: 'missing' };
  }
}

/**
 * Describe how the DSH CLI should be launched.
 *
 * Preferred form spawns the Electron binary directly with ELECTRON_RUN_AS_NODE=1
 * (exactly what `dsh.cmd` does internally) so the bridge owns a single process,
 * sees a clean exit code, and can kill the whole tree without a cmd.exe wrapper.
 * The `.cmd` wrapper stays as a documented fallback.
 */
export function resolveDshLauncher(config) {
  const exe = pathPresence(config.dshExe);
  const cliJs = pathPresence(config.dshCliJs);
  if (exe.present && cliJs.present) {
    return {
      kind: 'electron-direct',
      command: config.dshExe,
      prefixArgs: ['--expose-internals', config.dshCliJs],
      shell: false,
      extraEnv: { ELECTRON_RUN_AS_NODE: '1' },
    };
  }
  const shim = pathPresence(config.dshCmd);
  if (shim.present) {
    return {
      kind: 'cmd-shim',
      command: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
      prefixArgs: ['/d', '/s', '/c', config.dshCmd],
      shell: false,
      extraEnv: {},
    };
  }
  return {
    kind: 'missing',
    command: null,
    prefixArgs: [],
    shell: false,
    extraEnv: {},
  };
}
