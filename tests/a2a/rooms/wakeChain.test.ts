/**
 * Does a room message actually wake a session that is sleeping in
 * wait-for-anything?
 *
 * Measured in production, not guessed: of 83 room deliveries during three
 * games of chess, `wait.woke` fired ONCE. Every component checks out in
 * isolation - the stored wait row is correct (right owners, right resolved
 * roomIds, state `sleeping-tool`, not archived), `roomEventWakes` returns
 * true for it, `deliver()` calls `onRoomMessage` before anything else, and
 * the WaitPort is wired. So the fault is in the chain, not the parts, and
 * this test exercises the whole chain.
 */
import { describe, expect, it } from 'vitest';
import { Waiters, type WaitA2AState, type WaitPort } from '../../../electron/a2a/waiters';

const SESSION = 'sess-1';
const ROOM = 'rcFT5ah__SFVn5LymIF1w5kwR';

/** Exactly the shape buildAnyWait() stores. */
const wait = (roomIds: string[]): WaitA2AState => ({
  taskIds: [],
  peer: null,
  contextId: null,
  states: null,
  deadlineTs: Date.now() + 600_000,
  pollStaleMs: 60_000,
  startedTs: Date.now(),
  rooms: { sessionId: SESSION, owners: [SESSION, '@install'], roomIds, afterSeq: 176 },
});

function port(state: WaitA2AState) {
  const resumed: string[] = [];
  const p: WaitPort = {
    listWaiting: () => [{ sessionId: SESSION, state }],
    resume: (id) => void resumed.push(id),
    renameTask: () => {},
  };
  return { p, resumed };
}

describe('a room message wakes a sleeping wait-for-anything', () => {
  it('wakes a wait scoped to that room', () => {
    const { p, resumed } = port(wait([ROOM]));
    const w = new Waiters(p);
    const out = w.onRoomMessage({ owner: SESSION, roomId: ROOM, note: 'their move' });
    expect(out.sessions).toEqual([SESSION]);
    expect(resumed).toEqual([SESSION]);
  });

  it('wakes a wait with no room filter', () => {
    const { p, resumed } = port(wait([]));
    const w = new Waiters(p);
    expect(w.onRoomMessage({ owner: SESSION, roomId: ROOM, note: 'x' }).sessions).toEqual([SESSION]);
    expect(resumed).toEqual([SESSION]);
  });

  it('does not wake a wait scoped to a different room', () => {
    const { p, resumed } = port(wait(['other-room-id']));
    const w = new Waiters(p);
    expect(w.onRoomMessage({ owner: SESSION, roomId: ROOM, note: 'x' }).sessions).toEqual([]);
    expect(resumed).toEqual([]);
  });

  it('wakes when the message is addressed to the install owner', () => {
    // Pair-migrated rooms are owned by '@install', and the wait lists both.
    const { p, resumed } = port(wait([]));
    const w = new Waiters(p);
    expect(w.onRoomMessage({ owner: '@install', roomId: 'pair-abc', note: 'x' }).sessions).toEqual([SESSION]);
    expect(resumed).toEqual([SESSION]);
  });

  it('a waiter with no port cannot wake a persistent session', () => {
    // The regression this guards: constructing Waiters without a port makes
    // every persistent wait invisible, silently.
    const w = new Waiters(undefined);
    expect(w.onRoomMessage({ owner: SESSION, roomId: ROOM, note: 'x' }).sessions).toEqual([]);
  });
});
