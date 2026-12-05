/**
 * Durable session bookkeeping for dsh-bridge.
 *
 * - `data/sessions.json`   → one record per bridged DSH session (atomic writes)
 * - `data/logs/sessions/<id>.jsonl` → one line per turn (prompt + reply + evidence)
 * - `data/locks/<id>.lock/` → cross-process lock directory per session
 *
 * Concurrency model: callers are serialized per session (in-process chain) and,
 * for a second bridge instance, by the lock directory. Unrelated sessions never
 * wait on each other.
 */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { logger } from './log.mjs';
import { countChars, excerpt, nowIso, sleep } from './util.mjs';

const STORE_VERSION = 1;

/** Filesystem-safe form of a DSH session id. */
export function fileSafeId(sessionId) {
  return String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_');
}

function emptyStore() {
  return { version: STORE_VERSION, updatedAt: nowIso(), sessions: {} };
}

/** Windows can transiently lock a file during rename; retry briefly. */
async function renameWithRetry(from, to, attempts = 6) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fsp.rename(from, to);
      return;
    } catch (error) {
      lastError = error;
      await sleep(40 * (attempt + 1));
    }
  }
  throw lastError;
}

export class SessionStore {
  /** @param {{config: any}} options */
  constructor({ config }) {
    this.config = config;
    this.file = config.sessionsFile;
    this.sessionLogsDir = config.sessionLogsDir;
    this.locksDir = config.locksDir;
    /** @type {{version: number, updatedAt: string, sessions: Record<string, any>}} */
    this.data = emptyStore();
    this.loaded = false;
    this.writeChain = Promise.resolve();
    /** @type {Map<string, Promise<any>>} */
    this.sessionChains = new Map();
    this.recoveredFromCorruption = false;
  }

  /** Read sessions.json (creating an empty store when missing or corrupt). */
  init() {
    if (this.loaded) return this;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.mkdirSync(this.sessionLogsDir, { recursive: true });
    fs.mkdirSync(this.locksDir, { recursive: true });
    let parsed = null;
    try {
      if (fs.existsSync(this.file)) {
        const text = fs.readFileSync(this.file, 'utf8');
        if (text.trim().length > 0) parsed = JSON.parse(text);
      }
    } catch (error) {
      logger.error('sessions.json is unreadable; starting from an empty store', {
        file: this.file,
        message: error instanceof Error ? error.message : String(error),
      });
      try {
        const backup = `${this.file}.corrupt-${Date.now()}`;
        fs.copyFileSync(this.file, backup);
        logger.warn('corrupt sessions.json preserved', { backup });
      } catch {
        /* best effort */
      }
      this.recoveredFromCorruption = true;
      parsed = null;
    }
    if (parsed === null || typeof parsed !== 'object' || typeof parsed.sessions !== 'object') {
      this.data = emptyStore();
    } else {
      this.data = {
        version: Number(parsed.version) || STORE_VERSION,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : nowIso(),
        sessions:
          parsed.sessions !== null && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      };
    }
    this.loaded = true;
    return this;
  }

  /** Persist the store atomically (temp file + rename), serialized. */
  async save() {
    const snapshot = {
      version: STORE_VERSION,
      updatedAt: nowIso(),
      sessions: this.data.sessions,
    };
    this.data.updatedAt = snapshot.updatedAt;
    const run = async () => {
      const tmp = `${this.file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      await fsp.writeFile(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, 'utf8');
      await renameWithRetry(tmp, this.file);
    };
    this.writeChain = this.writeChain.then(run, run);
    return this.writeChain;
  }

  /** All records as a detached array. */
  all() {
    this.init();
    return Object.values(this.data.sessions);
  }

  /** One record or undefined. */
  get(sessionId) {
    this.init();
    if (typeof sessionId !== 'string') return undefined;
    return this.data.sessions[sessionId];
  }

  /** One record; throws a typed error when missing. */
  require(sessionId) {
    const record = this.get(sessionId);
    if (record === undefined) {
      throw Object.assign(new Error(`unknown session_id: ${sessionId}`), {
        code: 'SESSION_NOT_FOUND',
        sessionId,
      });
    }
    return record;
  }

  /**
   * Filtered listing, newest activity first.
   * @param {{agConversationId?: string|null, status?: 'active'|'archived'|'all'}} filter
   */
  list({ agConversationId = null, status = 'all' } = {}) {
    this.init();
    return this.all()
      .filter((record) => {
        if (status === 'active' || status === 'archived') {
          if (record.status !== status) return false;
        }
        if (agConversationId !== null && agConversationId !== undefined) {
          return record.ag_conversation_id === agConversationId;
        }
        return true;
      })
      .sort((a, b) => String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
  }

  /** Insert or replace one record and persist. */
  async put(record) {
    this.init();
    this.data.sessions[record.session_id] = record;
    await this.save();
    return record;
  }

  /** Shallow-merge a patch into one record and persist. */
  async update(sessionId, patch) {
    const record = this.require(sessionId);
    Object.assign(record, patch, { updated_at: nowIso() });
    await this.save();
    return record;
  }

  /** Append one turn line to the per-session JSONL log. */
  async appendTurnLog(sessionId, entry) {
    fs.mkdirSync(this.sessionLogsDir, { recursive: true });
    const file = this.turnLogPath(sessionId);
    await fsp.appendFile(file, `${JSON.stringify(entry)}\n`, 'utf8');
    return file;
  }

  /** Absolute path of a session's turn log. */
  turnLogPath(sessionId) {
    return path.join(this.sessionLogsDir, `${fileSafeId(sessionId)}.jsonl`);
  }

  /** Read the last N turns of a session's log (oldest first). */
  readTurnLog(sessionId, lastN = 5) {
    const file = this.turnLogPath(sessionId);
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return [];
    }
    const turns = [];
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        turns.push(JSON.parse(trimmed));
      } catch {
        logger.warn('skipping unparsable turn log line', { file });
      }
    }
    if (!Number.isFinite(lastN) || lastN <= 0) return turns;
    return turns.slice(-Math.floor(lastN));
  }

  /** Character total kept on the record (prompt + reply), recomputed from the log when possible. */
  recomputeChars(sessionId) {
    const record = this.require(sessionId);
    const turns = this.readTurnLog(sessionId, Number.POSITIVE_INFINITY);
    if (turns.length === 0) {
      return { estimated_chars: countChars(record.first_prompt ?? '') + countChars(record.last_reply ?? '') };
    }
    let promptChars = 0;
    let replyChars = 0;
    for (const turn of turns) {
      promptChars += countChars(typeof turn.prompt === 'string' ? turn.prompt : '');
      replyChars += countChars(typeof turn.reply === 'string' ? turn.reply : '');
    }
    return { estimated_chars: promptChars + replyChars, prompt_chars: promptChars, reply_chars: replyChars };
  }

  /**
   * Serialize work for one session: in-process chain first, then the lock
   * directory (protects against a second bridge process on the same data dir).
   */
  async withSessionLock(sessionId, fn) {
    const key = String(sessionId);
    const previous = this.sessionChains.get(key) ?? Promise.resolve();
    let releaseChain;
    const current = new Promise((resolve) => {
      releaseChain = resolve;
    });
    this.sessionChains.set(
      key,
      previous.then(() => current, () => current),
    );

    await previous.catch(() => {});
    let lockDir = null;
    try {
      lockDir = await this.acquireFileLock(key);
      return await fn();
    } finally {
      if (lockDir !== null) await this.releaseFileLock(lockDir);
      releaseChain();
      const chain = this.sessionChains.get(key);
      if (chain !== undefined) {
        // Drop the map entry once this session's queue drains.
        chain.then(() => {
          if (this.sessionChains.get(key) === chain) this.sessionChains.delete(key);
        });
      }
    }
  }

  /** Create the lock directory, stealing it when it is provably stale. */
  async acquireFileLock(sessionId) {
    fs.mkdirSync(this.locksDir, { recursive: true });
    const lockDir = path.join(this.locksDir, `${fileSafeId(sessionId)}.lock`);
    const deadline = Date.now() + this.config.lockWaitMs;
    for (;;) {
      try {
        await fsp.mkdir(lockDir);
        await fsp.writeFile(
          path.join(lockDir, 'owner.json'),
          JSON.stringify({ pid: process.pid, at: Date.now(), sessionId }),
          'utf8',
        );
        return lockDir;
      } catch (error) {
        if (error?.code !== 'EEXIST') throw error;
        let stale = false;
        try {
          const stat = await fsp.stat(lockDir);
          stale = Date.now() - stat.mtimeMs > this.config.lockStaleMs;
        } catch {
          // Lock vanished between mkdir and stat: retry immediately.
          continue;
        }
        if (stale) {
          logger.warn('stealing stale session lock', { lockDir });
          await fsp.rm(lockDir, { recursive: true, force: true }).catch(() => {});
          continue;
        }
        if (Date.now() > deadline) {
          throw Object.assign(
            new Error(
              `session ${sessionId} is busy: another call still holds its lock after ${this.config.lockWaitMs}ms`,
            ),
            { code: 'SESSION_BUSY', sessionId },
          );
        }
        await sleep(120);
      }
    }
  }

  /** Remove a lock directory owned by this call. */
  async releaseFileLock(lockDir) {
    try {
      await fsp.rm(lockDir, { recursive: true, force: true });
    } catch (error) {
      logger.warn('failed to release session lock', {
        lockDir,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Ready-to-serialise summary for `dsh_list_sessions`. */
  summarize(record) {
    return {
      session_id: record.session_id,
      task_name: record.task_name,
      ag_conversation_id: record.ag_conversation_id,
      workspace_dir: record.workspace_dir,
      status: record.status,
      turn_count: record.turn_count,
      estimated_chars: record.estimated_chars,
      model: record.model,
      created_at: record.created_at,
      updated_at: record.updated_at,
      closed_at: record.closed_at ?? null,
      closed_reason: record.closed_reason ?? null,
      rotated_to: record.rotated_to ?? null,
      rotation_of: record.rotation_of ?? null,
      last_reply_excerpt: record.last_reply_excerpt ?? '',
      last_error: record.last_error ?? null,
    };
  }

  /** Build the excerpt stored on a record after a turn. */
  static excerptOf(text, limit = 400) {
    return excerpt(typeof text === 'string' ? text : '', limit);
  }
}

export { emptyStore, STORE_VERSION };
