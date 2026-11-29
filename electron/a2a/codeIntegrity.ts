/**
 * Integrity check for the codes people paste around: pairing codes (`a2a1:`)
 * and room invites (`a2r1:`).
 *
 * ⚠ WHY THIS EXISTS - a real incident, not a hypothetical. A room invite lost
 * 20 characters in the middle of being copied. Base64url decoded the shorter
 * string happily, `JSON.parse` succeeded, and every shape check passed,
 * because the damage landed inside a hex fingerprint rather than on a
 * structural character. The join then went through with a silently corrupted
 * field. A code that is damaged must FAIL, immediately and in plain English,
 * rather than half-work.
 *
 * The checksum is 6 base64url characters (36 bits) of SHA-256 over the exact
 * payload bytes, appended after a '.' separator:
 *
 *     a2r1:<base64url payload>.<6-char checksum>
 *
 * 36 bits is far more than needed - this guards against copy-paste damage,
 * not an attacker, who could simply recompute it. The real protection is the
 * single-use secret inside the payload.
 *
 * Codes written before this change have no '.', and still work: `splitCode`
 * reports `checksum: null` and the caller accepts them. That matters because
 * a colleague on an older build may hand you one.
 */
import { createHash } from 'node:crypto';

/** Characters of SHA-256 (base64url) appended to a code. */
export const CHECKSUM_LEN = 6;
const SEPARATOR = '.';

/** The checksum for a payload string, as it appears in a code. */
export function checksumOf(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('base64url').slice(0, CHECKSUM_LEN);
}

/** Append the checksum to an encoded payload. */
export function withChecksum(payload: string): string {
  return `${payload}${SEPARATOR}${checksumOf(payload)}`;
}

/**
 * Split a code body into its payload and checksum. A body with no separator
 * is from an older build: `checksum` is null and the caller should accept it.
 */
export function splitCode(body: string): { payload: string; checksum: string | null } {
  const at = body.lastIndexOf(SEPARATOR);
  if (at < 0) return { payload: body, checksum: null };
  return { payload: body.slice(0, at), checksum: body.slice(at + 1) };
}

/**
 * Throw a plain-English error if the code was damaged in transit.
 *
 * `label` names the thing for the message ("room invite" / "pairing code").
 * Says what to do next, because the only useful action is to get a fresh one.
 */
export function assertIntact(body: string, label: string): string {
  const { payload, checksum } = splitCode(body);
  if (checksum === null) return payload; // older code, nothing to check
  const want = checksumOf(payload);
  if (checksum !== want) {
    throw new Error(
      `This ${label} was damaged in transit (its checksum does not match, so some characters were ` +
        `lost or changed on the way). Nothing was joined. Ask for a fresh one and copy it whole - ` +
        `pasting from a file is safer than copying out of a chat message.`
    );
  }
  return payload;
}
