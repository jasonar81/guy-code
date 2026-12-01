/**
 * Setting a relay URL is what turns the relay on.
 *
 * There is no default relay address: the plugin is public and each team runs
 * its own relay, so shipping one team's host would point everyone else at a
 * server they cannot reach. relay_enabled defaults to on and exists only to
 * switch a configured relay off without losing its address.
 *
 * That default has to live in readConfig as well as plugin.json. MEASURED
 * (2026-12-01): installing from the public marketplace with `claude plugin
 * install` - no configure dialog - left the daemon with no relay settings at
 * all, and its status read "Relay: off". Claude Code does not pass a
 * userConfig default to the process until the user saves the option.
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConfig, DEFAULT_RELAY_URL } from '../../../integrations/claude-code-a2a/plugins/a2a-peer/src/daemon';

const withDir = (fn: (dir: string) => void) => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-cfg-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
};

describe('relay settings on a fresh install', () => {
  it('ships no relay address - each team runs its own', () => {
    expect(DEFAULT_RELAY_URL).toBe('');
  });

  it('options never set at all: no relay, but enabled is on so a URL alone switches it on', () => {
    withDir((dir) => {
      const cfg = readConfig(dir, {});
      expect(cfg.relayUrl).toBe('');
      expect(cfg.relayEnabled).toBe(true);
    });
  });

  it('the captured case: only the URL is set, as a shell install with --config relay_url does -> relay ON', () => {
    withDir((dir) => {
      const cfg = readConfig(dir, { CLAUDE_PLUGIN_OPTION_RELAY_URL: 'https://relay.example.com:7429' });
      expect(cfg.relayEnabled).toBe(true);
      expect(cfg.relayUrl).toBe('https://relay.example.com:7429');
    });
  });

  it('an unsubstituted ${user_config.x} placeholder counts as unset', () => {
    withDir((dir) => {
      const cfg = readConfig(dir, {
        CLAUDE_PLUGIN_OPTION_RELAY_ENABLED: '${user_config.relay_enabled}',
        CLAUDE_PLUGIN_OPTION_RELAY_URL: 'https://relay.example.com:7429',
      });
      expect(cfg.relayEnabled).toBe(true);
    });
  });

  it('a user who turns the relay off is honoured', () => {
    withDir((dir) => {
      expect(readConfig(dir, { CLAUDE_PLUGIN_OPTION_RELAY_ENABLED: 'false' }).relayEnabled).toBe(false);
    });
  });

  it('a user who clears the URL gets no relay, not the default', () => {
    withDir((dir) => {
      expect(readConfig(dir, { CLAUDE_PLUGIN_OPTION_RELAY_URL: '' }).relayUrl).toBe('');
    });
  });

  it('config.json still overrides everything', () => {
    withDir((dir) => {
      writeFileSync(join(dir, 'config.json'), JSON.stringify({ relayEnabled: false, relayUrl: 'https://other:7429' }));
      const cfg = readConfig(dir, {});
      expect(cfg.relayEnabled).toBe(false);
      expect(cfg.relayUrl).toBe('https://other:7429');
    });
  });

  it('plugin.json declares the same defaults the code falls back to', async () => {
    const { readFileSync } = await import('node:fs');
    const manifest = JSON.parse(
      readFileSync(join(__dirname, '..', '..', '..', 'integrations', 'claude-code-a2a', 'plugins', 'a2a-peer', '.claude-plugin', 'plugin.json'), 'utf8')
    );
    expect(manifest.userConfig.relay_enabled.default).toBe(true);
    expect(manifest.userConfig.relay_url.default).toBe(DEFAULT_RELAY_URL);
  });
});
