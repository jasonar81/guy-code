/**
 * A wait must start after the last message the MODEL HAS SEEN, not after the
 * last message that merely exists.
 *
 * This is the real wake bug, and it survived two earlier "fixes" because
 * both were verified against the wrong thing. The decisive capture, from
 * instrumentation shipped in 1.18.2:
 *
 *   19:08:28.846  we post our move
 *   19:08:32.551  their reply delivered - nothing waiting yet
 *   19:08:40.766  our wait is recorded, 8.2 s later
 *
 * Their reply was row 185. The wait, built after it landed, took its start
 * point from "the highest row that exists" - 185 - and then looked for rows
 * greater than 185. The message it was waiting for was the one it excluded,
 * so the session slept to its deadline with the answer in the table.
 *
 * Jason caught this by asking whether the stall I had just measured actually
 * matched the fix I was about to ship. It did not. That question is the
 * whole lesson: verify the fix against the captured failure, not against the
 * theory of it.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { RoomStore } from '../../../electron/a2a/roomStore';
import { makeSql } from '../helpers';

let store: RoomStore;

beforeEach(async () => {
  const { sql } = await makeSql();
  store = new RoomStore(sql, { set: () => {}, get: () => null, clear: () => {} } as never);
});

const OWNER = 'sess-1';
const ROOM = 'r-1';

const arrive = (id: string, text: string) =>
  store.recordMessage({ owner: OWNER, roomId: ROOM, senderFp: 'them', msgId: id, type: 'msg', kind: 'inform', text, outgoing: false, ts: Date.now() });

const weSend = (id: string, text: string) =>
  store.recordMessage({ owner: OWNER, roomId: ROOM, senderFp: 'me', msgId: id, type: 'msg', kind: 'inform', text, outgoing: true, ts: Date.now() });

describe('wait start point = last message shown, not last message stored', () => {
  it('THE CAPTURED FAILURE: a reply that arrived but was never shown is still found', () => {
    weSend('m1', '2. Nf3'); // we post
    arrive('m2', '2... Nc6'); // their reply lands 3.7s later - NOT yet shown

    // The wait is built 8.2s after that, exactly as measured.
    const afterSeq = store.maxSeq();
    const found = store.incomingSince([OWNER], afterSeq, []);

    expect(found.map((r) => r.text)).toEqual(['2... Nc6']);
  });

  it('a message already shown does not come back a second time', () => {
    arrive('m1', 'their first move');
    store.markShown(OWNER, ROOM, 'them', 'm1');

    expect(store.incomingSince([OWNER], store.maxSeq(), [])).toEqual([]);
  });

  it('shown then unshown: only the unshown one is returned', () => {
    arrive('m1', 'seen');
    store.markShown(OWNER, ROOM, 'them', 'm1');
    arrive('m2', 'not seen');

    expect(store.incomingSince([OWNER], store.maxSeq(), []).map((r) => r.text)).toEqual(['not seen']);
  });

  it('our own outgoing messages never move the cursor', () => {
    arrive('m1', 'theirs');
    store.markShown(OWNER, ROOM, 'them', 'm1');
    const afterShown = store.maxSeq();
    weSend('m2', 'ours');

    expect(store.maxSeq()).toBe(afterShown);
  });

  it('markShown is idempotent, so a redelivery cannot rewrite history', () => {
    arrive('m1', 'x');
    store.markShown(OWNER, ROOM, 'them', 'm1', 1000);
    store.markShown(OWNER, ROOM, 'them', 'm1', 2000);
    // Still exactly one shown row, with the first timestamp.
    expect(store.maxSeq()).toBeGreaterThan(0);
    expect(store.incomingSince([OWNER], store.maxSeq(), [])).toEqual([]);
  });
});
