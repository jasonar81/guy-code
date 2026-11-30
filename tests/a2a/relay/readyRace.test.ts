/**
 * The race that left the client permanently "not connected" while the relay
 * had it connected.
 *
 * Logging in takes two exchanges that race each other:
 *   - the SSE stream delivers `ready`
 *   - a separate POST /relay/v1/auth returns the session token
 *
 * The `ready` handler used to be:
 *
 *     case 'ready':
 *       if (gen !== this.generation || !this.session) return;
 *
 * so if `ready` arrived before the auth POST had resolved locally, the event
 * was dropped and never resent. `isConnected()` requires BOTH the state and
 * the session, so the client stayed in `connecting` for ever - with no
 * lastError to show - and every post failed with "Not connected to the
 * relay". Meanwhile the relay's own log said `agent_connected` and kept the
 * stream open, so the two sides disagreed.
 *
 * Seen live after an upgrade: the relay had the session connected for
 * twenty minutes while posting failed every time, surviving a full restart.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const SRC = readFileSync(join(__dirname, '..', '..', '..', 'electron', 'a2a', 'relayClient.ts'), 'utf8');

describe('ready / auth race', () => {
  it('a ready that arrives before the session is recorded, not dropped', () => {
    const at = SRC.indexOf("case 'ready':");
    expect(at).toBeGreaterThan(-1);
    const handler = SRC.slice(at, at + 1200);

    // The old guard returned when the session was missing, losing the event.
    expect(handler).not.toMatch(/if \(gen !== this\.generation \|\| !this\.session\) return;/);
    // It must remember that ready happened for THIS attempt.
    expect(handler).toMatch(/this\.sawReady = gen/);
  });

  it('the auth response completes the connection if ready already passed', () => {
    const at = SRC.indexOf('private async answerChallenge');
    const fn = SRC.slice(at, at + 1400);
    expect(fn).toMatch(/this\.session = r\.body\.session/);
    // Whichever lands second must finish the job.
    expect(fn).toMatch(/this\.sawReady === gen/);
    expect(fn).toMatch(/setState\('connected'/);
  });

  it('a new attempt does not inherit the previous attempt\'s ready', () => {
    const at = SRC.indexOf('private async connect()');
    const fn = SRC.slice(at, at + 400);
    // Reset alongside session, or a stale ready could complete a fresh
    // attempt that has not actually authenticated.
    expect(fn).toMatch(/this\.sawReady = -1/);
  });

  it('isConnected still requires both halves, so nothing is reported early', () => {
    expect(SRC).toMatch(/return this\.stateV === 'connected' && !!this\.session;/);
  });
});
