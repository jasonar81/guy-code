/**
 * The plugin's marketplace name is part of its identity, not a label.
 *
 * Claude Code keys the plugin's data directory - the user's keys, pairings and
 * room memberships - and its saved settings on <plugin>-<marketplace>. The
 * daemon's CLI, run by hand, has to find that same directory, so paths.ts
 * hard-codes it. If marketplace.json and paths.ts disagree, the hand-run CLI
 * quietly starts a second daemon with a new identity.
 *
 * It was renamed from "ocient-agents" (one company's name) to
 * "a2a-peer-plugin" once the plugin became public. These tests keep the two
 * in step, and keep the old company-specific name out of anything we ship.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { dataDir, MARKETPLACE_NAME } from '../../../integrations/claude-code-a2a/plugins/a2a-peer/src/shared/paths';

const ROOT = join(__dirname, '..', '..', '..', 'integrations', 'claude-code-a2a');
const json = (p: string) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));

describe('marketplace name', () => {
  it('paths.ts uses the same name as marketplace.json', () => {
    expect(json('.claude-plugin/marketplace.json').name).toBe(MARKETPLACE_NAME);
  });

  it('matches the public repository users add, so the @name is the one they just typed', () => {
    expect(MARKETPLACE_NAME).toBe('a2a-peer-plugin');
  });

  // dataDir() CREATES the directory it returns, so these must point it at a
  // throwaway home. Pointing it at the real home once made ~/.claude appear on
  // a machine that had none, which switched an unrelated suite
  // (listClaudeMemory) from "skip: no Claude tree" to "run" and failed it.
  it('the hand-run CLI falls back to the directory Claude Code uses for a2a-peer@<marketplace>', () => {
    const fakeHome = mkdtempSync(join(tmpdir(), 'a2a-mkt-home-'));
    try {
      const d = dataDir({ HOME: fakeHome, USERPROFILE: fakeHome } as NodeJS.ProcessEnv);
      expect(d).toBe(join(fakeHome, '.claude', 'plugins', 'data', 'a2a-peer-a2a-peer-plugin'));
    } finally {
      rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('CLAUDE_PLUGIN_DATA still wins when Claude Code provides it', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'a2a-mkt-data-'));
    try {
      expect(dataDir({ CLAUDE_PLUGIN_DATA: tmp } as NodeJS.ProcessEnv)).toBe(tmp);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('nothing company-specific ships', () => {
  // Everything that goes into the published plugin repo.
  const shipped: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === 'node_modules' || name === 'src' || name === 'dist') continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(json|md)$/.test(name)) shipped.push(p);
    }
  };
  walk(ROOT);

  it('found the manifests and docs to check', () => {
    expect(shipped.some((p) => p.endsWith('marketplace.json'))).toBe(true);
    expect(shipped.some((p) => p.endsWith('PLUGIN-README.md'))).toBe(true);
  });

  it.each([
    ['the old marketplace name', /ocient-agents/],
    ['one team\'s relay address', /10\.30\.139\.32/],
  ])('no shipped manifest or doc contains %s', (_label, pattern) => {
    const hits = shipped.filter((p) => pattern.test(readFileSync(p, 'utf8')));
    expect(hits).toEqual([]);
  });
});
