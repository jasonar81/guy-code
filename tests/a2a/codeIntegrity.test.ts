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
import { CHECKSUM_FIELD, checksumOfPayload, withChecksum, assertIntact } from '../../electron/a2a/codeIntegrity';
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
    expect(decodeRoomCode(code).room).toBe(payload().room);
  });

  /**
   * ⚠ The direction I forgot the first time, and it was a real regression:
   * the checksum was appended after the base64 as `<payload>.<checksum>`,
   * which every older reader choked on ("Unexpected non-whitespace character
   * after JSON"). Jason's installed plugin predates the change, so the very
   * code he was about to paste would have failed. The checksum therefore
   * lives INSIDE the JSON, where an older reader ignores it.
   */
  it('a code made NOW can still be read by an OLDER build', () => {
    const code = encodeRoomCode(payload());
    // Exactly what a pre-checksum reader does: strip prefix, decode, parse.
    const parsed = JSON.parse(Buffer.from(code.slice('a2r1:'.length), 'base64url').toString('utf8'));
    expect(parsed.room).toBe(payload().room);
    expect(parsed.secret).toBe(payload().secret);
    expect(typeof parsed[CHECKSUM_FIELD]).toBe('string'); // present, and ignorable
  });

  it('the code body stays pure base64url, with no separator for an old reader to trip on', () => {
    const body = encodeRoomCode(payload()).slice('a2r1:'.length);
    expect(body).toMatch(/^[A-Za-z0-9_-]+$/);
  });

  it('rejects the exact damage that caused the incident: 20 characters lost mid-code', () => {
    const code = encodeRoomCode(payload());
    const cut = code.slice(0, 900) + code.slice(920);
    expect(() => decodeRoomCode(cut)).toThrow(/damaged in transit/);
  });

  it('rejects a single flipped character', () => {
    // Often the damage breaks base64 or JSON before the checksum is even
    // reached, which is fine - what matters is that it is refused and says
    // to get a fresh code, never that it half-works.
    const code = encodeRoomCode(payload());
    const i = 500;
    const flipped = code.slice(0, i) + (code[i] === 'A' ? 'B' : 'A') + code.slice(i + 1);
    expect(() => decodeRoomCode(flipped)).toThrow(/damaged|fresh one/i);
  });

  it('tells the user to get a fresh code, whichever check catches it', () => {
    const code = encodeRoomCode(payload());
    expect(() => decodeRoomCode(code.slice(0, code.length - 30) + code.slice(code.length - 10))).toThrow(
      /fresh one/
    );
  });

  it('the checksum specifically catches damage that still parses as valid JSON', () => {
    // This is the incident: the payload decoded and parsed cleanly, with
    // only a hex fingerprint silently shortened. Nothing but the checksum
    // can catch that.
    const p = payload() as Record<string, unknown>;
    const roster = (p.roster as Array<Record<string, unknown>>)[0];
    const good = JSON.parse(
      Buffer.from(encodeRoomCode(payload()).slice('a2r1:'.length), 'base64url').toString('utf8')
    );
    good.roster[0].install = String(roster.install).slice(0, 40); // 20 hex chars lost
    const tampered = 'a2r1:' + Buffer.from(JSON.stringify(good), 'utf8').toString('base64url');
    expect(() => decodeRoomCode(tampered)).toThrow(/damaged in transit/);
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
  it('is stable, short enough to paste, and changes with the content', () => {
    const a = { x: 1 };
    expect(checksumOfPayload(a)).toBe(checksumOfPayload({ x: 1 }));
    expect(checksumOfPayload(a)).toHaveLength(6);
    expect(checksumOfPayload(a)).not.toBe(checksumOfPayload({ x: 2 }));
  });

  it('ignores the checksum field itself, so adding it cannot change it', () => {
    const bare = { x: 1, y: 'two' };
    expect(checksumOfPayload(withChecksum(bare))).toBe(checksumOfPayload(bare));
  });

  it('accepts a payload with no checksum, which is how older codes keep working', () => {
    expect(() => assertIntact({ x: 1 }, 'room invite')).not.toThrow();
  });

  it('rejects a payload whose checksum does not match', () => {
    expect(() => assertIntact({ x: 1, [CHECKSUM_FIELD]: 'XXXXXX' }, 'room invite')).toThrow(/damaged in transit/);
  });
});
