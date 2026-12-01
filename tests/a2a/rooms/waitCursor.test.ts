/**
 * The cursor bug that made a session wait for ever with the answer already
 * in the database.
 *
 * Seen live, repeatedly, during a game of chess played between two sessions
 * through a room: the opponent replied within seconds, but the waiting
 * session slept a minute, woke, found "nothing yet", and slept again, move
 * after move. The app log was unambiguous:
 *
 *     15:34:03  [tool:WaitForA2A] start
 *     15:35:03  WaitForA2A ...: nothing yet, re-sleeping
 *     15:36:03  WaitForA2A ...: nothing yet, re-sleeping
 *
 * The poll was fine and the message was sitting in the table. The fault was
 * where the wait started from. `afterSeq` came from `maxSeq()`, which was
 * MAX(rowid) over the WHOLE table - our own outgoing rows included. The
 * natural rhythm is "read their message, post a reply, then wait", so our
 * own reply always holds the highest rowid:
 *
 *     rowid=107  in   their move
 *     rowid=108  OUT  our reply      <- maxSeq() returned this
 *
 * The wait then looked for `rowid > 108 AND outgoing = 0` and matched
 * nothing until somebody sent yet another message. `maxSeq()` now ignores
 * our own outgoing rows.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { RoomStore } from '../../../electron/a2a/roomStore';
import { makeSql } from '../helpers';

let store: RoomStore;

beforeEach(async () => {
  const { sql } = await makeSql();
  store = new RoomStore(sql, { set: () => {}, get: () => null, clear: () => {} } as never);
});

const post = (outgoing: boolean, text: string, id: string) =>
  store.recordMessage({
    owner: 'sess-1',
    roomId: 'r-1',
    senderFp: outgoing ? 'me' : 'them',
    msgId: id,
    type: 'msg',
    kind: 'inform',
    text,
    outgoing,
    ts: Date.now(),
  });

describe('wait-for-anything start cursor', () => {
  it('ignores our own outgoing messages, so replying cannot skip an unread one', () => {
    post(false, '22. Nb4', 'm1'); // their move arrives
    const theirs = store.maxSeq();
    post(true, '22... Rc5', 'm2'); // our reply takes a HIGHER rowid

    // A wait starting now must not have moved past their message merely
    // because we answered it.
    expect(store.maxSeq()).toBe(theirs);
  });

  it('a wait started after replying still sees the next incoming message', () => {
    post(false, 'their move', 'm1');
    // Their move was shown to us - that is why we are replying to it. Without
    // this the cursor correctly still returns it, because an arrived-but-
    // unseen message is exactly what the wait must not skip (shownCursor.test).
    store.markShown('sess-1', 'r-1', 'them', 'm1');
    post(true, 'our reply', 'm2');

    const afterSeq = store.maxSeq(); // what WaitForA2A records
    post(false, 'their next move', 'm3');

    expect(store.incomingSince(['sess-1'], afterSeq, []).map((r) => r.text)).toEqual(['their next move']);
  });

  it('is 0 when only our own chatter exists, not the id of our last message', () => {
    post(true, 'hello', 'm1');
    expect(store.maxSeq()).toBe(0);
  });
});
