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
 * ⚠ AND WHY IT LOOKS LIKE THIS. The first attempt appended the checksum after
 * the base64 payload - `a2r1:<payload>.<checksum>`. That broke every OLDER
 * reader, which base64-decodes the whole body and then parses it: the trailing
 * ".abc123" is not base64, so they died with "Unexpected non-whitespace
 * character after JSON at position 7". Caught before release by testing the
 * direction I had not thought about: NEW code handed to an OLD reader.
 *
 * So the checksum lives INSIDE the JSON, as an ordinary field:
 *
 *     { "v": 1, "room": "...", ..., "ck": "Ab3_xY" }
 *
 * An older reader does not know `ck`, ignores it like any unknown field, and
 * works exactly as before. A current reader recomputes the checksum over the
 * payload with `ck` removed and compares. Both directions work, which is what
 * lets people on different versions pair with each other.
 *
 * 36 bits is far more than needed - this guards against copy-paste damage,
 * not an attacker, who could simply recompute it. The real protection is the
 * single-use secret inside the payload.
 */
import { createHash } from 'node:crypto';

/** Characters of base64url SHA-256 kept as the checksum. */
export const CHECKSUM_LEN = 6;
/** The JSON field the checksum travels in. Short, since codes get pasted. */
export const CHECKSUM_FIELD = 'ck';

/**
 * The checksum of a payload object, computed over its canonical JSON with
 * the checksum field removed, so adding the field cannot change it.
 */
export function checksumOfPayload(payload: Record<string, unknown>): string {
  const { [CHECKSUM_FIELD]: _drop, ...rest } = payload;
  return createHash('sha256').update(JSON.stringify(rest), 'utf8').digest('base64url').slice(0, CHECKSUM_LEN);
}

/** Return a copy of the payload carrying its checksum. */
export function withChecksum<T extends Record<string, unknown>>(payload: T): T & { ck: string } {
  return { ...payload, [CHECKSUM_FIELD]: checksumOfPayload(payload) } as T & { ck: string };
}

/**
 * Throw a plain-English error if the decoded payload was damaged in transit.
 *
 * A payload with no checksum field came from an older build and is accepted:
 * that is what lets a colleague who has not upgraded still pair with you.
 *
 * `label` names the thing for the message ("room invite" / "pairing code"),
 * and the message says what to do, because the only useful action is to get
 * a fresh code.
 */
export function assertIntact(payload: Record<string, unknown>, label: string): void {
  const got = payload[CHECKSUM_FIELD];
  if (typeof got !== 'string' || got === '') return; // older code: nothing to check
  if (got !== checksumOfPayload(payload)) {
    throw new Error(
      `This ${label} was damaged in transit (its checksum does not match, so some characters were ` +
        `lost or changed on the way). Nothing was joined. Ask for a fresh one and copy it whole - ` +
        `pasting from a file is safer than copying out of a chat message.`
    );
  }
}
