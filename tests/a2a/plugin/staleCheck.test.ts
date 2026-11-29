/**
 * A stale MCP server must say so.
 *
 * Real incident: the plugin was reinstalled with room support, but Claude
 * Code starts its MCP servers once per session and keeps them, so open
 * sessions carried on serving the old build. `a2a_peers` worked and
 * `a2a_room` came back "unknown tool", with nothing saying "your server is
 * out of date". About half an hour went into guessing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, utimesSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PLUGIN = join(__dirname, '..', '..', '..', 'integrations', 'claude-code-a2a', 'plugins', 'a2a-peer');

// A fresh copy per test: the module remembers the build time in module
// state, so each test needs its own. resetModules rather than a cache-
// busting query string, which esbuild reads as a loader name and rejects.
async function freshModule() {
  vi.resetModules();
  return import('../../../integrations/claude-code-a2a/plugins/a2a-peer/src/staleCheck');
}

const dirs: string[] = [];
function tempScript(): string {
  const d = mkdtempSync(join(tmpdir(), 'stale-'));
  dirs.push(d);
  const f = join(d, 'mcp.js');
  writeFileSync(f, '// pretend server\n', 'utf8');
  return f;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('staleServerWarning', () => {
  it('says nothing when the server is the current build', async () => {
    const { recordServerBuild, staleServerWarning } = await freshModule();
    recordServerBuild(tempScript());
    expect(staleServerWarning()).toBeNull();
  });

  it('warns when the file on disk is newer than the running process', async () => {
    const { recordServerBuild, staleServerWarning } = await freshModule();
    const f = tempScript();
    recordServerBuild(f);
    // The reinstall: same path, newer mtime.
    const later = new Date(Date.now() + 20 * 60_000);
    utimesSync(f, later, later);
    const msg = staleServerWarning();
    expect(msg).toMatch(/OLD copy/);
    expect(msg).toMatch(/Start a NEW Claude Code session/);
    expect(msg).toMatch(/20 minutes ago/);
  });

  it('ignores a sub-second difference, so a rewrite with identical content is not flagged', async () => {
    const { recordServerBuild, staleServerWarning } = await freshModule();
    const f = tempScript();
    recordServerBuild(f);
    const barely = new Date(Date.now() + 500);
    utimesSync(f, barely, barely);
    expect(staleServerWarning()).toBeNull();
  });

  it('says nothing if the file has gone, rather than guessing', async () => {
    const { recordServerBuild, staleServerWarning } = await freshModule();
    const f = tempScript();
    recordServerBuild(f);
    rmSync(f);
    expect(staleServerWarning()).toBeNull();
  });
});

describe('unknown tool', () => {
  it('explains the likely cause when the server is stale', async () => {
    const { recordServerBuild, unknownToolMessage } = await freshModule();
    const f = tempScript();
    recordServerBuild(f);
    const later = new Date(Date.now() + 10 * 60_000);
    utimesSync(f, later, later);
    const msg = unknownToolMessage('a2a_room');
    expect(msg).toContain('unknown tool a2a_room');
    expect(msg).toMatch(/OLD copy/);
  });

  it('stays terse when the server is current', async () => {
    const { recordServerBuild, unknownToolMessage } = await freshModule();
    recordServerBuild(tempScript());
    expect(unknownToolMessage('a2a_nope')).toBe('error: unknown tool a2a_nope');
  });
});

describe('wiring', () => {
  it('the server records its build at startup and uses the helper for unknown tools', async () => {
    const { readFileSync } = await import('node:fs');
    const mcp = readFileSync(join(PLUGIN, 'src', 'mcp.ts'), 'utf8');
    expect(mcp).toMatch(/recordServerBuild\(__filename\)/);
    expect(mcp).toMatch(/text: unknownToolMessage\(name\)/);
    const api = readFileSync(join(PLUGIN, 'src', 'localApi.ts'), 'utf8');
    expect(api).toMatch(/const stale = staleServerWarning\(\)/);
  });
});
