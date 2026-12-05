/** Small dependency-free helpers shared by the bridge modules. */
import crypto from 'node:crypto';

/** Count user-perceived characters (code points), not UTF-16 units. */
export function countChars(text) {
  if (typeof text !== 'string' || text.length === 0) return 0;
  let count = 0;
  for (const _ of text) count += 1;
  return count;
}

/**
 * Build a filesystem-safe directory name for a delegated task.
 * Keeps CJK characters (they are legal on NTFS) and drops reserved characters.
 */
export function sanitizeTaskName(raw, fallbackPrefix = 'task') {
  const source = typeof raw === 'string' ? raw.trim() : '';
  let name = source
    .normalize('NFKC')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '-')
    .replace(/\s+/g, '_')
    .replace(/-{2,}/g, '-')
    .replace(/_+/g, '_')
    .replace(/^[.\s_-]+/, '')
    .replace(/[.\s_-]+$/, '');

  if (name.length > 64) name = name.slice(0, 64).replace(/[.\s_-]+$/, '');
  if (name.length === 0) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    name = `${fallbackPrefix}-${stamp}`;
  }
  // `CON`, `PRN`, `AUX`, `NUL`, `COM1`… are unusable as Windows directory names.
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i.test(name)) name = `_${name}`;
  return name;
}

/** Take a bounded excerpt, marking how much was dropped. */
export function excerpt(text, limit = 600) {
  if (typeof text !== 'string') return '';
  const chars = countChars(text);
  if (chars <= limit) return text;
  const sliced = [...text].slice(0, limit).join('');
  return `${sliced}…(+${chars - limit} chars)`;
}

/** ISO timestamp for records. */
export function nowIso() {
  return new Date().toISOString();
}

/** Promise-based sleep. */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Short random token used for lock owners and correlation ids. */
export function randomToken(bytes = 6) {
  return crypto.randomBytes(bytes).toString('hex');
}

/**
 * Counting semaphore: caps how many DSH processes run at once while letting
 * every caller wait its turn instead of failing.
 */
export function createSemaphore(max) {
  const limit = Math.max(1, Number.parseInt(String(max), 10) || 1);
  let active = 0;
  /** @type {Array<() => void>} */
  const waiters = [];

  const release = () => {
    active -= 1;
    const next = waiters.shift();
    if (next !== undefined) next();
  };

  const acquire = () =>
    new Promise((resolve) => {
      const grant = () => {
        active += 1;
        resolve(release);
      };
      if (active < limit) grant();
      else waiters.push(grant);
    });

  return {
    limit,
    /** Run `fn` while holding one slot. */
    async run(fn) {
      const releaseSlot = await acquire();
      try {
        return await fn();
      } finally {
        releaseSlot();
      }
    },
    get active() {
      return active;
    },
    get pending() {
      return waiters.length;
    },
  };
}

/** Human-readable duration, used in tool payloads and logs. */
export function formatDuration(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '0ms';
  if (value < 1000) return `${Math.round(value)}ms`;
  if (value < 60_000) return `${(value / 1000).toFixed(1)}s`;
  const minutes = Math.floor(value / 60_000);
  const seconds = Math.round((value % 60_000) / 1000);
  return `${minutes}m${seconds.toString().padStart(2, '0')}s`;
}

/** True when `value` looks like an absolute Windows or POSIX path. */
export function isAbsolutePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (/^[a-zA-Z]:[\\/]/.test(value)) return true;
  if (/^\\\\[^\\]/.test(value)) return true; // UNC
  return value.startsWith('/');
}
