/**
 * Logging for the dsh-bridge MCP server.
 *
 * HARD RULE: nothing here may write to stdout. stdout belongs to MCP JSON-RPC
 * framing only (`Content-Length` / newline delimited JSON), so every diagnostic
 * byte goes to `data/logs/bridge.log` and, for warnings and errors, to stderr.
 */
import fs from 'node:fs';
import path from 'node:path';

const LEVELS = /** @type {const} */ ({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100,
});

const state = {
  file: null,
  level: LEVELS.info,
  maxBytes: 8 * 1024 * 1024,
  sizeBytes: 0,
  broken: false,
  consoleInstalled: false,
};

const META_STRING_LIMIT = 4000;

/** Render one metadata value without throwing on cycles or huge payloads. */
function safeMeta(meta) {
  if (meta === undefined || meta === null) return '';
  const seen = new WeakSet();
  const trimmed = JSON.stringify(meta, (_key, value) => {
    if (typeof value === 'string' && value.length > META_STRING_LIMIT) {
      return `${value.slice(0, META_STRING_LIMIT)}…(+${value.length - META_STRING_LIMIT})`;
    }
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) return '[circular]';
      seen.add(value);
    }
    if (value instanceof Error) {
      return { name: value.name, message: value.message, stack: value.stack };
    }
    return value;
  });
  return trimmed === undefined ? '' : ` ${trimmed}`;
}

function rotateIfNeeded() {
  if (state.file === null || state.broken) return;
  if (state.sizeBytes < state.maxBytes) return;
  try {
    const backup = `${state.file}.1`;
    if (fs.existsSync(backup)) fs.rmSync(backup, { force: true });
    fs.renameSync(state.file, backup);
    state.sizeBytes = 0;
  } catch {
    state.broken = true;
  }
}

function writeLine(level, message, meta) {
  if (state.level > LEVELS[level]) return;
  const line = `${new Date().toISOString()} [${level.toUpperCase()}] pid=${process.pid} ${message}${safeMeta(meta)}\n`;
  if (state.file !== null && !state.broken) {
    try {
      fs.appendFileSync(state.file, line, 'utf8');
      state.sizeBytes += Buffer.byteLength(line);
      rotateIfNeeded();
    } catch {
      state.broken = true;
    }
  }
  if (level === 'warn' || level === 'error') {
    try {
      process.stderr.write(line);
    } catch {
      /* stderr closed: nothing else to do */
    }
  }
}

export const logger = {
  debug: (message, meta) => writeLine('debug', message, meta),
  info: (message, meta) => writeLine('info', message, meta),
  warn: (message, meta) => writeLine('warn', message, meta),
  error: (message, meta) => writeLine('error', message, meta),
};

/**
 * Point the logger at a file and set verbosity.
 * @param {{file: string|null, level?: string, maxBytes?: number}} options
 */
export function initLogging({ file, level = 'info', maxBytes }) {
  state.file = file ?? null;
  state.level = LEVELS[level] ?? LEVELS.info;
  if (typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes > 4096) {
    state.maxBytes = maxBytes;
  }
  state.broken = false;
  state.sizeBytes = 0;
  if (state.file !== null) {
    try {
      fs.mkdirSync(path.dirname(state.file), { recursive: true });
      state.sizeBytes = fs.existsSync(state.file) ? fs.statSync(state.file).size : 0;
    } catch {
      state.broken = true;
    }
  }
}

/**
 * Route console output away from stdout. Must run before any module can print.
 * `console.error`/`console.warn` keep reaching stderr (a legal MCP log channel)
 * and are mirrored into the log file.
 */
export function installConsoleRedirection() {
  if (state.consoleInstalled) return;
  state.consoleInstalled = true;
  const forward = (level) => (...args) => {
    const text = args
      .map((arg) => {
        if (typeof arg === 'string') return arg;
        try {
          return JSON.stringify(arg);
        } catch {
          return String(arg);
        }
      })
      .join(' ');
    writeLine(level, text);
  };
  console.log = forward('info');
  console.info = forward('info');
  console.debug = forward('debug');
  console.warn = forward('warn');
  console.error = forward('error');
  console.trace = forward('debug');
}

/** Absolute path of the active log file, or null when logging to stderr only. */
export function logFilePath() {
  return state.file;
}
