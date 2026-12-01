/**
 * A fresh install must reach the relay without the user configuring anything.
 *
 * MEASURED (2026-12-01): the plugin was installed from its public GitHub
 * marketplace with `claude plugin install`, which has no configure dialog.
 * Running its status then printed "Relay: off". Claude Code does not export a
 * userConfig default to the process until the user saves the option, so the
 * relay defaults declared in plugin.json never reached the daemon. Rooms only
 * work through the relay, so a new user's rooms silently did nothing.
 *
 * The defaults now live in readConfig as well. These tests replay the three
 * ways the option can arrive.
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
  it('the captured case: options never set at all -> relay ON with the team relay', () => {
    withDir((dir) => {
      const cfg = readConfig(dir, {});
      expect(cfg.relayEnabled).toBe(true);
      expect(cfg.relayUrl).toBe(DEFAULT_RELAY_URL);
    });
  });

  it('an unsubstituted ${user_config.x} placeholder counts as unset', () => {
    withDir((dir) => {
      const cfg = readConfig(dir, {
        CLAUDE_PLUGIN_OPTION_RELAY_ENABLED: '${user_config.relay_enabled}',
        CLAUDE_PLUGIN_OPTION_RELAY_URL: '${user_config.relay_url}',
      });
      expect(cfg.relayEnabled).toBe(true);
      expect(cfg.relayUrl).toBe(DEFAULT_RELAY_URL);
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
