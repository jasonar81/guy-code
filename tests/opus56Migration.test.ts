/**
 * Moving to Claude Opus 5.6 as the default.
 *
 * Changing DEFAULT_MODEL only affects installs that have never saved a model.
 * Everyone else has 'claude-opus-5-5[1m]' stored from an earlier one-time
 * migration, so without a new migration they would stay on 5.5 forever. This
 * runs the real initDb() against a throwaway home directory - never the real
 * one - and checks:
 *   - the 5.5 default moves up to 5.6;
 *   - a model the user chose on purpose is left alone;
 *   - it runs once, so switching back to 5.5 afterwards sticks;
 *   - the earlier migrations don't drag it back down on the same start.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let home = '';

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => (name === 'home' ? home : join(home, name)),
    getAppPath: () => process.cwd(),
    isPackaged: false,
    // initDb registers a flush-on-quit handler; nothing quits in a test.
    on: () => {},
    once: () => {},
  },
  safeStorage: { isEncryptionAvailable: () => false },
}));
vi.mock('electron-log', () => ({ default: { info() {}, warn() {}, error() {}, debug() {} } }));

/** A fresh db module bound to a fresh temp home. */
async function freshDb() {
  vi.resetModules();
  const mod = await import('../electron/db');
  await mod.initDb();
  return mod;
}

/** Simulate a later app start: same home, module state reset, initDb again. */
async function restart() {
  return freshDb();
}

describe('one-time move of the default model to Claude Opus 5.6', { timeout: 30_000 }, () => {
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'guycode-opus56-'));
  });
  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('moves a stored Opus 5.5 default up to Opus 5.6', async () => {
    let db = await freshDb();
    // An existing install: every earlier migration has already run and left
    // the user on 5.5. Only the new one is still pending.
    db.setSetting('model', 'claude-opus-5-5[1m]');
    db.setSetting('migrated.opus5_6_default', '');
    db.flushNow?.();
    db = await restart();
    expect(db.getSetting('model')).toBe('claude-opus-5-6[1m]');
    expect(db.getSetting('migrated.opus5_6_default')).toBe('1');
  });

  it('leaves a deliberately chosen model alone', async () => {
    let db = await freshDb();
    db.setSetting('model', 'claude-sonnet-5-6[1m]');
    db.setSetting('migrated.opus5_6_default', '');
    db.flushNow?.();
    db = await restart();
    expect(db.getSetting('model')).toBe('claude-sonnet-5-6[1m]');
  });

  it('runs once: going back to 5.5 afterwards sticks', async () => {
    let db = await freshDb();
    db.setSetting('model', 'claude-opus-5-5[1m]');
    db.setSetting('migrated.opus5_6_default', '');
    db.flushNow?.();
    db = await restart();
    expect(db.getSetting('model')).toBe('claude-opus-5-6[1m]');
    // The user decides they prefer 5.5.
    db.setSetting('model', 'claude-opus-5-5[1m]');
    db.flushNow?.();
    db = await restart();
    expect(db.getSetting('model')).toBe('claude-opus-5-5[1m]');
  });

  it('a brand-new install ends on Opus 5.6 after every migration has run', async () => {
    const db = await freshDb();
    const model = db.getSetting('model');
    // A fresh install may store nothing (falling back to DEFAULT_MODEL) or a
    // migrated value; either way it must not be left on an older default.
    const { DEFAULT_MODEL } = await import('../electron/anthropic');
    expect(model ?? DEFAULT_MODEL).toBe('claude-opus-5-6[1m]');
  });
});
