/**
 * Detect a stale MCP server, and say so in plain English.
 *
 * ⚠ WHY - a real incident. The plugin was uninstalled and reinstalled with
 * room support, but Claude Code spawns `mcp.js` ONCE PER SESSION at startup
 * and keeps that process for the life of the session. So every already-open
 * session carried on serving the old build. The symptom was baffling:
 * `a2a_peers` worked (it existed in the old build) while `a2a_room` came back
 * "unknown tool", with nothing anywhere saying "your server is out of date,
 * start a new session". It cost about half an hour of guessing.
 *
 * The running server knows when IT was built. The file it was loaded from
 * knows when the INSTALLED copy was built. If the file on disk is newer than
 * the process, this session is running superseded code.
 *
 * Deliberately a timestamp comparison rather than a version string: the
 * plugin version is hardcoded and rarely bumped, so it would not have caught
 * this. mtime changes on every reinstall.
 */
import { statSync } from 'node:fs';

/** When this process's own code was last written. Captured once at startup. */
let loadedAtMs: number | null = null;
let modulePath: string | null = null;

/**
 * Record the file this server was loaded from. Call once from the entry
 * point with `__filename`.
 */
export function recordServerBuild(file: string): void {
  modulePath = file;
  try {
    loadedAtMs = statSync(file).mtimeMs;
  } catch {
    loadedAtMs = null; // cannot stat: skip the check rather than guess
  }
}

/**
 * If the file on disk is newer than the running process, return a sentence
 * telling the user what to do. Otherwise null.
 *
 * A small tolerance avoids false alarms from filesystem timestamp
 * granularity and from the file being rewritten with identical content.
 */
export function staleServerWarning(nowMs = Date.now()): string | null {
  if (loadedAtMs === null || modulePath === null) return null;
  let onDisk: number;
  try {
    onDisk = statSync(modulePath).mtimeMs;
  } catch {
    return null; // the file has gone; nothing useful to say
  }
  const newerBy = onDisk - loadedAtMs;
  if (newerBy < 5000) return null;
  const mins = Math.round(newerBy / 60000);
  const when = mins < 1 ? 'moments ago' : mins < 60 ? `${mins} minutes ago` : `${Math.round(mins / 60)} hours ago`;
  return (
    `⚠ This session is running an OLD copy of the a2a-peer server. The plugin was reinstalled ` +
    `${when}, but Claude Code starts its MCP servers once per session, so this one is still the ` +
    `build from before. Newer tools will come back as "unknown tool". Start a NEW Claude Code ` +
    `session (or restart the app) to pick up the current plugin; nothing else needs doing.`
  );
}

/**
 * The message for an unknown tool. If the server is stale that is almost
 * certainly why, so say it here too - this is where the user actually looks.
 */
export function unknownToolMessage(name: string): string {
  const stale = staleServerWarning();
  const base = `error: unknown tool ${name}`;
  return stale ? `${base}\n\n${stale}` : base;
}
