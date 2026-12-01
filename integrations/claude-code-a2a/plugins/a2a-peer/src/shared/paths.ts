/**
 * Where the plugin keeps its state, and its version. Tiny on purpose: the
 * hook and MCP bundles import this without dragging in the daemon (sql.js,
 * the A2A server) - the hook runs on every prompt and must start fast.
 */
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Stamped by build.mjs from the Guy Code package.json, so the daemon, the
// MCP server and plugin.json always report the release they shipped in.
// Claude Code only hands users a new copy of a plugin when its version
// changes; a hardcoded string here is why updates used to need a manual
// cache copy. The fallback is for running the TypeScript unbuilt (tests).
declare const __PLUGIN_VERSION__: string | undefined;
export const PLUGIN_VERSION: string = typeof __PLUGIN_VERSION__ === 'string' ? __PLUGIN_VERSION__ : '0.0.0-dev';

/**
 * ${CLAUDE_PLUGIN_DATA} (Claude Code exports it to hooks and stdio MCP
 * servers), else the same directory Claude Code would use for
 * a2a-peer@ocient-agents, so the CLI run by hand finds the same daemon.
 */
export function dataDir(env: NodeJS.ProcessEnv = process.env): string {
  const d = env.CLAUDE_PLUGIN_DATA || join(env.HOME || env.USERPROFILE || '.', '.claude', 'plugins', 'data', 'a2a-peer-ocient-agents');
  mkdirSync(d, { recursive: true });
  return d;
}
