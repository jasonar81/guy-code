// SQLite via sql.js (pure WASM — no native compilation needed).
//
// Persistence model:
//   - DB is loaded into memory from `guycode.db` on init
//   - Mutations flag `dirty = true`
//   - Periodic flush every 5s; final flush on app quit
//   - Flushes are ATOMIC: write to `guycode.db.tmp`, then rename onto
//     `guycode.db`. A direct `writeFileSync` on the real file truncates
//     it to zero before the bytes land — and if the process is killed
//     in that window (crash, hot-reload SIGTERM, force-quit) the user
//     comes back to a 0-byte DB and loses *everything* in the file
//     including settings + live usage events. The temp+rename pattern
//     means the original is intact until the rename completes.
//   - Startup makes a rolling backup (`guycode.db.bak.N`, last 5 kept)
//     so that even if the atomic write somehow doesn't save us, the
//     user has a recent good copy to fall back on.
//   - All cost data lives in this single file under %USERPROFILE%\.guycode\
//
// Adapter: thin wrapper around sql.js that mimics better-sqlite3's
// `prepare().run/.all/.get` API so call sites stay readable.

import initSqlJs, { Database, SqlJsStatic, BindParams } from 'sql.js';
import { app } from 'electron';
import {
  copyFileSync,
  mkdirSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
// Async file APIs for the periodic flush - see flushAsync(). Writing the
// database synchronously froze the UI for ~1.7s every 5s on a large DB.
import * as fsp from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import log from 'electron-log';
import { A2A_SCHEMA_SQL, applyA2AP2Schema, applyA2AP3Schema, applyA2ARelaySchema, applyA2ARoomsSchema } from './a2a/schema';
import type { WaitA2AState } from './a2a/waiters';

let SQL: SqlJsStatic | null = null;
let _db: Database | null = null;
let _dbPath = '';
let _dirty = false;
let _flushTimer: NodeJS.Timeout | null = null;

export function getDataDir(): string {
  const home = app.getPath('home');
  const dir = join(home, '.guycode');
  mkdirSync(dir, { recursive: true });
  return dir;
}

function loadWasmBytes(): Uint8Array {
  // sql.js ships with sql-wasm.wasm in dist/. Find it relative to where the
  // app is installed. We try several candidates so the same code works in
  // dev (vite-plugin-electron CJS output) and after packaging.
  const tryPaths: string[] = [];

  // 1. App root node_modules (dev + most packaged layouts)
  try {
    tryPaths.push(
      join(app.getAppPath(), 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm')
    );
  } catch {
    /* app may not be ready */
  }

  // 2. Walk up from __dirname looking for node_modules/sql.js
  let cur = __dirname;
  for (let i = 0; i < 6; i++) {
    tryPaths.push(join(cur, 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm'));
    cur = join(cur, '..');
  }

  // 3. Co-located with the bundled main (post-package fallback)
  tryPaths.push(join(__dirname, 'sql-wasm.wasm'));

  // 4. Electron resourcesPath (used by electron-builder asarUnpack)
  if (process.resourcesPath) {
    tryPaths.push(join(process.resourcesPath, 'sql-wasm.wasm'));
    tryPaths.push(
      join(process.resourcesPath, 'app.asar.unpacked', 'node_modules', 'sql.js', 'dist', 'sql-wasm.wasm')
    );
  }

  for (const p of tryPaths) {
    try {
      if (existsSync(p)) {
        log.info(`[db] loading sql-wasm.wasm from ${p}`);
        return new Uint8Array(readFileSync(p));
      }
    } catch {
      /* keep trying */
    }
  }
  throw new Error(`Could not locate sql-wasm.wasm. Tried:\n${tryPaths.join('\n')}`);
}

export async function initDb(): Promise<void> {
  if (_db) return;
  // sql.js's `wasmBinary` option is typed as `ArrayBuffer`, but accepts any
  // BufferSource at runtime. Pass the underlying `.buffer` (an ArrayBuffer)
  // so the type-check passes without forcing a copy.
  const wasm = loadWasmBytes();
  // The slice() result is typed as ArrayBuffer | SharedArrayBuffer because
  // wasm.buffer could in principle be either. Node always gives a regular
  // ArrayBuffer here; cast to satisfy initSqlJs's narrower signature.
  const wasmAB = wasm.buffer.slice(
    wasm.byteOffset,
    wasm.byteOffset + wasm.byteLength
  ) as ArrayBuffer;
  SQL = await initSqlJs({ wasmBinary: wasmAB });

  const dir = getDataDir();
  _dbPath = join(dir, 'guycode.db');

  // Orphan recovery: if `guycode.db.tmp` is sitting around from a
  // previous flush that didn't get to rename, log it and remove it.
  // We don't try to use the temp as a recovery source because it
  // could be partially-written; the safer move is to fall back to
  // the backups dir if the user needs an older copy.
  // Temp files are now named guycode.db.<pid>.<ms>.tmp (unique per write),
  // plus the legacy fixed guycode.db.tmp - clean up any of them. Safe because
  // the single-instance lock guarantees no other copy is mid-write.
  const dbDir = dirname(_dbPath);
  const dbBase = basename(_dbPath);
  let leftovers: string[] = [];
  try {
    leftovers = readdirSync(dbDir).filter(
      (n) => n.startsWith(dbBase + '.') && n.endsWith('.tmp')
    );
  } catch {
    /* ignore */
  }
  for (const n of leftovers) {
    const tmpPath = join(dbDir, n);
    try {
      const tStat = statSync(tmpPath);
      log.warn(
        `[db] orphan ${tmpPath} present (${tStat.size} bytes) - removing. ` +
          `Likely from an interrupted flush; the real DB should be intact.`
      );
      unlinkSync(tmpPath);
    } catch (e) {
      log.warn('[db] could not remove orphan tmp file', e);
    }
  }

  if (existsSync(_dbPath)) {
    let buf: Buffer;
    try {
      buf = readFileSync(_dbPath);
    } catch (e) {
      log.error(`[db] failed to load ${_dbPath}, starting fresh:`, e);
      _db = new SQL.Database();
      log.info(`[db] new DB at ${_dbPath}`);
      // Skip the rest of the load branch.
      buf = Buffer.alloc(0);
    }
    if (!_db) {
      // Zero-byte recovery: a prior flush got SIGTERM'd between
      // truncate and write, leaving the DB at zero bytes. Without
      // this branch, we'd silently init a fresh empty DB and the
      // claudeImport sweep would re-populate ONLY imported sessions
      // — losing all live data, archived flags, settings, and the
      // encrypted API key. Restoring from the latest startup backup
      // gets us back to last-known-good. The user re-enters at most
      // one session's worth of activity (since the most recent
      // backup) instead of *everything*.
      if (buf.length === 0) {
        log.error(
          `[db] CORRUPTION: ${_dbPath} is zero bytes. Attempting to ` +
            `restore from latest startup backup before falling back to fresh DB.`
        );
        const restored = tryRestoreFromBackup();
        if (restored) {
          buf = readFileSync(_dbPath);
          log.info(
            `[db] restored from backup; loaded DB is now ${buf.length} bytes`
          );
        }
      }
      if (buf.length > 0) {
        try {
          _db = new SQL.Database(new Uint8Array(buf));
          log.info(
            `[db] loaded existing DB at ${_dbPath} (${buf.length} bytes)`
          );
        } catch (e) {
          log.error(`[db] failed to parse ${_dbPath} bytes, starting fresh:`, e);
          _db = new SQL.Database();
        }
      } else {
        _db = new SQL.Database();
        log.warn(`[db] starting fresh — ${_dbPath} was empty and no backup available`);
      }
    }
  } else {
    _db = new SQL.Database();
    log.info(`[db] new DB at ${_dbPath}`);
  }

  // Rolling startup backup BEFORE migrations run, so that if a future
  // migration corrupts the DB the user has a clean pre-migration copy
  // to roll back to. Skipped for zero-byte DBs (a fresh-install state)
  // since there's nothing useful to preserve and we don't want a
  // zero-byte backup evicting a good one.
  rotateStartupBackup();

  _db.exec('PRAGMA foreign_keys = ON');
  migrate(_db);
  migrateSettings();
  // Housekeeping: roll up old usage + prune audit rows so the file we
  // rewrite on every flush stays small.
  compactDatabase();
  flush(); // ensure freshly migrated DB hits disk

  // Persist on a timer, ASYNCHRONOUSLY and with an interval that backs off as
  // the database grows. The old `setInterval(flush, 5000)` rewrote the entire
  // file synchronously - 1.7s of frozen UI every 5s on a 656MB DB.
  const armFlushTimer = () => {
    if (_flushTimer) clearInterval(_flushTimer);
    const every = flushIntervalMs();
    log.info(`[db] flushing every ${every}ms`);
    _flushTimer = setInterval(() => {
      void flushAsync();
    }, every);
  };
  armFlushTimer();
  // Re-evaluate the cadence occasionally so a growing DB backs off on its own.
  const _cadenceTimer = setInterval(armFlushTimer, 10 * 60 * 1000);
  _cadenceTimer.unref?.();
  // Re-compact daily. Usage accumulates fast on a busy install (335,666 rows
  // came back inside the retention window within days), and the file size is
  // paid on every flush - so this cannot be startup-only.
  const _compactTimer = setInterval(
    () => {
      compactDatabase();
      armFlushTimer();
    },
    24 * 60 * 60 * 1000
  );
  _compactTimer.unref?.();

  app.on('before-quit', () => {
    // Synchronous here on purpose: the process is going away and we must not
    // lose the last writes.
    flush();
    if (_flushTimer) clearInterval(_flushTimer);
    clearInterval(_cadenceTimer);
    clearInterval(_compactTimer);
  });
}

/**
 * True while an async flush is writing. Prevents overlapping writes (two
 * concurrent renames onto the same path) and lets the caller skip a tick.
 */
let _flushing = false;
/** Set when a change lands while a flush is in flight. */
let _flushAgain = false;

/**
 * Persist the database WITHOUT blocking the main process.
 *
 * ⚠ THIS IS THE BIGGEST SOURCE OF UI FREEZES. sql.js keeps the whole database
 * in memory, so persisting means serializing and rewriting the ENTIRE file.
 * Measured on a real 656MB database: export() 278ms + writeFileSync() 1438ms =
 * **1.7 seconds of hard main-thread blocking, every 5 seconds** - roughly a
 * third of all wall-clock time, which is exactly the constant "(Not
 * Responding)", the laggy typing, and the stalled scrolling.
 *
 * Two changes fix it:
 *   1. The file write is ASYNC (fs.promises.writeFile + rename). Only the
 *      export() remains synchronous, because sql.js has no async export - and
 *      that is the cheaper half by 5x.
 *   2. The interval BACKS OFF as the database grows (see flushIntervalMs), so
 *      a large DB isn't rewritten every 5 seconds.
 */
async function flushAsync(): Promise<void> {
  if (!_db || !_dirty || _flushing) {
    if (_dirty && _flushing) _flushAgain = true;
    return;
  }
  _flushing = true;
  _dirty = false;
  try {
    // Unavoidably synchronous (sql.js API), but it is the fast half.
    const data = _db.export();
    // A temp name unique to THIS write. A shared ".tmp" let two writers - a
    // second running copy of the app, or this async flush overlapping the
    // synchronous one at quit - delete or rename each other's file mid-write
    // ("ENOENT rename guycode.db.tmp"). With a unique name the worst case is
    // an orphan temp file, which startup already cleans up.
    const tmpPath = `${_dbPath}.${process.pid}.${Date.now()}.tmp`;
    // ...whereas the write is the expensive half, and it can be awaited so
    // the event loop keeps pumping input, IPC and paint while it happens.
    await fsp.writeFile(tmpPath, Buffer.from(data));
    try {
      await fsp.rename(tmpPath, _dbPath);
    } catch (e) {
      await fsp.unlink(tmpPath).catch(() => {});
      throw e;
    }
  } catch (e) {
    _dirty = true; // try again next tick
    log.error('[db] async flush failed', e);
  } finally {
    _flushing = false;
    if (_flushAgain) {
      _flushAgain = false;
      _dirty = true;
    }
  }
}

/**
 * How often to persist, scaled to the cost of doing so. A small DB flushes
 * promptly; a large one (where a flush is expensive) flushes less often. The
 * synchronous flush on quit means nothing is lost either way.
 */
function flushIntervalMs(): number {
  let mb = 0;
  try {
    mb = statSync(_dbPath).size / (1024 * 1024);
  } catch {
    /* first run */
  }
  if (mb > 400) return 60_000;
  if (mb > 150) return 30_000;
  if (mb > 50) return 15_000;
  return 5_000;
}

/** Synchronous flush. Only for app quit, where blocking is acceptable. */
/**
 * Keep the database small.
 *
 * sql.js persists by rewriting the WHOLE file, so every megabyte is paid on
 * every flush. Measured on a real install: 656MB -> export 278ms + write
 * 1438ms, i.e. 1.7s of blocked UI per flush. Most of that size was history
 * nobody reads per-event: 659,343 usage_events (321,504 of them older than 90
 * days) and 271,214 audit_events.
 *
 * Old usage is ROLLED UP (one row per day/session/model/source) rather than
 * deleted, so every cost total - all-time session cost, per-project spend -
 * stays exactly correct. Audit rows, which are a debugging aid, are pruned.
 *
 * Runs once at startup, after migrations. Best-effort: any failure is logged
 * and ignored, because this is housekeeping, never correctness.
 */
// Retention windows. These are the numbers that decide how big the file we
// rewrite on every flush is, so they matter for responsiveness, not just disk.
//
// 90/30 days left a 224MB database on a heavy install (335,666 usage_events
// still inside the window, plus 44MB of audit_events.input_json), and a
// 224MB rewrite is ~100ms of export plus a 225MB write. Tightened, with the
// rollup still preserving every cost total exactly.
const USAGE_DETAIL_DAYS = 30;
const AUDIT_KEEP_DAYS = 7;
/** Tool inputs are a debugging aid; keep them briefly, keep the rows longer. */
const AUDIT_INPUT_KEEP_DAYS = 2;

function compactDatabase(): void {
  if (!_db) return;
  try {
    const usageCutoff = Date.now() - USAGE_DETAIL_DAYS * 86_400_000;
    const auditCutoff = Date.now() - AUDIT_KEEP_DAYS * 86_400_000;

    const before = (() => {
      try { return statSync(_dbPath).size; } catch { return 0; }
    })();

    const oldCount = (
      _db.exec(`SELECT count(*) FROM usage_events WHERE ts < ${usageCutoff}`)[0]
        ?.values?.[0]?.[0] as number
    ) ?? 0;

    if (oldCount > 0) {
      // Fold the detail into the rollup table, then drop it. date(ts/1000,
      // 'unixepoch') gives a stable YYYY-MM-DD bucket.
      _db.exec(`
        INSERT INTO usage_rollup
          (day, session_id, project_id, model, source, api_key_id,
           input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
           cost_usd_micros, events)
        SELECT date(ts/1000, 'unixepoch'), session_id, project_id, model, source, api_key_id,
               COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
               COALESCE(SUM(cache_read_tokens),0),
               COALESCE(SUM(cache_write_5m_tokens),0) + COALESCE(SUM(cache_write_1h_tokens),0),
               COALESCE(SUM(cost_usd_micros),0), COUNT(*)
          FROM usage_events
         WHERE ts < ${usageCutoff}
         GROUP BY date(ts/1000, 'unixepoch'), session_id, project_id, model, source, api_key_id;
      `);
      _db.exec(`DELETE FROM usage_events WHERE ts < ${usageCutoff}`);
    }

    const auditCount = (
      _db.exec(`SELECT count(*) FROM audit_events WHERE ts < ${auditCutoff}`)[0]
        ?.values?.[0]?.[0] as number
    ) ?? 0;
    if (auditCount > 0) {
      _db.exec(`DELETE FROM audit_events WHERE ts < ${auditCutoff}`);
    }

    // The tool INPUT blobs dominate what is left (44MB across 47k rows on a
    // real install). Drop the payload but keep the row, so the audit trail -
    // which tool ran, when, how long, whether it failed - stays intact.
    const inputCutoff = Date.now() - AUDIT_INPUT_KEEP_DAYS * 86_400_000;
    const fatInputs = (
      _db.exec(
        `SELECT count(*) FROM audit_events WHERE ts < ${inputCutoff} AND input_json IS NOT NULL AND LENGTH(input_json) > 200`
      )[0]?.values?.[0]?.[0] as number
    ) ?? 0;
    if (fatInputs > 0) {
      _db.exec(
        `UPDATE audit_events SET input_json = NULL WHERE ts < ${inputCutoff} AND input_json IS NOT NULL AND LENGTH(input_json) > 200`
      );
    }

    if (oldCount > 0 || auditCount > 0 || fatInputs > 0) {
      // Reclaim the pages, otherwise the file (and therefore every flush)
      // stays exactly as big as it was.
      _db.exec('VACUUM');
      _dirty = true;
      flush();
      let after = 0;
      try { after = statSync(_dbPath).size; } catch { /* ignore */ }
      log.info(
        `[db] compacted: rolled up ${oldCount} usage event(s), pruned ${auditCount} audit row(s), ` +
          `cleared ${fatInputs} tool input blob(s); ` +
          `${(before / 1048576).toFixed(0)}MB -> ${(after / 1048576).toFixed(0)}MB`
      );
    }
  } catch (e) {
    log.error('[db] compaction failed (non-fatal)', e);
  }
}

function flush() {
  if (!_db || !_dirty) return;
  try {
    // Atomic write: serialize to a temp file in the same directory,
    // then rename onto the real path. `renameSync` is atomic on the
    // same volume on Windows (since NTFS), Linux, and macOS — the
    // OS swaps the directory entry in a single inode operation. So
    // either the rename completes (new bytes visible) or it doesn't
    // (old bytes still there). There is no in-between window where
    // the real file exists at zero bytes.
    //
    // The previous direct `writeFileSync(_dbPath, ...)` had a window
    // between the open(O_TRUNC) syscall and the write completing
    // where the file was zero bytes on disk. A SIGTERM during that
    // window — common during dev hot-reloads, where vite-plugin-
    // electron kills+respawns the main process — landed the user
    // with a zero-byte DB on next startup, which then triggered a
    // fresh-install init path that re-imported sessions but lost
    // every column the import doesn't seed (archive flags, state,
    // settings table including the encrypted API key, all live
    // usage events).
    const data = _db.export();
    // Unique per write, same reason as flushAsync: the quit-time flush must
    // not share a temp file with an async flush that may still be in flight.
    const tmpPath = `${_dbPath}.${process.pid}.${Date.now()}.sync.tmp`;
    writeFileSync(tmpPath, Buffer.from(data));
    try {
      renameSync(tmpPath, _dbPath);
    } catch (e) {
      try {
        unlinkSync(tmpPath);
      } catch {
        /* ignore */
      }
      throw e;
    }
    _dirty = false;
  } catch (e) {
    log.error('[db] flush failed', e);
  }
}

/**
 * If the live DB is zero bytes / unparseable, copy the most recent
 * startup backup over `_dbPath`. Returns true if a backup was found
 * and copied. Caller is expected to re-`readFileSync` afterwards.
 *
 * Picks the lex-greatest filename in `~/.guycode/backups/`, which
 * works because they're prefixed with an ISO-ish timestamp.
 */
function tryRestoreFromBackup(): boolean {
  try {
    const dir = join(getDataDir(), 'backups');
    if (!existsSync(dir)) return false;
    const all = readdirSync(dir)
      .filter((n) => n.startsWith('guycode-') && n.endsWith('.db'))
      .sort();
    if (all.length === 0) return false;
    // Pick the newest non-empty backup (defensive — should always be non-empty
    // because rotateStartupBackup() refuses to snapshot 0-byte DBs).
    for (let i = all.length - 1; i >= 0; i--) {
      const candidate = join(dir, all[i]);
      try {
        const st = statSync(candidate);
        if (st.size > 0) {
          copyFileSync(candidate, _dbPath);
          log.info(`[db] restored ${_dbPath} from ${candidate} (${st.size} bytes)`);
          return true;
        }
      } catch {
        /* try the next-newest */
      }
    }
    log.error('[db] no usable (non-empty) backup found');
    return false;
  } catch (e) {
    log.error('[db] tryRestoreFromBackup failed', e);
    return false;
  }
}

/**
 * Rolling backup taken at startup, before any migrations run.
 * Keeps the last `MAX_BACKUPS` snapshots in `~/.guycode/backups/`.
 * Cheap insurance against catastrophic disk/migration failures —
 * a 70 MB DB copies in well under a second on local SSDs.
 *
 * Names: `guycode-YYYYMMDD-HHMMSS.db`. Sorting alphabetically gives
 * chronological order, which we exploit when pruning the oldest.
 */
const MAX_BACKUPS = 5;
function rotateStartupBackup(): void {
  if (!_dbPath || !existsSync(_dbPath)) return;
  try {
    const stat = statSync(_dbPath);
    if (stat.size === 0) {
      // Don't snapshot a zero-byte DB — would just waste a backup
      // slot and potentially evict a good one.
      log.warn('[db] skipping startup backup: DB file is 0 bytes');
      return;
    }
    const dir = join(getDataDir(), 'backups');
    mkdirSync(dir, { recursive: true });
    const ts = new Date()
      .toISOString()
      .replace(/[-:]/g, '')
      .replace('T', '-')
      .slice(0, 15);
    const target = join(dir, `guycode-${ts}.db`);
    copyFileSync(_dbPath, target);
    log.info(`[db] startup backup written: ${target} (${stat.size} bytes)`);

    // Prune oldest beyond MAX_BACKUPS. We list and lex-sort, which
    // works because of the timestamp-prefixed names.
    const all = readdirSync(dir)
      .filter((n) => n.startsWith('guycode-') && n.endsWith('.db'))
      .sort();
    while (all.length > MAX_BACKUPS) {
      const oldest = all.shift()!;
      try {
        unlinkSync(join(dir, oldest));
      } catch (e) {
        log.warn(`[db] could not prune old backup ${oldest}`, e);
      }
    }
  } catch (e) {
    log.warn('[db] startup backup failed (non-fatal)', e);
  }
}

export function markDirty() {
  _dirty = true;
}

/**
 * Force an immediate write to disk. Use sparingly for events that MUST
 * survive an unexpected crash (e.g. usage cost accounting) — the normal
 * 5-second flush interval would lose up to 5 seconds of spend tracking.
 */
export function flushNow() {
  flush();
}

function rawDb(): Database {
  if (!_db) throw new Error('DB not initialized — call initDb() first');
  return _db;
}

// ---- Tiny better-sqlite3-like adapter ----

class PreparedStmt {
  constructor(private sql: string) {}

  private flat(params: unknown[]): BindParams {
    const fp =
      params.length === 1 && Array.isArray(params[0]) ? (params[0] as unknown[]) : params;
    return fp as BindParams;
  }

  run(...params: unknown[]): void {
    rawDb().run(this.sql, this.flat(params));
    _dirty = true;
  }

  all<T = Record<string, unknown>>(...params: unknown[]): T[] {
    const stmt = rawDb().prepare(this.sql);
    try {
      const bp = this.flat(params);
      if (Array.isArray(bp) && bp.length > 0) stmt.bind(bp);
      else if (!Array.isArray(bp) && bp && Object.keys(bp).length > 0) stmt.bind(bp);
      const rows: T[] = [];
      while (stmt.step()) rows.push(stmt.getAsObject() as unknown as T);
      return rows;
    } finally {
      stmt.free();
    }
  }

  get<T = Record<string, unknown>>(...params: unknown[]): T | undefined {
    const r = this.all<T>(...params);
    return r[0];
  }
}

interface DbWrapper {
  prepare: (sql: string) => PreparedStmt;
  exec: (sql: string) => void;
  transaction: <T extends (...args: unknown[]) => unknown>(fn: T) => T;
}

let _wrapper: DbWrapper | null = null;

export function db(): DbWrapper {
  if (_wrapper) return _wrapper;
  _wrapper = {
    prepare: (sql: string) => new PreparedStmt(sql),
    exec: (sql: string) => {
      rawDb().exec(sql);
      _dirty = true;
    },
    transaction: <T extends (...args: unknown[]) => unknown>(fn: T): T => {
      const wrapped = ((...args: unknown[]) => {
        rawDb().exec('BEGIN');
        try {
          const r = fn(...args);
          rawDb().exec('COMMIT');
          _dirty = true;
          return r;
        } catch (e) {
          try {
            rawDb().exec('ROLLBACK');
          } catch {
            /* nested */
          }
          throw e;
        }
      }) as T;
      return wrapped;
    },
  };
  return _wrapper;
}

// ---- One-time settings migrations (data, not schema) ----
//
// These run once each (guarded by a marker setting) to update user data on
// upgrade. Unlike schema migrations they can change values the user is allowed
// to edit afterward - the marker only prevents re-applying on every launch.

function migrateSettings() {
  // Switch the default model to Claude Fable 5 (1M context). Released
  // 2026-06-09; the recommended default. We intentionally OVERWRITE any
  // existing `model` setting once so everyone moves to it; users can change it
  // back in Settings afterward (the marker stops re-overwriting). Fable 5's
  // stricter safeguards occasionally refuse a turn; the agent transparently
  // retries those on Opus 4.8 (see REFUSAL_FALLBACK_MODEL), so the default is
  // safe.
  if (!getSetting('migrated.fable5_default')) {
    setSetting('model', 'claude-fable-5[1m]');
    setSetting('migrated.fable5_default', '1');
  }

  // Revert Fable 5 users back to Opus 4.8. Fable 5's safety classifier refuses
  // any turn whose conversation/system context contains security or
  // systems-code content (buffer overflow, use-after-free, exploits) - which
  // is common here - so it refuses nearly every turn and is a poor default.
  // Opus 4.8 doesn't refuse this work. Runs once; users can re-select Fable 5.
  if (!getSetting('migrated.revert_fable5')) {
    const cur = (getSetting('model') as string) || '';
    if (cur.includes('fable')) {
      setSetting('model', 'claude-opus-4-8[1m]');
    }
    setSetting('migrated.revert_fable5', '1');
  }

  // Re-enable Claude Fable 5 as the default. The earlier refusal problem is now
  // mitigated by smart memory retrieval (keeps security notes out of benign
  // prompts), smart routing (simple turns go to a cheaper model), and the
  // refusal->Opus 4.8 fallback. Move anyone still on the Opus 4.8 default back
  // to Fable 5 once; users who prefer Opus can re-select it in Settings.
  if (!getSetting('migrated.fable5_reenable')) {
    if (getSetting('model') === 'claude-opus-4-8[1m]') {
      setSetting('model', 'claude-fable-5[1m]');
    }
    setSetting('migrated.fable5_reenable', '1');
  }

  // Revert Fable-5-default users back to Opus 4.8. Fable 5 still refuses too
  // many turns on real systems/benchmark work (its classifier reads the whole
  // conversation, which retrieval cannot filter), so Opus 4.8 is the reliable
  // default. Fable 5 stays selectable, with per-session auto-disable on
  // refusal. Runs once; users can re-select Fable 5 in Settings.
  if (!getSetting('migrated.revert_fable5_v080')) {
    if (getSetting('model') === 'claude-fable-5[1m]') {
      setSetting('model', 'claude-opus-4-8[1m]');
    }
    setSetting('migrated.revert_fable5_v080', '1');
  }

  // Re-enable Claude Fable 5 as the default. The refusals were traced to the
  // system prompt's "bypassPermissions / full autonomy" framing (reworded in
  // 0.9.0), which is now fixed, so Fable 5 no longer refuses Guy Code's prompt.
  // Move anyone on the Opus 4.8 default back to Fable 5 once; users who prefer
  // Opus can re-select it in Settings.
  if (!getSetting('migrated.fable5_reenable_v090')) {
    if (getSetting('model') === 'claude-opus-4-8[1m]') {
      setSetting('model', 'claude-fable-5[1m]');
    }
    setSetting('migrated.fable5_reenable_v090', '1');
  }

  // Anthropic disabled Fable 5 again, so a Fable default hard-fails. Move
  // anyone on the Fable 5 default back to Opus 4.8 once. Users can re-select
  // Fable in Settings if/when it returns.
  if (!getSetting('migrated.revert_fable5_disabled')) {
    if (getSetting('model') === 'claude-fable-5[1m]') {
      setSetting('model', 'claude-opus-4-8[1m]');
    }
    setSetting('migrated.revert_fable5_disabled', '1');
  }

  // Claude Opus 5 is out and is the new default. Move anyone still on the
  // Opus 4.8 default up to Opus 5 once. (Users who deliberately picked a
  // different global model keep it; per-session overrides are untouched.)
  if (!getSetting('migrated.opus5_default')) {
    if (getSetting('model') === 'claude-opus-4-8[1m]') {
      setSetting('model', 'claude-opus-5[1m]');
    }
    setSetting('migrated.opus5_default', '1');
  }

  // Claude Opus 5.5 is out: cheaper than Opus 5 on both uncached and cached
  // tokens, so move anyone still on the Opus 5 default up to it once. (A
  // deliberately-chosen different global model is left alone, and per-session
  // overrides are untouched.)
  if (!getSetting('migrated.opus5_5_default')) {
    if (getSetting('model') === 'claude-opus-5[1m]') {
      setSetting('model', 'claude-opus-5-5[1m]');
    }
    setSetting('migrated.opus5_5_default', '1');
  }

  // ...and straight back again. Opus 5.5's safety classifier refuses ordinary
  // agentic work: ssh / scp / remote scripting return stop_reason 'refusal',
  // category 'cyber', with NO content - so turns showed tool calls and no
  // prose. Measured 3 of 3 real workflows refused on 5.5, 0 of 3 on Opus 5.
  // Move anyone the previous migration pushed onto 5.5 back to Opus 5. It
  // stays selectable per-session for work that doesn't touch remote hosts.
  if (!getSetting('migrated.revert_opus5_5_refusals')) {
    if (getSetting('model') === 'claude-opus-5-5[1m]') {
      setSetting('model', 'claude-opus-5[1m]');
    }
    // Sessions that hit an Opus 5.5 refusal have a `session_refused_<id>` flag
    // pinning them to the fallback forever. That flag was recorded against a
    // model they are no longer using, so clear it and let them start clean.
    try {
      db()
        .prepare(
          "DELETE FROM settings WHERE key LIKE 'session_refused_%' OR key LIKE 'session_refused_notified_%'"
        )
        .run();
    } catch {
      /* non-fatal */
    }
    setSetting('migrated.revert_opus5_5_refusals', '1');
  }

  // ...and forward again, now that it is safe. Opus 5.5 is cheaper on every
  // dimension, and the measured failure is one narrow prompt shape that the
  // automatic retry (Opus 5, then Opus 4.8) covers - 100% user-visible success
  // end to end. The earlier revert existed because the retry was accidentally
  // disabled, not because 5.5 was unusable.
  if (!getSetting('migrated.opus5_5_with_chain')) {
    if (getSetting('model') === 'claude-opus-5[1m]') {
      setSetting('model', 'claude-opus-5-5[1m]');
    }
    setSetting('migrated.opus5_5_with_chain', '1');
  }

  // Claude Opus 5.6 is out at the same price as 5.5 and is better at long
  // agentic work, so move anyone still on the Opus 5.5 default up to it once.
  // A deliberately chosen different global model is left alone, per-session
  // overrides are untouched, and the refusal retry chain (Opus 5, then 4.8)
  // still applies.
  if (!getSetting('migrated.opus5_6_default')) {
    if (getSetting('model') === 'claude-opus-5-5[1m]') {
      setSetting('model', 'claude-opus-5-6[1m]');
    }
    setSetting('migrated.opus5_6_default', '1');
  }
}

// ---- Schema migrations ----

/** Column names of `table`, or [] when it does not exist. */
function tableColumns(d: Database, table: string): string[] {
  const res = d.exec(`PRAGMA table_info(${table})`);
  if (!res.length) return [];
  const nameIdx = res[0].columns.indexOf('name');
  return res[0].values.map((r) => String(r[nameIdx]));
}

function migrate(d: Database) {
  d.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY
    );
  `);
  const versionStmt = d.prepare('SELECT MAX(version) AS v FROM schema_version');
  versionStmt.step();
  const row = versionStmt.getAsObject() as { v: number | null };
  versionStmt.free();
  const current = row?.v ?? 0;

  const migrations: Array<{ version: number; up: string | ((d: Database) => void) }> = [
    {
      version: 1,
      up: `
        CREATE TABLE projects (
          id TEXT PRIMARY KEY,
          cwd TEXT NOT NULL,
          user_name TEXT,
          color TEXT,
          emoji TEXT,
          state TEXT NOT NULL DEFAULT 'idle',
          archived INTEGER NOT NULL DEFAULT 0,
          last_activity_ts INTEGER,
          created_at INTEGER NOT NULL
        );

        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          project_id TEXT NOT NULL,
          jsonl_path TEXT NOT NULL,
          jsonl_mtime INTEGER NOT NULL,
          jsonl_size INTEGER NOT NULL,
          started_at INTEGER,
          ended_at INTEGER,
          message_count INTEGER NOT NULL DEFAULT 0,
          last_message_preview TEXT,
          FOREIGN KEY (project_id) REFERENCES projects(id)
        );
        CREATE INDEX sessions_project ON sessions(project_id);
        CREATE INDEX sessions_started ON sessions(started_at);

        CREATE TABLE usage_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          project_id TEXT NOT NULL,
          session_id TEXT NOT NULL,
          turn_id TEXT,
          model TEXT NOT NULL,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_5m_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_1h_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd_micros INTEGER NOT NULL DEFAULT 0,
          source TEXT NOT NULL
        );
        CREATE INDEX usage_project_ts ON usage_events(project_id, ts);
        CREATE INDEX usage_session ON usage_events(session_id);
        CREATE UNIQUE INDEX usage_dedup ON usage_events(session_id, turn_id) WHERE turn_id IS NOT NULL;

        CREATE TABLE imported_files (
          path TEXT PRIMARY KEY,
          size INTEGER NOT NULL,
          mtime INTEGER NOT NULL,
          last_byte_offset INTEGER NOT NULL DEFAULT 0,
          imported_at INTEGER NOT NULL
        );

        CREATE TABLE settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );

        CREATE TABLE audit_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts INTEGER NOT NULL,
          project_id TEXT NOT NULL,
          session_id TEXT,
          tool TEXT NOT NULL,
          input_json TEXT,
          output_ref TEXT,
          status TEXT NOT NULL,
          duration_ms INTEGER
        );
        CREATE INDEX audit_project_ts ON audit_events(project_id, ts);
      `,
    },
    {
      version: 2,
      up: `
        ALTER TABLE sessions ADD COLUMN title TEXT;
        ALTER TABLE sessions ADD COLUMN user_title TEXT;
        ALTER TABLE sessions ADD COLUMN color TEXT;
        ALTER TABLE sessions ADD COLUMN emoji TEXT;
        ALTER TABLE sessions ADD COLUMN state TEXT NOT NULL DEFAULT 'idle';
        ALTER TABLE sessions ADD COLUMN archived INTEGER NOT NULL DEFAULT 0;
      `,
    },
    {
      version: 3,
      // Budget governor v2 needs to remember what the user was about to send
      // when a session paused, so we can auto-resume at the top of the next
      // hour without losing intent. Also tracks the moment we entered sleep
      // so the UI can show "Sleeps until 2:00 PM".
      up: `
        ALTER TABLE sessions ADD COLUMN pending_user_text TEXT;
        ALTER TABLE sessions ADD COLUMN sleeping_since INTEGER;
      `,
    },
    {
      version: 4,
      // Multi-API-key support. Each API key is its own row with its own
      // budget configuration (daily cap, per-turn cap). One key is marked
      // is_default = 1 (enforced in app code); new sessions inherit it.
      // sessions.api_key_id records which key a session uses; if NULL,
      // the runtime falls back to the current default. usage_events
      // carries api_key_id so budget queries can filter per-key without
      // a session join.
      //
      // The legacy single-key world (`apiKey.cipherB64` setting +
      // `budget.dailyBudgetUsd` / `budget.perTurnCapUsd` settings) is
      // migrated to a "Default" row inside the data-migration code in
      // `electron/secret.ts:migrateLegacyApiKey`. That migration runs
      // at app startup after `initDb()`, so it can use safeStorage to
      // round-trip the cipher without changing the encryption key.
      up: `
        CREATE TABLE api_keys (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          cipher_b64 TEXT NOT NULL,
          daily_budget_usd REAL,
          per_turn_cap_usd REAL,
          is_default INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX api_keys_default ON api_keys(is_default);

        ALTER TABLE sessions ADD COLUMN api_key_id TEXT;
        ALTER TABLE usage_events ADD COLUMN api_key_id TEXT;
        CREATE INDEX usage_events_api_key_ts ON usage_events(api_key_id, ts);
      `,
    },
    {
      version: 5,
      // Hourly carry-over budget state. The user's mental model is
      // dead simple: each clock hour gets `daily / 24`. If you underspend
      // an hour, the unused amount rolls into the next hour. If you
      // overspend, the next hour's effective cap is reduced by the
      // overage. Two columns on api_keys track this:
      //   • adjustment_micros — signed carry-over for the NEXT hour.
      //     A positive value means past hours underspent; negative means
      //     past hours overspent. Effective cap for any hour H is
      //     `(daily/24) + adjustment_as_of_start_of_H`.
      //   • adjustment_hour_ts — start-of-hour (ms) the adjustment is
      //     "as of". On any read we settle from this timestamp forward
      //     to the current hour using a single SUM over usage_events.
      // The columns default to 0/0 so a brand-new install (or a key
      // created after this migration) starts with a clean slate. The
      // Settings "Reset overages/underages" button rewinds back to this
      // initial state for one specific key.
      up: `
        ALTER TABLE api_keys ADD COLUMN adjustment_micros INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE api_keys ADD COLUMN adjustment_hour_ts INTEGER NOT NULL DEFAULT 0;
      `,
    },
    {
      version: 6,
      // Persistent dynamic plans. The model uses the Plan tool to
      // update/start/complete/abandon plans across a session. Each
      // session can have many plans over its lifetime, but at most
      // ONE in 'active' state at any time (enforced by the partial
      // unique index below).
      //
      // steps_json is a serialized array of {id, text, status, notes}
      // so the schema doesn't have to change every time we tweak the
      // step shape. The Plan UI panel and the system-prompt injector
      // both read it via the same JSON parse path.
      //
      // outcome_summary is set when the plan transitions to completed
      // or abandoned. For active plans it stays NULL.
      up: `
        CREATE TABLE plans (
          id TEXT PRIMARY KEY,
          session_id TEXT NOT NULL,
          title TEXT NOT NULL,
          state TEXT NOT NULL CHECK (state IN ('active', 'completed', 'abandoned')),
          steps_json TEXT NOT NULL,
          outcome_summary TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        CREATE INDEX idx_plans_session ON plans(session_id);
        CREATE UNIQUE INDEX idx_plans_one_active_per_session
          ON plans(session_id) WHERE state = 'active';
      `,
    },
    {
      version: 7,
      // Persistent sleeping-tool state for cross-restart-survival of the
      // `WaitForTime` tool (and any future tool that needs a wall-clock
      // delay without holding an in-process timer).
      //
      // When a tool decides to put the session to sleep, the agent loop
      // writes:
      //   • state = 'sleeping-tool'
      //   • wake_at_ts = <ms epoch at which the session should resume>
      // …and exits cleanly. The conversation history in JSONL already
      // contains a synthesized tool_result for the sleeping tool (so
      // the assistant/user pair is well-formed for a future API call).
      //
      // Wake-up happens via two independent paths that converge on the
      // same `wakeSleepingTool(sessionId)` function:
      //   • An in-process `setTimeout` armed when the tool persisted,
      //     for low-latency wake while the app is still running.
      //   • The budget governor's resumeSweep (every 60 s), which also
      //     fires once at startup, so a wake_at_ts whose moment passed
      //     while the app was closed gets picked up on next boot.
      //
      // wake_at_ts is nullable so non-sleeping sessions don't need a
      // value. We don't add an index — typical user has at most a
      // handful of sleeping-tool sessions, and the sweep scans a tiny
      // set already filtered by state.
      up: `
        ALTER TABLE sessions ADD COLUMN wake_at_ts INTEGER;
      `,
    },
    {
      version: 8,
      // Per-session draft text — the message the user has typed into
      // the composer for this session but hasn't submitted yet.
      //
      // The Composer holds the live draft in React `useState` while
      // the pane is mounted, which already gives us per-session
      // retention during a single app run (PanesContainer pre-mounts
      // every opened session, so each Composer's state survives
      // session switches via `visibility: hidden`). What that
      // doesn't cover: app restart. The user closes the app
      // mid-typing, reopens, and their in-progress message is gone.
      //
      // This column is the durable backing store. The Composer
      // debounces writes to this column (~500 ms idle) so we don't
      // hammer SQLite on every keystroke, and clears it on send.
      // On startup, `listSessionsAll` loads the column and the
      // Composer hydrates its initial `text` state from it.
      //
      // Distinct from `pending_user_text`, which holds a message the
      // user EXPLICITLY SUBMITTED that's queued for the next budget
      // rollover. Drafts are unsubmitted-in-progress; pending_user_text
      // is submitted-but-budget-blocked. A session can have both
      // (rare, but legal — e.g., the user submitted a queued reply
      // while paused, then started typing a follow-up draft).
      up: `
        ALTER TABLE sessions ADD COLUMN draft_text TEXT;
      `,
    },
    {
      version: 9,
      // Per-API-key active-hours window for budget redistribution.
      //
      // Default behavior (both columns = 0): the daily budget is spread
      // evenly across all 24 hours (= `daily / 24` per hour), identical
      // to v0.1.3 and earlier. Set both columns to non-equal values to
      // redistribute over a subset of the day:
      //
      //   active_hour_start = 9, active_hour_end = 17
      //     → 8 active hours; base = daily / 8.
      //   active_hour_start = 22, active_hour_end = 6
      //     → wraps midnight; 8 active hours; base = daily / 8.
      //   active_hour_start = active_hour_end = N (any N)
      //     → all-day (24 active hours). Treated identically to 0/0
      //       so any user-entered same-value pair "just works."
      //
      // Outside the active window: base_for_that_hour = 0. The
      // adjustment carry-over still flows through inactive hours,
      // so a positive overage from an earlier active hour remains
      // usable during inactive hours (the user can spend any
      // underspend they previously banked, just not the base slice).
      // The min-one-call-per-session-per-hour exemption and the
      // Force Resume override continue to work as before.
      //
      // Values are 0..23 (hour-of-day, local time). The half-open
      // interval [start, end) is used for non-wrap ranges; for wrap
      // (start > end) the active set is [start, 24) ∪ [0, end).
      //
      // All existing keys default to 0/0 = all-day, so the migration
      // is a no-op behavior-wise — only users who explicitly set a
      // window in Settings get the new behavior.
      up: `
        ALTER TABLE api_keys ADD COLUMN active_hour_start INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE api_keys ADD COLUMN active_hour_end INTEGER NOT NULL DEFAULT 0;
      `,
    },
    {
      version: 10,
      // Per-session "force continue" mode. When 1, the budget governor's
      // hourly pause is auto-bypassed for this session: the per-call
      // precheck returns allowed regardless of spend, and the resume
      // sweep wakes the session even when the bucket is still exhausted.
      // Spend is STILL recorded normally — this only changes the gate,
      // not the accounting. The user toggles it via right-click on the
      // session. Default 0 = normal governor behavior. Persists across
      // restarts so a long unattended critical run keeps going.
      up: `
        ALTER TABLE sessions ADD COLUMN force_continue INTEGER NOT NULL DEFAULT 0;
      `,
    },
    {
      version: 11,
      // WaitForCondition state. When set, the session is sleeping and Guy Code
      // (NOT the model) runs a check command on each wake: if it passes the
      // session resumes the AI; if not and we're before the deadline it
      // re-sleeps for another interval - all with zero AI cost. Stored as JSON
      // {command, intervalMs, deadlineTs, cwd, shell, successCodes} so it
      // survives app restart (the governor sweep reads it from the DB).
      up: `
        ALTER TABLE sessions ADD COLUMN wait_condition TEXT;
      `,
    },
    {
      version: 12,
      // PERFORMANCE. `usage_events` grows without bound (one row per turn), and
      // the hot queries filter on `source` - which no existing index covered:
      //
      //   budget:status (polled every 5s by the sidebar) sums spend with
      //     WHERE source='live' AND ts >= ? AND ts < ?        -> full table SCAN
      //   listSessionsAll (the session list, called from many IPC paths) joins
      //     SELECT session_id, SUM(cost) ... WHERE source='live' GROUP BY
      //     session_id                                        -> full table SCAN
      //
      // Measured on a real 564K-row table: the budget poll went 218ms -> 1ms and
      // the session list 406ms -> 119ms with these two indexes. Without them the
      // whole UI gets progressively less responsive as usage history accumulates,
      // because both run on the main process and block the event loop.
      up: `
        CREATE INDEX IF NOT EXISTS usage_source_ts ON usage_events(source, ts);
        CREATE INDEX IF NOT EXISTS usage_source_session ON usage_events(source, session_id);
      `,
    },
    {
      version: 13,
      // SIZE. sql.js holds the whole database in memory and persists by
      // rewriting the ENTIRE file, so file size is paid on every flush -
      // measured at 1.7s of blocking on a 656MB database. The bulk of that
      // size is history nobody queries per-event:
      //   usage_events  659,343 rows (321,504 older than 90 days)
      //   audit_events  271,214 rows
      //
      // Roll old usage up into ONE row per (day, session, model, source) so
      // every cost total stays exactly right, and drop audit rows past the
      // window. VACUUM afterwards to actually return the space.
      up: `
        CREATE TABLE IF NOT EXISTS usage_rollup (
          day TEXT NOT NULL,
          session_id TEXT,
          project_id TEXT,
          model TEXT,
          source TEXT,
          api_key_id TEXT,
          input_tokens INTEGER NOT NULL DEFAULT 0,
          output_tokens INTEGER NOT NULL DEFAULT 0,
          cache_read_tokens INTEGER NOT NULL DEFAULT 0,
          cache_write_tokens INTEGER NOT NULL DEFAULT 0,
          cost_usd_micros INTEGER NOT NULL DEFAULT 0,
          events INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS usage_rollup_day ON usage_rollup(day);
        CREATE INDEX IF NOT EXISTS usage_rollup_session ON usage_rollup(session_id);
      `,
    },
    {
      version: 14,
      // Agent-to-agent (A2A) coordination, P1: paired peers, inbound/outbound
      // tasks, context -> session mapping, messageId dedup and pairing invites.
      // The DDL lives in a2a/schema.ts so the A2A tests apply exactly the same
      // SQL to their throwaway databases. Every statement is IF NOT EXISTS.
      // Peer tokens are NOT stored here in plaintext: a2a_peers keeps a
      // secret.ts reference for the outbound token and a SHA-256 of the
      // inbound one (docs/a2a/DESIGN.md 6.2).
      up: A2A_SCHEMA_SQL,
    },
    {
      version: 15,
      // A2A P2: tasks, push, outbox and WaitForA2A. Adds `sessions.wait_a2a`
      // (the WaitForA2A state, parallel to wait_condition) plus a few a2a_*
      // columns. ALTER TABLE ADD COLUMN is not idempotent in SQLite, so each
      // one is guarded by PRAGMA table_info (see a2a/schema.ts).
      up: (dd) => applyA2AP2Schema((sql) => dd.exec(sql), (table) => tableColumns(dd, table)),
    },
    {
      version: 16,
      // A2A P3: the watch extension (design 5.5). Adds `a2a_tasks.watch_next_ts`
      // (when a watch's check next runs) and its index; the watch state itself
      // goes in the existing `a2a_tasks.watch_json`. Guarded by PRAGMA
      // table_info like v15 (see a2a/schema.ts).
      up: (dd) => applyA2AP3Schema((sql) => dd.exec(sql), (table) => tableColumns(dd, table)),
    },
    {
      version: 17,
      // A2A relay (design 11a): `a2a_peers.cert_pem`, the peer's certificate,
      // so relay traffic can be end-to-end encrypted with a key derived from
      // its public key. Older peers keep NULL and must re-pair to use the
      // relay. Guarded by PRAGMA table_info like v15 / v16 (see a2a/schema.ts).
      up: (dd) => applyA2ARelaySchema((sql) => dd.exec(sql), (table) => tableColumns(dd, table)),
    },
    {
      version: 18,
      // A2A rooms (design 11b): per-SESSION identities, rooms, rosters, the
      // room inbox and room invites. New tables only, every statement IF NOT
      // EXISTS, so it is safe to re-run (see a2a/schema.ts). Room keys and
      // session private keys go to secret storage, never these tables.
      up: (dd) => applyA2ARoomsSchema((sql) => dd.exec(sql)),
    },
    {
      version: 19,
      // `a2a_room_messages.shown_ts`: when a message was actually put in
      // front of the model, as distinct from when it arrived. A wait used to
      // start from the highest row that EXISTED, which could include a reply
      // delivered milliseconds earlier that had never been seen - so the wait
      // skipped the very message it was waiting for. Everything already in
      // the table is backfilled as shown, so upgrading does not replay old
      // conversations. The column add is guarded by PRAGMA table_info.
      up: (dd) => {
        applyA2AP2Schema((sql) => dd.exec(sql), (table) => tableColumns(dd, table));
        dd.exec('UPDATE a2a_room_messages SET shown_ts = ts WHERE shown_ts IS NULL');
      },
    },
  ];

  for (const m of migrations) {
    if (m.version > current) {
      log.info(`[db] applying migration v${m.version}`);
      d.exec('BEGIN');
      try {
        if (typeof m.up === 'function') m.up(d);
        else d.exec(m.up);
        d.run('INSERT INTO schema_version (version) VALUES (?)', [m.version]);
        d.exec('COMMIT');
      } catch (e) {
        d.exec('ROLLBACK');
        throw e;
      }
      _dirty = true;
    }
  }
}

// ---- Project queries ----

export interface ProjectRow {
  id: string;
  cwd: string;
  user_name: string | null;
  color: string | null;
  emoji: string | null;
  state: string;
  archived: number;
  last_activity_ts: number | null;
  created_at: number;
  cost_all_time_micros: number;
  cost_24h_micros: number;
  session_count: number;
  last_session_preview: string | null;
}

export function listProjects(): ProjectRow[] {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  return db()
    .prepare(
      `
      SELECT
        p.id,
        p.cwd,
        p.user_name,
        p.color,
        p.emoji,
        p.state,
        p.archived,
        p.last_activity_ts,
        p.created_at,
        COALESCE((SELECT SUM(cost_usd_micros) FROM usage_events u WHERE u.project_id = p.id AND u.source = 'live'), 0)
          + COALESCE((SELECT SUM(cost_usd_micros) FROM usage_rollup r WHERE r.project_id = p.id AND r.source = 'live'), 0) AS cost_all_time_micros,
        COALESCE((SELECT SUM(cost_usd_micros) FROM usage_events u WHERE u.project_id = p.id AND u.source = 'live' AND u.ts >= ?), 0) AS cost_24h_micros,
        COALESCE((SELECT COUNT(*) FROM sessions s WHERE s.project_id = p.id), 0) AS session_count,
        (SELECT last_message_preview
           FROM sessions s
          WHERE s.project_id = p.id
          ORDER BY COALESCE(s.ended_at, s.started_at, 0) DESC
          LIMIT 1) AS last_session_preview
      FROM projects p
      WHERE p.archived = 0
      ORDER BY COALESCE(p.last_activity_ts, p.created_at) DESC
    `
    )
    .all<ProjectRow>(dayAgo);
}

export function upsertProject(args: {
  id: string;
  cwd: string;
  lastActivityTs: number | null;
  createdAt: number;
}) {
  db()
    .prepare(
      `
      INSERT INTO projects (id, cwd, last_activity_ts, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        last_activity_ts = COALESCE(MAX(projects.last_activity_ts, excluded.last_activity_ts), excluded.last_activity_ts),
        cwd = excluded.cwd
    `
    )
    .run(args.id, args.cwd, args.lastActivityTs, args.createdAt);
}

export function setProjectName(id: string, name: string | null) {
  db().prepare('UPDATE projects SET user_name = ? WHERE id = ?').run(name, id);
}

export function setProjectVisuals(id: string, color: string | null, emoji: string | null) {
  db().prepare('UPDATE projects SET color = ?, emoji = ? WHERE id = ?').run(color, emoji, id);
}

export function setProjectArchived(id: string, archived: boolean) {
  db().prepare('UPDATE projects SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id);
}

export function setProjectState(id: string, state: string) {
  db()
    .prepare('UPDATE projects SET state = ?, last_activity_ts = ? WHERE id = ?')
    .run(state, Date.now(), id);
}

// ---- Session queries ----

export interface SessionRow {
  id: string;
  project_id: string;
  jsonl_path: string;
  jsonl_mtime: number;
  jsonl_size: number;
  started_at: number | null;
  ended_at: number | null;
  message_count: number;
  last_message_preview: string | null;
  title: string | null;
  user_title: string | null;
  color: string | null;
  emoji: string | null;
  state: string;
  archived: number;
  pending_user_text: string | null;
  sleeping_since: number | null;
  /**
   * Wall-clock epoch (ms) at which a `sleeping-tool` session should
   * resume. Set by `WaitForTime` (and any future persistent-wait tool)
   * via `setSessionWakeAt`; cleared on resume / archive / cancel. NULL
   * for sessions that aren't currently sleeping.
   */
  wake_at_ts: number | null;
  /**
   * Per-session unsent-draft text. The message the user has typed
   * into the composer but hasn't submitted yet. Persisted via
   * `setSessionDraft` (debounced ~500 ms). Cleared on successful
   * send. NULL = no draft. Distinct from `pending_user_text`, which
   * is a message the user already submitted that's queued for budget
   * rollover. See migration v8 for the full design rationale.
   */
  draft_text: string | null;
  /** API key this session uses; null = inherits the current default key. */
  api_key_id: string | null;
  /**
   * Force-continue mode. 1 = the budget governor's hourly pause is
   * auto-bypassed for this session (precheck allows every call; the
   * resume sweep wakes it even with an exhausted bucket). Spend is still
   * recorded — only the gate changes. 0 = normal. Toggled via right-click.
   */
  force_continue: number;
  /**
   * WaitForCondition state (JSON) or NULL. When set, a sleeping session runs a
   * check command on each wake (no AI) and resumes only when it passes or the
   * deadline is hit. Shape:
   * {command, intervalMs, deadlineTs, cwd, shell, successCodes}. Persisted so
   * the wait survives app restart (the governor sweep reads it from the DB).
   */
  wait_condition: string | null;
}

/** Parsed WaitForCondition state stored in `sessions.wait_condition`. */
export interface WaitConditionState {
  command: string;
  intervalMs: number;
  /** Absolute epoch ms after which we stop waiting and resume the AI. */
  deadlineTs: number;
  cwd: string;
  shell: 'powershell' | 'bash';
  successCodes: number[];
  /**
   * How many consecutive times the check command failed to LAUNCH (couldn't
   * spawn / timed out). After a few, the wake path gives up and surfaces the
   * broken check to the user instead of re-sleeping forever. Optional for
   * backward compat with rows written before this field existed.
   */
  launchFailures?: number;
}

export interface SessionFullRow extends SessionRow {
  cwd: string | null;
  cost_all_time_micros: number;
  cost_24h_micros: number;
}

export function upsertSession(s: {
  id: string;
  projectId: string;
  jsonlPath: string;
  jsonlMtime: number;
  jsonlSize: number;
  startedAt: number | null;
  endedAt: number | null;
  messageCount: number;
  lastMessagePreview: string | null;
  title?: string | null;
}) {
  db()
    .prepare(
      `
      INSERT INTO sessions
        (id, project_id, jsonl_path, jsonl_mtime, jsonl_size, started_at, ended_at, message_count, last_message_preview, title)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        jsonl_path = excluded.jsonl_path,
        jsonl_mtime = excluded.jsonl_mtime,
        jsonl_size = excluded.jsonl_size,
        started_at = COALESCE(sessions.started_at, excluded.started_at),
        ended_at = excluded.ended_at,
        message_count = excluded.message_count,
        last_message_preview = excluded.last_message_preview,
        title = COALESCE(sessions.title, excluded.title)
    `
    )
    .run(
      s.id,
      s.projectId,
      s.jsonlPath,
      s.jsonlMtime,
      s.jsonlSize,
      s.startedAt,
      s.endedAt,
      s.messageCount,
      s.lastMessagePreview,
      s.title ?? null
    );
}

export function setSessionTitle(id: string, title: string | null) {
  db().prepare('UPDATE sessions SET title = ? WHERE id = ?').run(title, id);
}

export function setSessionUserTitle(id: string, userTitle: string | null) {
  db().prepare('UPDATE sessions SET user_title = ? WHERE id = ?').run(userTitle, id);
}

export function setSessionVisuals(id: string, color: string | null, emoji: string | null) {
  db().prepare('UPDATE sessions SET color = ?, emoji = ? WHERE id = ?').run(color, emoji, id);
}

/** Toggle force-continue mode for a session (budget pauses auto-bypassed). */
export function setSessionForceContinue(id: string, on: boolean) {
  db()
    .prepare('UPDATE sessions SET force_continue = ? WHERE id = ?')
    .run(on ? 1 : 0, id);
}

/** Read a session's force-continue flag. Missing row → false. */
export function getSessionForceContinue(id: string): boolean {
  const row = db()
    .prepare('SELECT force_continue FROM sessions WHERE id = ?')
    .get<{ force_continue: number }>(id);
  return (row?.force_continue ?? 0) === 1;
}

export function setSessionArchived(id: string, archived: boolean) {
  db().prepare('UPDATE sessions SET archived = ? WHERE id = ?').run(archived ? 1 : 0, id);
}

/**
 * Cheap "is this session archived" lookup. Used by the agent loop's
 * pre-flight guard (refuse to start a turn on an archived session) and
 * by the budget governor's resume sweep (refuse to wake an archived
 * sleeping-budget session). Both paths need this to be sync + fast so
 * the guard adds negligible latency to every turn start. Returns false
 * if the session row doesn't exist — letting the caller fall through to
 * its existing "no such session" handling rather than reporting a fake
 * archived=true.
 */
export function isSessionArchived(id: string): boolean {
  const r = db()
    .prepare('SELECT archived FROM sessions WHERE id = ?')
    .get<{ archived: number | null }>(id);
  return !!r && r.archived === 1;
}

/**
 * One-time cleanup that runs at app startup AFTER `resetStaleRunningSessions`.
 *
 * Background: until this commit, archiving a session was a pure
 * "hide from sidebar" flag — it did NOT stop a running turn, did NOT
 * prevent the resume sweep from waking a sleeping-budget archived
 * session, and did NOT prevent new turns from starting. As a result
 * an existing install can have archived rows that are still in
 * `running`, `waiting-on-system`, `waiting-on-user`, or
 * `sleeping-budget` state — the agent that owned that state is dead
 * (we just restarted), but the row says "still active".
 *
 * Going forward, the `sessions:archive` IPC handler cancels and idles
 * on the way in, so new archives are clean. This sweep handles the
 * legacy population.
 *
 * Behavior:
 *   • Any archived session in a non-terminal state is reset to `idle`.
 *   • Their `pending_user_text` is cleared so the resume sweep can't
 *     pick them back up (defense-in-depth — `resumeSweep` also now
 *     filters out archived rows, but clearing the pending text means
 *     even if a future code path forgets that filter the message can
 *     never auto-fire).
 *   • Terminal states (`idle`, `error`) are left untouched — those
 *     are already not running and the user might want to see the
 *     `error` rationale for an archived session post-mortem.
 *
 * Returns the count of rows touched so the caller can log it.
 */
export function resetArchivedRunningSessions(): number {
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS n
         FROM sessions
        WHERE archived = 1
          AND state IN ('running', 'waiting-on-system', 'waiting-on-user', 'sleeping-budget', 'sleeping-tool')`
    )
    .get<{ n: number }>();
  const n = row?.n ?? 0;
  if (n > 0) {
    db()
      .prepare(
        `UPDATE sessions
            SET state = 'idle',
                pending_user_text = NULL,
                sleeping_since = NULL,
                wake_at_ts = NULL
          WHERE archived = 1
            AND state IN ('running', 'waiting-on-system', 'waiting-on-user', 'sleeping-budget', 'sleeping-tool')`
      )
      .run();
  }
  return n;
}

/**
 * Permanently remove a session row from the database. Used by the
 * sidebar's "Delete from disk" action together with an `unlink` of
 * the JSONL on the filesystem.
 *
 * Cascades to dependent tables so we don't leave dangling cost /
 * audit rows referencing a session that no longer exists. We
 * deliberately DELETE rather than mark soft-deleted because the user
 * asked for "permanently delete (including on disk)" — they want it
 * gone, not hidden.
 *
 * Re-import safety: if the user later re-runs the Claude import scan
 * and the source JSONL has been deleted, the session won't come back.
 * If the source JSONL still exists (e.g. they only deleted the Guy
 * copy), it WILL be re-imported. The caller is responsible for
 * deleting the source JSONL too if the user wants permanent removal.
 */
export function deleteSession(id: string): void {
  const d = db();
  // Best-effort cascade. We don't fail if a table doesn't exist (some
  // schema versions don't have all of them).
  for (const sql of [
    'DELETE FROM usage_events WHERE session_id = ?',
    // Rolled-up history for the same session, or its cost would linger after
    // the session is gone.
    'DELETE FROM usage_rollup WHERE session_id = ?',
    'DELETE FROM audit_events WHERE session_id = ?',
    // A2A rooms (v18): the session's own identity and its room state. The
    // A2A node also leaves the rooms at the relay and clears the keys from
    // secret storage when it is running (a2a/index.ts a2aSessionDeleted).
    'DELETE FROM a2a_session_identities WHERE session_id = ?',
    'DELETE FROM a2a_rooms WHERE session_id = ?',
    'DELETE FROM a2a_room_members WHERE session_id = ?',
    'DELETE FROM a2a_room_messages WHERE session_id = ?',
    'DELETE FROM a2a_room_invites WHERE session_id = ?',
    'DELETE FROM sessions WHERE id = ?',
  ]) {
    try {
      d.prepare(sql).run(id);
    } catch (e) {
      // Log but continue — partial cleanup is better than refusing.
      log.warn(`[db] deleteSession step failed: ${sql} → ${(e as Error).message}`);
    }
  }
}

export function setSessionState(id: string, state: string) {
  db()
    .prepare('UPDATE sessions SET state = ? WHERE id = ?')
    .run(state, id);
}

/**
 * On app startup, any session whose persisted `state` is `running` is
 * stale — it died mid-API-call (or mid-stream), and there's no clean way
 * to resume from an interrupted streaming response. Idle it so the sidebar
 * doesn't show a ghost-running session.
 *
 * `waiting-on-system` is handled SEPARATELY (see resumeWaitingOnSystemSessions
 * in agent.ts): a session parked in WaitForFile/WaitForProcess/WaitForHttp
 * when the app died CAN be resumed — the conversation is intact in the JSONL,
 * and re-entering the turn re-issues the wait (sanitizeMessages synthesizes a
 * placeholder result for the interrupted tool call). Idling it instead — as
 * this function used to — was the bug where a WaitForFile session came back
 * idle after a restart.
 *
 * Returns the number of rows updated so the caller can log it.
 *
 * Deliberately NOT reset:
 *   - `waiting-on-system`— resumed by resumeWaitingOnSystemSessions instead.
 *   - `waiting-on-user`  — model genuinely asked a question; user can answer.
 *   - `sleeping-budget`  — budget governor owns this state; resume sweep handles it.
 *   - `sleeping-tool`    — wake_at_ts is durable; the wakeSleepingTool sweep
 *                          (or the in-process timer if it survived) will
 *                          resume the session when its moment is reached.
 *   - `error`            — preserve so the user sees what happened.
 *   - `idle`             — already correct.
 */
export function resetStaleRunningSessions(): number {
  // SELECT count first since sql.js's run() is void (unlike better-sqlite3
  // which returns a `changes` field). Two-query cost is negligible — this
  // runs once on startup.
  const row = db()
    .prepare(
      `SELECT COUNT(*) AS n
         FROM sessions
        WHERE state = 'running'`
    )
    .get<{ n: number }>();
  const n = row?.n ?? 0;
  if (n > 0) {
    db()
      .prepare(
        `UPDATE sessions
           SET state = 'idle'
         WHERE state = 'running'`
      )
      .run();
  }
  return n;
}

/**
 * List non-archived sessions parked in `waiting-on-system` (a
 * WaitForFile/WaitForProcess/WaitForHttp poll). Used at startup to resume
 * them — the in-process poll loop didn't survive the restart, but the turn
 * can be re-entered to re-issue the wait.
 */
export function listWaitingOnSystemSessions(): {
  id: string;
  project_id: string;
  cwd: string | null;
  jsonl_path: string;
}[] {
  return db()
    .prepare(
      `SELECT s.id, s.project_id, p.cwd AS cwd, s.jsonl_path
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id
        WHERE s.state = 'waiting-on-system'
          AND (s.archived = 0 OR s.archived IS NULL)`
    )
    .all<{ id: string; project_id: string; cwd: string | null; jsonl_path: string }>();
}

/**
 * Persist the user message that was about to be sent when the budget governor
 * paused the session. The resume sweep reads this back to auto-resume.
 * Setting `null` clears it (e.g. when a session resumes successfully).
 */
export function setSessionPending(
  id: string,
  pendingUserText: string | null,
  sleepingSince: number | null
) {
  db()
    .prepare(
      'UPDATE sessions SET pending_user_text = ?, sleeping_since = ? WHERE id = ?'
    )
    .run(pendingUserText, sleepingSince, id);
}

export function getSessionPending(
  id: string
): { pending_user_text: string | null; sleeping_since: number | null } | undefined {
  return db()
    .prepare(
      'SELECT pending_user_text, sleeping_since FROM sessions WHERE id = ?'
    )
    .get<{ pending_user_text: string | null; sleeping_since: number | null }>(id);
}

/**
 * Persist (or clear) the WaitForCondition state for a session. Pass null to
 * clear (condition met, timed out, cancelled, or archived). Stored as JSON so
 * the wake path / governor sweep can read it back after a restart.
 */
export function setSessionWaitCondition(id: string, state: WaitConditionState | null) {
  db()
    .prepare('UPDATE sessions SET wait_condition = ? WHERE id = ?')
    .run(state ? JSON.stringify(state) : null, id);
}

/** Read + parse a session's WaitForCondition state, or null if none/invalid. */
export function getSessionWaitCondition(id: string): WaitConditionState | null {
  const row = db()
    .prepare('SELECT wait_condition FROM sessions WHERE id = ?')
    .get<{ wait_condition: string | null }>(id);
  if (!row?.wait_condition) return null;
  try {
    const s = JSON.parse(row.wait_condition);
    if (s && typeof s.command === 'string' && typeof s.deadlineTs === 'number') {
      return s as WaitConditionState;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Persist (or clear) a session's WaitForA2A state (`sessions.wait_a2a`,
 * migration v15). Same lifecycle as wait_condition: set by the tool, read by
 * the wake path and the push path, cleared on wake, cancel or a new user turn.
 */
export function setSessionWaitA2A(id: string, state: WaitA2AState | null) {
  db()
    .prepare('UPDATE sessions SET wait_a2a = ? WHERE id = ?')
    .run(state ? JSON.stringify(state) : null, id);
}

/** Read + parse a session's WaitForA2A state, or null if none/invalid. */
export function getSessionWaitA2A(id: string): WaitA2AState | null {
  const row = db()
    .prepare('SELECT wait_a2a FROM sessions WHERE id = ?')
    .get<{ wait_a2a: string | null }>(id);
  if (!row?.wait_a2a) return null;
  try {
    const s = JSON.parse(row.wait_a2a);
    return s && typeof s.deadlineTs === 'number' ? (s as WaitA2AState) : null;
  } catch {
    return null;
  }
}

/** Every session currently holding a WaitForA2A, for the push wake path. */
export function listSessionsWaitingA2A(): Array<{ id: string; wait_a2a: string }> {
  return db()
    .prepare("SELECT id, wait_a2a FROM sessions WHERE wait_a2a IS NOT NULL AND wait_a2a != '' AND archived = 0")
    .all<{ id: string; wait_a2a: string }>();
}

/**
 * Write (or clear) the wall-clock wake time for a `sleeping-tool` session.
 * Pass null to clear when the session is resumed, archived, or cancelled.
 *
 * Doesn't write `state` — the caller is responsible for transitioning
 * the session into / out of `sleeping-tool`. Splitting these
 * responsibilities lets us update the state and wake_at_ts in the
 * appropriate order from the agent loop (state first so the renderer's
 * state-changed broadcast fires, then wake_at_ts so it's already
 * present by the time the sweep first scans).
 */
export function setSessionWakeAt(id: string, wakeAtTs: number | null): void {
  db()
    .prepare('UPDATE sessions SET wake_at_ts = ? WHERE id = ?')
    .run(wakeAtTs, id);
}

/**
 * Persist (or clear) a session's draft text. Called from the
 * `sessions:setDraft` IPC handler, which is in turn invoked by the
 * Composer's debounced-write effect. Pass `null` (or empty string,
 * normalized to NULL by the caller) to clear the draft — happens on
 * successful send so the next session-load doesn't rehydrate stale text.
 *
 * Cheap UPDATE keyed by the primary key. We do NOT broadcast a
 * state-change event for draft writes — drafts are renderer-owned
 * UI state that just happens to be durable, not state any other
 * subsystem cares about. The next `refreshSessions()` call will
 * see the new value naturally.
 */
export function setSessionDraft(id: string, draft: string | null): void {
  db()
    .prepare('UPDATE sessions SET draft_text = ? WHERE id = ?')
    .run(draft, id);
}

/**
 * Look up a sleeping-tool session's wake_at_ts. Returns null both when
 * the row doesn't exist and when wake_at_ts is unset — callers should
 * already know the session id is valid in their context, so we don't
 * distinguish (yet).
 */
export function getSessionWakeAt(id: string): number | null {
  const r = db()
    .prepare('SELECT wake_at_ts FROM sessions WHERE id = ?')
    .get<{ wake_at_ts: number | null }>(id);
  return r?.wake_at_ts ?? null;
}

/**
 * All sessions currently in `sleeping-tool` state, returning enough
 * info for the resume sweep / startup catch-up to call `runUserTurn`
 * for each. We deliberately INCLUDE archived rows here so the sweep
 * can log/skip them explicitly (the archived guard in the sweep
 * filters them out); the alternative of filtering at the SQL layer
 * would hide the existence of archived sleepers from the log entirely.
 */
export function listSleepingToolSessions(): Array<{
  id: string;
  project_id: string;
  cwd: string | null;
  jsonl_path: string;
  api_key_id: string | null;
  archived: number;
  wake_at_ts: number | null;
}> {
  return db()
    .prepare(
      `SELECT s.id, s.project_id, p.cwd AS cwd, s.jsonl_path,
              s.api_key_id, s.archived, s.wake_at_ts
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id
        WHERE s.state = 'sleeping-tool'`
    )
    .all<{
      id: string;
      project_id: string;
      cwd: string | null;
      jsonl_path: string;
      api_key_id: string | null;
      archived: number;
      wake_at_ts: number | null;
    }>();
}

/** All sessions currently in a given state. Used by the budget resume sweep. */
export function listSessionsByState(state: string): {
  id: string;
  project_id: string;
  pending_user_text: string | null;
  sleeping_since: number | null;
  cwd: string | null;
  jsonl_path: string;
  api_key_id: string | null;
  archived: number;
  force_continue: number;
}[] {
  return db()
    .prepare(
      `SELECT s.id, s.project_id, s.pending_user_text, s.sleeping_since,
              p.cwd AS cwd, s.jsonl_path, s.api_key_id, s.archived,
              s.force_continue
         FROM sessions s
         LEFT JOIN projects p ON p.id = s.project_id
        WHERE s.state = ?`
    )
    .all<{
      id: string;
      project_id: string;
      pending_user_text: string | null;
      sleeping_since: number | null;
      cwd: string | null;
      jsonl_path: string;
      api_key_id: string | null;
      archived: number;
      force_continue: number;
    }>(state);
}

export function listSessionsForProject(projectId: string): SessionRow[] {
  return db()
    .prepare(
      `SELECT * FROM sessions WHERE project_id = ? ORDER BY COALESCE(ended_at, started_at, 0) DESC`
    )
    .all<SessionRow>(projectId);
}

/** Flat session list for the sidebar, with cost and cwd joined in. */
export function listSessionsAll(): SessionFullRow[] {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  return db()
    .prepare(
      `
      SELECT
        s.id,
        s.project_id,
        s.jsonl_path,
        s.jsonl_mtime,
        s.jsonl_size,
        s.started_at,
        s.ended_at,
        s.message_count,
        s.last_message_preview,
        s.title,
        s.user_title,
        s.color,
        s.emoji,
        s.state,
        s.archived,
        s.pending_user_text,
        s.sleeping_since,
        s.wake_at_ts,
        s.draft_text,
        s.api_key_id,
        s.force_continue,
        p.cwd AS cwd,
        COALESCE(c.total, 0) AS cost_all_time_micros,
        COALESCE(c24.total, 0) AS cost_24h_micros
      FROM sessions s
      LEFT JOIN projects p ON p.id = s.project_id
      LEFT JOIN (
        -- All-time cost must include rolled-up history, or every session that
        -- predates the retention window would suddenly report less than it
        -- really cost. (24h cost below needs no union: the rollup only ever
        -- holds rows older than the detail window.)
        SELECT session_id, SUM(total) AS total FROM (
          SELECT session_id, SUM(cost_usd_micros) AS total FROM usage_events WHERE source = 'live' GROUP BY session_id
          UNION ALL
          SELECT session_id, SUM(cost_usd_micros) AS total FROM usage_rollup WHERE source = 'live' GROUP BY session_id
        ) GROUP BY session_id
      ) c ON c.session_id = s.id
      LEFT JOIN (
        SELECT session_id, SUM(cost_usd_micros) AS total FROM usage_events WHERE source = 'live' AND ts >= ? GROUP BY session_id
      ) c24 ON c24.session_id = s.id
      ORDER BY COALESCE(s.ended_at, s.started_at, 0) DESC
    `
    )
    .all<SessionFullRow>(dayAgo);
}

/**
 * One session by id, in the same shape as `listSessionsAll()`.
 *
 * PERFORMANCE: use this instead of `listSessionsAll().find(s => s.id === id)`.
 * That pattern was everywhere, and it is brutal on a real history:
 * listSessionsAll GROUP BYs the whole `usage_events` table (hundreds of
 * thousands of rows) twice and builds every session row, just to throw all but
 * one away - measured at ~400ms per call, on the main process, sometimes
 * per-turn. Here the cost columns are correlated subqueries restricted to the
 * single session, so they ride the (source, session_id) index instead of
 * scanning.
 */
export function getSessionById(id: string): SessionFullRow | undefined {
  const dayAgo = Date.now() - 24 * 60 * 60 * 1000;
  return db()
    .prepare(
      `
      SELECT
        s.id,
        s.project_id,
        s.jsonl_path,
        s.jsonl_mtime,
        s.jsonl_size,
        s.started_at,
        s.ended_at,
        s.message_count,
        s.last_message_preview,
        s.title,
        s.user_title,
        s.color,
        s.emoji,
        s.state,
        s.archived,
        s.pending_user_text,
        s.sleeping_since,
        s.wake_at_ts,
        s.draft_text,
        s.api_key_id,
        s.force_continue,
        p.cwd AS cwd,
        -- Includes rolled-up history (see listSessionsAll for why).
        COALESCE((
          SELECT SUM(cost_usd_micros) FROM usage_events
           WHERE source = 'live' AND session_id = s.id
        ), 0) + COALESCE((
          SELECT SUM(cost_usd_micros) FROM usage_rollup
           WHERE source = 'live' AND session_id = s.id
        ), 0) AS cost_all_time_micros,
        COALESCE((
          SELECT SUM(cost_usd_micros) FROM usage_events
           WHERE source = 'live' AND session_id = s.id AND ts >= ?
        ), 0) AS cost_24h_micros
      FROM sessions s
      LEFT JOIN projects p ON p.id = s.project_id
      WHERE s.id = ?
    `
    )
    .get<SessionFullRow>(dayAgo, id);
}

/**
 * Set a session's API key. Pass null to clear (session falls back to the
 * default key at agent-run time). Used by the right-click sidebar menu.
 */
export function setSessionApiKey(id: string, apiKeyId: string | null): void {
  db()
    .prepare('UPDATE sessions SET api_key_id = ? WHERE id = ?')
    .run(apiKeyId, id);
}

/** Look up a session's persisted api_key_id (null if unset). */
export function getSessionApiKey(id: string): string | null {
  const r = db()
    .prepare('SELECT api_key_id FROM sessions WHERE id = ?')
    .get<{ api_key_id: string | null }>(id);
  return r?.api_key_id ?? null;
}

/**
 * List every session row that has a known JSONL file. Used by the title
 * backfill pass to upgrade titles when a `custom-title` / `ai-title` event
 * is found that beats the current title.
 */
export function listSessionsForTitleBackfill(): {
  id: string;
  jsonl_path: string;
  title: string | null;
}[] {
  return db()
    .prepare(
      `SELECT id, jsonl_path, title FROM sessions WHERE jsonl_path IS NOT NULL AND jsonl_path != ''`
    )
    .all<{ id: string; jsonl_path: string; title: string | null }>();
}

export function listSessionsMissingTitle(): { id: string; jsonl_path: string }[] {
  return db()
    .prepare(
      `SELECT id, jsonl_path FROM sessions WHERE (title IS NULL OR title = '') AND archived = 0`
    )
    .all<{ id: string; jsonl_path: string }>();
}

// ---- Usage events ----

export function insertUsageEvent(u: {
  ts: number;
  projectId: string;
  sessionId: string;
  turnId: string | null;
  model: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWrite5mTokens: number;
  cacheWrite1hTokens: number;
  outputTokens: number;
  costUsdMicros: number;
  source: 'imported' | 'live';
  /** API key responsible for the spend. Null for legacy imports. */
  apiKeyId?: string | null;
}) {
  try {
    db()
      .prepare(
        `
        INSERT INTO usage_events
          (ts, project_id, session_id, turn_id, model,
           input_tokens, cache_read_tokens, cache_write_5m_tokens, cache_write_1h_tokens, output_tokens,
           cost_usd_micros, source, api_key_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `
      )
      .run(
        u.ts,
        u.projectId,
        u.sessionId,
        u.turnId,
        u.model,
        u.inputTokens,
        u.cacheReadTokens,
        u.cacheWrite5mTokens,
        u.cacheWrite1hTokens,
        u.outputTokens,
        u.costUsdMicros,
        u.source,
        u.apiKeyId ?? null
      );
  } catch (e: unknown) {
    // Unique constraint on (session_id, turn_id) — already imported, ignore
    const msg = (e as { message?: string })?.message ?? '';
    if (msg.includes('UNIQUE') || msg.includes('constraint')) return;
    throw e;
  }
  // Live turns: bump the session's `ended_at` to this usage event's
  // timestamp so the sidebar's "Today / Yesterday / N days ago" group
  // tracks the most recent activity instead of the timestamp the import
  // pass first wrote. Without this, a session worked on today but
  // imported 2 days ago stays under "2 days ago" until the next full
  // import scan — which is the bug the user reported with the
  // BALD/MARVIN session. We only do this for live sources because
  // imported events already carry the right timestamps via upsertSession.
  if (u.source === 'live') {
    try {
      db()
        .prepare(
          `UPDATE sessions
             SET ended_at = ?,
                 started_at = COALESCE(started_at, ?)
           WHERE id = ?`
        )
        .run(u.ts, u.ts, u.sessionId);
      // Mirror the activity to the parent project so its
      // last_activity_ts is fresh too — keeps project ordering and
      // the "Today's spend" aggregates aligned.
      db()
        .prepare(
          `UPDATE projects SET last_activity_ts = ? WHERE id = ?`
        )
        .run(u.ts, u.projectId);
    } catch (e: unknown) {
      // Best-effort. Don't fail the usage write if the timestamp
      // update doesn't take (e.g. session row missing for some
      // edge-case scenario).
      log.warn(
        `[db] insertUsageEvent: failed to bump session.ended_at for ${u.sessionId}: ${(e as Error).message}`
      );
    }
  }
  // Cost accounting is too important to lose 5 seconds of data on crash. The
  // imported source already had a flush surge during bulk import, but for
  // 'live' events this is one DB write every ~30 seconds (per model call) —
  // cheap relative to the value of accurate budget tracking across restarts.
  if (u.source === 'live') flushNow();
}

// ---- Imported files tracking ----

export function getImportedFile(
  path: string
): { size: number; mtime: number; last_byte_offset: number } | undefined {
  return db()
    .prepare('SELECT size, mtime, last_byte_offset FROM imported_files WHERE path = ?')
    .get<{ size: number; mtime: number; last_byte_offset: number }>(path);
}

export function setImportedFile(args: {
  path: string;
  size: number;
  mtime: number;
  lastByteOffset: number;
}) {
  db()
    .prepare(
      `
      INSERT INTO imported_files (path, size, mtime, last_byte_offset, imported_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(path) DO UPDATE SET
        size = excluded.size,
        mtime = excluded.mtime,
        last_byte_offset = excluded.last_byte_offset,
        imported_at = excluded.imported_at
    `
    )
    .run(args.path, args.size, args.mtime, args.lastByteOffset, Date.now());
}

// ---- Settings ----

export function getSetting(key: string): string | null {
  const r = db()
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get<{ value: string }>(key);
  return r?.value ?? null;
}

export function setSetting(key: string, value: string) {
  db()
    .prepare(
      `INSERT INTO settings (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`
    )
    .run(key, value);
}

export function listSettings(): { key: string; value: string }[] {
  return db()
    .prepare('SELECT key, value FROM settings ORDER BY key')
    .all<{ key: string; value: string }>();
}

// ---- Audit events ----

export interface AuditEventRow {
  id: number;
  ts: number;
  project_id: string;
  session_id: string | null;
  tool: string;
  input_json: string | null;
  output_ref: string | null;
  status: string;
  duration_ms: number | null;
}

export function insertAuditEvent(args: {
  ts: number;
  projectId: string;
  sessionId: string | null;
  tool: string;
  inputJson: string | null;
  outputRef: string | null;
  status: 'ok' | 'error' | 'wait';
  durationMs: number | null;
}) {
  db()
    .prepare(
      `INSERT INTO audit_events
        (ts, project_id, session_id, tool, input_json, output_ref, status, duration_ms)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      args.ts,
      args.projectId,
      args.sessionId,
      args.tool,
      args.inputJson,
      args.outputRef,
      args.status,
      args.durationMs
    );
}

// ---- API keys ----
//
// Each API key is a separate row. One row is marked is_default = 1 — that's
// the key new sessions get assigned to. Sessions can override their
// api_key_id via the right-click menu. Budget queries optionally filter by
// api_key_id so each key has independent governor accounting.

export interface ApiKeyRow {
  id: string;
  name: string;
  cipher_b64: string;
  daily_budget_usd: number | null;
  per_turn_cap_usd: number | null;
  is_default: number;
  created_at: number;
  /**
   * Signed carry-over from past hours, in USD micros. Positive = unused
   * budget that rolls forward; negative = overspend that subtracts from
   * future hours. Updated atomically by `settleApiKeyAdjustment` on the
   * first budget read in any new hour.
   */
  adjustment_micros: number;
  /**
   * Start-of-hour (ms, local-clock-aligned) that `adjustment_micros` is
   * "as of". Zero means uninitialized — the next settle call anchors it
   * to the current hour with a zero adjustment (clean slate).
   */
  adjustment_hour_ts: number;
  /**
   * Start of the daily active-hours window (hour-of-day 0..23, local
   * clock). The budget's per-active-hour slice is `daily / N` where N
   * is the count of active hours; outside the window the slice is 0
   * (but the carry-over adjustment still flows through, so banked
   * underspend remains usable). `active_hour_start == active_hour_end`
   * (including the 0/0 default) means "all 24 hours active" —
   * identical to v0.1.3 and earlier behavior.
   */
  active_hour_start: number;
  /**
   * End of the daily active-hours window (hour-of-day 0..23, local
   * clock). Half-open: hour == active_hour_end is the FIRST inactive
   * hour. When `active_hour_end < active_hour_start` the window wraps
   * across midnight (e.g., 22..6 = 10pm-6am).
   */
  active_hour_end: number;
}

/**
 * Column list used by every api_keys SELECT. Centralized so adding a
 * new column doesn't require touching five copies of the query string.
 */
const API_KEY_COLS =
  'id, name, cipher_b64, daily_budget_usd, per_turn_cap_usd, is_default, created_at, adjustment_micros, adjustment_hour_ts, active_hour_start, active_hour_end';

/** All keys, default first. The full set including cipher_b64. */
export function listApiKeysFull(): ApiKeyRow[] {
  return db()
    .prepare(
      `SELECT ${API_KEY_COLS}
         FROM api_keys
        ORDER BY is_default DESC, created_at ASC`
    )
    .all<ApiKeyRow>();
}

/** Look up a single key by id. */
export function getApiKeyRow(id: string): ApiKeyRow | undefined {
  return db()
    .prepare(`SELECT ${API_KEY_COLS} FROM api_keys WHERE id = ?`)
    .get<ApiKeyRow>(id);
}

/** Current default key, or undefined if no keys are configured. */
export function getDefaultApiKeyRow(): ApiKeyRow | undefined {
  // Prefer is_default=1, but if nothing is flagged (e.g. immediately after
  // deleting the default), fall back to the earliest-created row so the
  // app still has a working key.
  return (
    db()
      .prepare(
        `SELECT ${API_KEY_COLS} FROM api_keys WHERE is_default = 1 LIMIT 1`
      )
      .get<ApiKeyRow>() ??
    db()
      .prepare(
        `SELECT ${API_KEY_COLS} FROM api_keys ORDER BY created_at ASC LIMIT 1`
      )
      .get<ApiKeyRow>()
  );
}

/**
 * Persist a settled adjustment for a specific key. Called after the
 * settle-on-read step walks the previous-hour spend into a new
 * `(adjustment_micros, adjustment_hour_ts)` pair. Idempotent: re-running
 * with the same args is a no-op.
 */
export function setApiKeyBudgetAdjustment(
  id: string,
  adjustmentMicros: number,
  adjustmentHourTs: number
): void {
  db()
    .prepare(
      `UPDATE api_keys SET adjustment_micros = ?, adjustment_hour_ts = ? WHERE id = ?`
    )
    .run(Math.round(adjustmentMicros), Math.round(adjustmentHourTs), id);
}

/**
 * Zero out the carry-over adjustment for a key and re-anchor to the
 * current hour. Wired to the Settings "Reset overages/underages" button.
 * Spend history in `usage_events` is left untouched — only the
 * accumulated carry-over is cleared.
 */
export function resetApiKeyBudgetAdjustment(id: string, nowHourTs: number): void {
  db()
    .prepare(
      `UPDATE api_keys SET adjustment_micros = 0, adjustment_hour_ts = ? WHERE id = ?`
    )
    .run(Math.round(nowHourTs), id);
}

// ---- Plans (dynamic, persistent) ---------------------------------------

/**
 * One step within a plan. `id` is stable so step status survives a
 * `Plan{action: update}` call that replaces the steps wholesale —
 * matched by id, status preserved when text changed.
 */
export interface PlanStep {
  id: string;
  text: string;
  status: 'pending' | 'in_progress' | 'completed' | 'cancelled';
  notes?: string;
}

export type PlanState = 'active' | 'completed' | 'abandoned';

export interface PlanRow {
  id: string;
  session_id: string;
  title: string;
  state: PlanState;
  steps: PlanStep[];
  outcome_summary: string | null;
  created_at: number;
  updated_at: number;
}

interface RawPlanRow {
  id: string;
  session_id: string;
  title: string;
  state: PlanState;
  steps_json: string;
  outcome_summary: string | null;
  created_at: number;
  updated_at: number;
}

function parsePlanRow(r: RawPlanRow): PlanRow {
  let steps: PlanStep[] = [];
  try {
    const parsed = JSON.parse(r.steps_json);
    if (Array.isArray(parsed)) steps = parsed.filter((s) => s && typeof s.id === 'string');
  } catch {
    // Corrupted JSON — log and treat as empty plan rather than throw.
    // Worst case the model re-issues a Plan{update} and we recover.
    log.warn(`[db] plan ${r.id} has invalid steps_json; treating as empty`);
  }
  return {
    id: r.id,
    session_id: r.session_id,
    title: r.title,
    state: r.state,
    steps,
    outcome_summary: r.outcome_summary,
    created_at: r.created_at,
    updated_at: r.updated_at,
  };
}

const PLAN_COLS =
  'id, session_id, title, state, steps_json, outcome_summary, created_at, updated_at';

/** Active plan for a session, or null. */
export function getActivePlan(sessionId: string): PlanRow | null {
  const row = db()
    .prepare(
      `SELECT ${PLAN_COLS} FROM plans WHERE session_id = ? AND state = 'active' LIMIT 1`
    )
    .get<RawPlanRow>(sessionId);
  return row ? parsePlanRow(row) : null;
}

/** All plans for a session, newest first. */
export function listPlansForSession(sessionId: string): PlanRow[] {
  const rows = db()
    .prepare(
      `SELECT ${PLAN_COLS} FROM plans WHERE session_id = ? ORDER BY created_at DESC`
    )
    .all<RawPlanRow>(sessionId);
  return rows.map(parsePlanRow);
}

/** Insert a brand-new plan in 'active' state. */
export function createPlan(args: {
  id: string;
  sessionId: string;
  title: string;
  steps: PlanStep[];
  ts: number;
}): void {
  db()
    .prepare(
      `INSERT INTO plans (id, session_id, title, state, steps_json, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?)`
    )
    .run(
      args.id,
      args.sessionId,
      args.title,
      JSON.stringify(args.steps),
      args.ts,
      args.ts
    );
}

/** Replace the steps of an existing plan (any state). */
export function updatePlanSteps(args: {
  id: string;
  steps: PlanStep[];
  ts: number;
}): void {
  db()
    .prepare(`UPDATE plans SET steps_json = ?, updated_at = ? WHERE id = ?`)
    .run(JSON.stringify(args.steps), args.ts, args.id);
}

/**
 * Transition a plan to a terminal state with an optional outcome
 * summary. Once a plan is `completed` or `abandoned` it cannot
 * transition again — calling this on a non-active plan is a no-op
 * with a warning.
 */
export function setPlanState(args: {
  id: string;
  state: 'completed' | 'abandoned';
  summary: string | null;
  ts: number;
}): void {
  db()
    .prepare(
      `UPDATE plans SET state = ?, outcome_summary = ?, updated_at = ? WHERE id = ? AND state = 'active'`
    )
    .run(args.state, args.summary, args.ts, args.id);
}

/** Insert a new active plan AFTER finalizing any existing active one. */
export function rotateActivePlan(args: {
  newId: string;
  sessionId: string;
  newTitle: string;
  newSteps: PlanStep[];
  previousOutcome: 'completed' | 'abandoned';
  previousSummary: string | null;
  ts: number;
}): void {
  // Finalize current active (if any), then insert new. Must be
  // atomic so the unique-active-per-session index never sees two
  // active rows.
  const d = db();
  d.exec('BEGIN');
  try {
    d.prepare(
      `UPDATE plans SET state = ?, outcome_summary = ?, updated_at = ? WHERE session_id = ? AND state = 'active'`
    ).run(args.previousOutcome, args.previousSummary, args.ts, args.sessionId);
    d.prepare(
      `INSERT INTO plans (id, session_id, title, state, steps_json, created_at, updated_at)
       VALUES (?, ?, ?, 'active', ?, ?, ?)`
    ).run(
      args.newId,
      args.sessionId,
      args.newTitle,
      JSON.stringify(args.newSteps),
      args.ts,
      args.ts
    );
    d.exec('COMMIT');
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

/** Insert a new API key row. */
export function insertApiKey(args: {
  id: string;
  name: string;
  cipherB64: string;
  dailyBudgetUsd: number | null;
  perTurnCapUsd: number | null;
  isDefault: boolean;
  createdAt: number;
  /**
   * Hour-of-day [0..23]. Default 0. With 0/0 the budget is spread
   * over all 24 hours; with start != end the budget redistributes
   * over the half-open window [start, end), wrapping midnight when
   * end < start.
   */
  activeHourStart?: number;
  activeHourEnd?: number;
}): void {
  db()
    .prepare(
      `INSERT INTO api_keys (id, name, cipher_b64, daily_budget_usd, per_turn_cap_usd, is_default, created_at, active_hour_start, active_hour_end)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      args.id,
      args.name,
      args.cipherB64,
      args.dailyBudgetUsd,
      args.perTurnCapUsd,
      args.isDefault ? 1 : 0,
      args.createdAt,
      clampActiveHour(args.activeHourStart),
      clampActiveHour(args.activeHourEnd)
    );
}

/**
 * Constrain a user-provided active-hour value to a valid integer in
 * [0..23]. Anything missing / non-finite / out of range falls back to
 * 0 (= the default, all-day if both ends are 0). Centralized so the
 * insert and update paths can't drift.
 */
function clampActiveHour(v: number | null | undefined): number {
  if (v == null || !Number.isFinite(v)) return 0;
  const n = Math.trunc(v);
  if (n < 0) return 0;
  if (n > 23) return 23;
  return n;
}

/**
 * Update mutable fields on a key row. Pass undefined to leave a field
 * untouched; null clears the field (only valid for budget columns).
 */
export function updateApiKey(
  id: string,
  patch: {
    name?: string;
    cipherB64?: string;
    dailyBudgetUsd?: number | null;
    perTurnCapUsd?: number | null;
    /**
     * Active-hours window. Undefined leaves the column untouched.
     * Both 0..23; equal values (including 0/0) = all-day.
     */
    activeHourStart?: number;
    activeHourEnd?: number;
  }
): void {
  const sets: string[] = [];
  const args: unknown[] = [];
  if (patch.name !== undefined) {
    sets.push('name = ?');
    args.push(patch.name);
  }
  if (patch.cipherB64 !== undefined) {
    sets.push('cipher_b64 = ?');
    args.push(patch.cipherB64);
  }
  if (patch.dailyBudgetUsd !== undefined) {
    sets.push('daily_budget_usd = ?');
    args.push(patch.dailyBudgetUsd);
  }
  if (patch.perTurnCapUsd !== undefined) {
    sets.push('per_turn_cap_usd = ?');
    args.push(patch.perTurnCapUsd);
  }
  if (patch.activeHourStart !== undefined) {
    sets.push('active_hour_start = ?');
    args.push(clampActiveHour(patch.activeHourStart));
  }
  if (patch.activeHourEnd !== undefined) {
    sets.push('active_hour_end = ?');
    args.push(clampActiveHour(patch.activeHourEnd));
  }
  if (sets.length === 0) return;
  args.push(id);
  db().prepare(`UPDATE api_keys SET ${sets.join(', ')} WHERE id = ?`).run(...args);
}

/**
 * Mark a specific key as default; clear is_default on every other row.
 * The caller is responsible for picking a sensible target — typically the
 * row the user just created or explicitly selected in Settings.
 */
export function setDefaultApiKey(id: string): void {
  const tx = db().transaction(() => {
    db().prepare(`UPDATE api_keys SET is_default = 0 WHERE is_default != 0`).run();
    db().prepare(`UPDATE api_keys SET is_default = 1 WHERE id = ?`).run(id);
    return undefined;
  });
  tx();
}

/**
 * Permanently delete an API key. Sessions that referenced it have their
 * api_key_id cleared (they fall back to the default at runtime). Usage
 * history is kept — deleting a key doesn't make its prior spend disappear
 * from the totals; the spend just becomes "unattributed" in per-key views.
 *
 * If the deleted key was the default and other keys exist, the most
 * recently created remaining key is promoted to default so the app
 * always has one.
 */
export function deleteApiKey(id: string): void {
  const tx = db().transaction(() => {
    const row = db()
      .prepare(`SELECT is_default FROM api_keys WHERE id = ?`)
      .get<{ is_default: number }>(id);
    if (!row) return undefined;
    db().prepare(`UPDATE sessions SET api_key_id = NULL WHERE api_key_id = ?`).run(id);
    // Keep historical usage_events for spend totals; null the api_key_id
    // so per-key views don't double-count under a still-existing key.
    db().prepare(`UPDATE usage_events SET api_key_id = NULL WHERE api_key_id = ?`).run(id);
    db().prepare(`DELETE FROM api_keys WHERE id = ?`).run(id);
    if (row.is_default) {
      const next = db()
        .prepare(`SELECT id FROM api_keys ORDER BY created_at DESC LIMIT 1`)
        .get<{ id: string }>();
      if (next) {
        db().prepare(`UPDATE api_keys SET is_default = 1 WHERE id = ?`).run(next.id);
      }
    }
    return undefined;
  });
  tx();
}

/** Count rows. Used by the legacy-migration "is this the first launch?" check. */
export function countApiKeys(): number {
  const r = db().prepare(`SELECT COUNT(*) AS n FROM api_keys`).get<{ n: number }>();
  return r?.n ?? 0;
}

export function listAuditEvents(opts: {
  sessionId?: string;
  limit?: number;
  beforeId?: number | null;
} = {}): AuditEventRow[] {
  const limit = Math.min(500, Math.max(1, opts.limit ?? 100));
  if (opts.sessionId) {
    if (opts.beforeId != null) {
      return db()
        .prepare(
          `SELECT * FROM audit_events WHERE session_id = ? AND id < ? ORDER BY id DESC LIMIT ?`
        )
        .all<AuditEventRow>(opts.sessionId, opts.beforeId, limit);
    }
    return db()
      .prepare(`SELECT * FROM audit_events WHERE session_id = ? ORDER BY id DESC LIMIT ?`)
      .all<AuditEventRow>(opts.sessionId, limit);
  }
  if (opts.beforeId != null) {
    return db()
      .prepare(`SELECT * FROM audit_events WHERE id < ? ORDER BY id DESC LIMIT ?`)
      .all<AuditEventRow>(opts.beforeId, limit);
  }
  return db()
    .prepare(`SELECT * FROM audit_events ORDER BY id DESC LIMIT ?`)
    .all<AuditEventRow>(limit);
}
