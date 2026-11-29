/**
 * Codes that get damaged in copy-paste must FAIL, not half-work.
 *
 * Real incident: a room invite lost 20 characters while being copied out of
 * a chat message. Base64url decoded the shorter string, JSON.parse
 * succeeded, and every shape check passed, because the damage landed inside
 * a hex fingerprint rather than on a structural character. The join went
 * through with a silently corrupted field.
 */
import { describe, expect, it } from 'vitest';
import { checksumOf, splitCode, withChecksum, assertIntact } from '../../electron/a2a/codeIntegrity';
import { encodeRoomCode, decodeRoomCode, type RoomCodePayload } from '../../electron/a2a/roomCrypto';
import { encodePairingCode, decodePairingCode } from '../../electron/a2a/pairing';

const payload = (): RoomCodePayload => ({
  v: 1,
  room: 'rcFT5ah__SFVn5LymIF1w5kwR',
  name: 'two-session-test',
  relay: 'https://10.30.139.32:7429',
  key: Buffer.alloc(32, 7).toString('base64url'),
  epoch: 1,
  inviteId: '60aa3e16-706c-4181-951d-d3cc5df2db30',
  secret: 'a_nol1fODGH3cbSXWypqcg',
  expires: Date.now() + 900_000,
  by: '318e5bab74a5f121155d9cca06721a8e7b5e91b377563cf791db2ed7c2b5587e',
  roster: [
    {
      fp: '318e5bab74a5f121155d9cca06721a8e7b5e91b377563cf791db2ed7c2b5587e',
      pk: 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEe6GEf_cj_l6Lb8zWqdLZFVSkcces9rvxU7t_h9Z9h5kIElSn0o3Zh2oYwvjmWvg7Lvae1yRxnEcBud9bqI0XFQ',
      name: 'Jason Arnold',
      label: 'Guy Code Dev',
      kind: 'guycode',
      install: '859ef4a3e060766a5b7e176fc9911a662bdb04f0cb4c965736b6cc9d5a7bab85',
    },
  ],
});

describe('room invite integrity', () => {
  it('round-trips a good code', () => {
    const code = encodeRoomCode(payload());
    expect(code).toContain('.');
    expect(decodeRoomCode(code).room).toBe(payload().room);
  });

  it('rejects the exact damage that caused the incident: 20 characters lost mid-code', () => {
    const code = encodeRoomCode(payload());
    const cut = code.slice(0, 900) + code.slice(920);
    expect(() => decodeRoomCode(cut)).toThrow(/damaged in transit/);
  });

  it('rejects a single flipped character', () => {
    const code = encodeRoomCode(payload());
    const i = 500;
    const flipped = code.slice(0, i) + (code[i] === 'A' ? 'B' : 'A') + code.slice(i + 1);
    expect(() => decodeRoomCode(flipped)).toThrow(/damaged in transit/);
  });

  it('says what to do about it, since the only fix is a fresh code', () => {
    const code = encodeRoomCode(payload());
    expect(() => decodeRoomCode(code.slice(0, code.length - 30) + code.slice(code.length - 10))).toThrow(
      /Nothing was joined.*fresh one/s
    );
  });

  it('still accepts a code from an older build, which has no checksum', () => {
    // A colleague who has not upgraded will hand you one of these.
    const legacy = 'a2r1:' + Buffer.from(JSON.stringify(payload()), 'utf8').toString('base64url');
    expect(decodeRoomCode(legacy).name).toBe('two-session-test');
  });
});

describe('pairing code integrity', () => {
  const pc = () => ({
    cardUrl: 'https://10.30.251.51:7427/.well-known/agent-card.json',
    certSha256: '859ef4a3e060766a5b7e176fc9911a662bdb04f0cb4c965736b6cc9d5a7bab85',
    inviteId: '1d3dece3-d194-4bd0-9636-291bb3220f01',
    inviteSecret: 'lTfqGKZQWQ_foFvv1dPO3g',
    expires: Date.now() + 900_000,
    displayName: 'Jason Arnold',
  });

  it('round-trips, and rejects a truncated code', () => {
    const code = encodePairingCode(pc() as never);
    expect(decodePairingCode(code).displayName).toBe('Jason Arnold');
    expect(() => decodePairingCode(code.slice(0, 120) + code.slice(140))).toThrow(/damaged in transit/);
  });

  it('still accepts an older code with no checksum', () => {
    const legacy = 'a2a1:' + Buffer.from(JSON.stringify(pc()), 'utf8').toString('base64url');
    expect(decodePairingCode(legacy).displayName).toBe('Jason Arnold');
  });
});

describe('checksum helpers', () => {
  it('splitCode reports no checksum for an older code', () => {
    expect(splitCode('abcdef')).toEqual({ payload: 'abcdef', checksum: null });
  });

  it('is stable and short enough to paste', () => {
    expect(checksumOf('hello')).toBe(checksumOf('hello'));
    expect(checksumOf('hello')).toHaveLength(6);
    expect(checksumOf('hello')).not.toBe(checksumOf('hellp'));
  });

  it('assertIntact returns the payload untouched when it is good', () => {
    expect(assertIntact(withChecksum('payload123'), 'room invite')).toBe('payload123');
  });
});
