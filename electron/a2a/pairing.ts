/**
 * Pairing (design 4.3): one exchange per pair of people that yields a bearer
 * token in each direction and pins each side's certificate.
 *
 *   inviter A                                  redeemer B
 *   ---------                                  ----------
 *   createInvite() -> "a2a1:<base64url json>"  --(Slack / paste)-->
 *                                              redeemCode(code):
 *                                                fetch A's card, pinned to code.certSha256
 *                                                POST /a2a-pair {inviteId, inviteSecret,
 *                                                  myCardUrl, myCertSha256, myDisplayName,
 *                                                  tokenForYouToCallMe}
 *   acceptPair(): burn invite, store B  <------
 *   -> {tokenForMeToCallYou}            ------>  store A
 *
 * The invite secret is 128-bit, single use, expires after 15 minutes, is
 * stored only as a SHA-256 and compared in constant time (store.consumeInvite).
 * A leaked code after redemption is useless.
 */
import { timingSafeEqual } from 'node:crypto';
import { assertIntact, withChecksum } from './codeIntegrity';
import { A2AProtocolError } from './errors';
import { fingerprintOfPem, normaliseFingerprint } from './tls';
import { newToken, type A2AStore, type PeerRow } from './store';
import type { AgentKind, PairingCodePayload, PairRequest, PairResponse } from './types';
import { CertPinMismatchError, RELAY_SCHEME, baseUrlOf, fetchCard, redeemPairing, type PeerEndpoint, type RelayRoute } from './client';
import { relayPublicKeyOf } from './relayCrypto';

export const PAIRING_CODE_PREFIX = 'a2a1:';

export function encodePairingCode(p: PairingCodePayload): string {
  // withChecksum so a code damaged in copy-paste fails loudly rather than
  // decoding into a corrupt payload - see codeIntegrity.ts.
  return PAIRING_CODE_PREFIX + withChecksum(Buffer.from(JSON.stringify(p), 'utf8').toString('base64url'));
}

/** Decode and shape-check a pairing code. Throws a plain-English error on anything off. */
export function decodePairingCode(code: string): PairingCodePayload {
  // People paste codes out of Slack with surrounding quotes, backticks or line breaks.
  const s = String(code ?? '').replace(/[\s`'"]/g, '');
  if (!s.startsWith(PAIRING_CODE_PREFIX)) throw new Error('That is not an A2A pairing code (it should start with "a2a1:").');
  // OUTSIDE the try, so "damaged in transit" is not flattened into the
  // generic message below, and before decoding, because a truncated code
  // decodes cleanly and would pass the shape checks with a corrupt field.
  const payload = assertIntact(s.slice(PAIRING_CODE_PREFIX.length), 'pairing code');
  let p: PairingCodePayload;
  try {
    p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch {
    throw new Error('The pairing code is damaged (could not decode it). Ask for a fresh one.');
  }
  const fp = normaliseFingerprint(p?.certSha256);
  if (!p || typeof p.cardUrl !== 'string' || fp.length !== 64 || typeof p.inviteId !== 'string' || typeof p.inviteSecret !== 'string' || typeof p.expires !== 'number') {
    throw new Error('The pairing code is incomplete. Ask for a fresh one.');
  }
  try {
    const u = new URL(p.cardUrl);
    if (u.protocol !== 'https:' && u.protocol !== 'http:' && u.protocol !== RELAY_SCHEME) throw new Error('bad scheme');
    // relay://<fingerprint> must name the same identity the code pins.
    if (u.protocol === RELAY_SCHEME && normaliseFingerprint(u.host) !== fp) throw new Error('bad relay address');
  } catch {
    throw new Error('The pairing code has an invalid address in it.');
  }
  if (p.relayKey !== undefined && (typeof p.relayKey !== 'string' || p.relayKey.length > 1024)) throw new Error('The pairing code is damaged (bad relay key). Ask for a fresh one.');
  if (p.relayUrl !== undefined && typeof p.relayUrl !== 'string') throw new Error('The pairing code is damaged (bad relay URL). Ask for a fresh one.');
  if (new URL(p.cardUrl).protocol === RELAY_SCHEME && !p.relayKey) throw new Error('The pairing code is incomplete (no relay key). Ask for a fresh one.');
  return { ...p, certSha256: fp, displayName: String(p.displayName ?? '') };
}

export interface LocalIdentity {
  /** Our public card URL, e.g. https://10.30.1.23:7427/.well-known/agent-card.json */
  cardUrl: string;
  certSha256: string;
  /**
   * Our certificate PEM, sent to the other side during pairing so it can derive
   * the relay key (design 11a). Omitted only in insecure-HTTP tests.
   */
  certPem?: string;
  displayName: string;
  agentKind: AgentKind;
  /** The relay we are connected to, if any: invites then carry it so a redeemer can find us there. */
  relayUrl?: string;
}

/**
 * A peer's certificate PEM, accepted only when it hashes to the fingerprint
 * we pinned for them. Anything else (missing, unparsable, different cert)
 * gives null: the peer still pairs and works directly, but the relay reports
 * it unavailable with a re-pair hint (relayCrypto.relayAvailableForPeer).
 */
export function pinnedCertPem(pem: unknown, expectedFingerprint: string): string | null {
  if (typeof pem !== 'string' || !pem || pem.length > 16_384) return null;
  try {
    return fingerprintOfPem(pem) === normaliseFingerprint(expectedFingerprint) ? pem : null;
  } catch {
    return null;
  }
}

export function createInvite(store: A2AStore, me: LocalIdentity, ttlMs: number, now = Date.now()): { code: string; expires: number; inviteId: string } {
  const inv = store.createInvite(ttlMs, now);
  const code = encodePairingCode({
    cardUrl: me.cardUrl,
    certSha256: me.certSha256,
    inviteId: inv.inviteId,
    inviteSecret: inv.inviteSecret,
    expires: inv.expires,
    displayName: me.displayName,
    ...(me.relayUrl && me.certPem ? { relayUrl: me.relayUrl, relayKey: relayPublicKeyOf(me.certPem) } : {}),
  });
  return { code, expires: inv.expires, inviteId: inv.inviteId };
}

/** Same public key in a certificate and a relay-key string? */
function certCarriesKey(certPem: string, relayKey: string): boolean {
  try {
    const a = Buffer.from(relayPublicKeyOf(certPem), 'base64url');
    const b = Buffer.from(relayKey, 'base64url');
    return a.length === b.length && timingSafeEqual(a, b);
  } catch {
    return false;
  }
}

/**
 * Server side of POST /a2a-pair. Validates shape, burns the invite, and
 * stores the new peer at trust `inform`. `allowHttp` is true only when the
 * local endpoint itself runs with a2a.insecureHttp (tests).
 */
export async function acceptPair(
  store: A2AStore,
  req: PairRequest,
  me: LocalIdentity,
  opts: {
    allowHttp: boolean;
    now?: number;
    verifyPeerCard?: boolean;
    /**
     * Set when the request came through the relay: the sender fingerprint the
     * relay verified by signature. The request must name exactly that
     * identity and carry the matching certificate (it is how we will reach
     * them back), which replaces the card check below.
     */
    relayFrom?: string;
  }
): Promise<{ response: PairResponse; peer: PeerRow }> {
  const bad = (msg: string) => new A2AProtocolError(400, 'INVALID_REQUEST', msg);
  if (!req || typeof req !== 'object') throw bad('Body must be a pairing request object.');
  const fp = normaliseFingerprint(req.myCertSha256);
  if (fp.length !== 64) throw bad('myCertSha256 must be a SHA-256 hex fingerprint.');
  if (typeof req.tokenForYouToCallMe !== 'string' || req.tokenForYouToCallMe.length < 32 || req.tokenForYouToCallMe.length > 512) {
    throw bad('tokenForYouToCallMe must be a random token of at least 32 characters.');
  }
  let cardUrl: URL;
  try {
    cardUrl = new URL(String(req.myCardUrl));
  } catch {
    throw bad('myCardUrl is not a URL.');
  }
  const relayCard = cardUrl.protocol === RELAY_SCHEME;
  if (cardUrl.protocol !== 'https:' && !relayCard && !(opts.allowHttp && cardUrl.protocol === 'http:')) throw bad('myCardUrl must be https.');
  if (relayCard && normaliseFingerprint(cardUrl.host) !== fp) throw bad('A relay:// myCardUrl must name myCertSha256.');
  // A PEM that does not match the fingerprint the request names is a lie about
  // its own identity, like a card pin mismatch below. Checked before the invite
  // is burned. Absent is fine (older builds): no relay for that peer.
  const certPem = pinnedCertPem(req.myCertPem, fp);
  if (req.myCertPem !== undefined && req.myCertPem !== null && !certPem) throw bad('myCertPem does not match myCertSha256.');
  // Through the relay the sender's identity is the one the relay proved.
  if (opts.relayFrom !== undefined && normaliseFingerprint(opts.relayFrom) !== fp) throw bad('myCertSha256 is not the identity that sent this request through the relay.');
  // We could never reach a relay-only peer without its certificate.
  if ((relayCard || opts.relayFrom !== undefined) && !certPem) throw bad('Pairing through the relay needs myCertPem.');

  const check = store.consumeInvite(String(req.inviteId ?? ''), String(req.inviteSecret ?? ''), opts.now);
  if (check !== 'ok') {
    // Unknown and wrong-secret look the same from outside so the endpoint is not
    // an oracle for which invite ids exist.
    const msg =
      check === 'expired'
        ? 'This pairing code has expired (codes last 15 minutes). Ask for a fresh one.'
        : check === 'used'
          ? 'This pairing code has already been used. Ask for a fresh one.'
          : 'This pairing code is not valid.';
    const reason = check === 'expired' ? 'INVITE_EXPIRED' : check === 'used' ? 'INVITE_USED' : 'INVITE_INVALID';
    throw new A2AProtocolError(403, reason, msg);
  }

  // Best effort: confirm the redeemer's endpoint really presents the cert it
  // claims, and keep its card. A pin mismatch means the request is lying about
  // its own identity, so refuse. Unreachable is tolerated: inform traffic from
  // them to us still works, and the first call back will surface the problem.
  // (Skipped for relay pairings: there is no address to dial, and the relay
  // proof plus myCertPem already bind the request to that certificate.)
  let cardJson: string | null = null;
  if (opts.verifyPeerCard !== false && !relayCard && opts.relayFrom === undefined) {
    try {
      const card = await fetchCard({ baseUrl: baseUrlOf(cardUrl.toString()), certSha256: fp }, 3000);
      cardJson = JSON.stringify(card);
    } catch (e) {
      if (e instanceof CertPinMismatchError) {
        throw new A2AProtocolError(400, 'INVALID_REQUEST', 'Your endpoint does not present the certificate named in myCertSha256.');
      }
    }
  }

  const displayName = String(req.myDisplayName ?? '').slice(0, 80) || (relayCard ? `peer-${fp.slice(0, 8)}` : cardUrl.hostname);
  const agentKind: AgentKind = req.myAgentKind === 'guycode' || req.myAgentKind === 'claude-code' ? req.myAgentKind : 'other';
  const tokenForMeToCallYou = newToken();
  const peerId = store.allocatePeerId(displayName, cardUrl.toString());
  const peer = store.savePairedPeer({
    peerId,
    displayName,
    agentKind,
    cardUrl: cardUrl.toString(),
    certSha256: fp,
    tokenOut: req.tokenForYouToCallMe,
    tokenIn: tokenForMeToCallYou,
    cardJson,
    certPem,
    now: opts.now,
  });
  return {
    response: { tokenForMeToCallYou, displayName: me.displayName, agentKind: me.agentKind, ...(me.certPem ? { certPem: me.certPem } : {}) },
    peer,
  };
}

/**
 * Client side: redeem a code someone sent us. Returns the stored peer.
 *
 * `relayRoute` (node.ts) supplies the relay fallback when the code carries a
 * relay key: direct is still tried first, exactly as before, and the relay is
 * used only if the inviter is unreachable (or has no address at all).
 */
export async function redeemCode(
  store: A2AStore,
  code: string,
  me: LocalIdentity,
  now = Date.now(),
  relayRoute?: (p: PairingCodePayload) => RelayRoute | undefined
): Promise<PeerRow> {
  const p = decodePairingCode(code);
  if (now > p.expires) throw new Error('This pairing code has expired (codes last 15 minutes). Ask for a fresh one.');
  if (normaliseFingerprint(p.certSha256) === normaliseFingerprint(me.certSha256)) {
    throw new Error('That is your own pairing code. Send it to the other person instead.');
  }
  const ep: PeerEndpoint = { baseUrl: baseUrlOf(p.cardUrl), certSha256: p.certSha256, relay: relayRoute?.(p) };
  // Fetch the card first: it proves the pin before we send anything that matters.
  const card = await fetchCard(ep, 5000);
  const tokenForYouToCallMe = newToken();
  const res = await redeemPairing(ep, {
    inviteId: p.inviteId,
    inviteSecret: p.inviteSecret,
    myCardUrl: me.cardUrl,
    myCertSha256: me.certSha256,
    myDisplayName: me.displayName,
    myAgentKind: me.agentKind,
    tokenForYouToCallMe,
    ...(me.certPem ? { myCertPem: me.certPem } : {}),
  });
  if (!res || typeof res.tokenForMeToCallYou !== 'string' || res.tokenForMeToCallYou.length < 32) {
    throw new Error('The other agent answered the pairing request with something unexpected.');
  }
  // The code's relay key and the certificate the inviter returns must agree:
  // a code that pins one certificate but advertises another key is forged.
  if (p.relayKey && typeof res.certPem === 'string' && pinnedCertPem(res.certPem, p.certSha256) && !certCarriesKey(res.certPem, p.relayKey)) {
    throw new Error('The pairing code\'s relay key does not match the other agent\'s certificate. Ask for a fresh code.');
  }
  const certPem = pinnedCertPem(res.certPem, p.certSha256);
  if (new URL(p.cardUrl).protocol === RELAY_SCHEME && !certPem) {
    throw new Error('The other agent did not send its certificate, so it could never be reached through the relay.');
  }
  const displayName = String(res.displayName || p.displayName || card.name || new URL(p.cardUrl).hostname).slice(0, 80);
  const agentKind: AgentKind = res.agentKind === 'guycode' || res.agentKind === 'claude-code' ? res.agentKind : 'other';
  return store.savePairedPeer({
    peerId: store.allocatePeerId(displayName, p.cardUrl),
    displayName,
    agentKind,
    cardUrl: p.cardUrl,
    certSha256: p.certSha256,
    tokenOut: res.tokenForMeToCallYou,
    tokenIn: tokenForYouToCallMe,
    cardJson: JSON.stringify(card),
    // Only kept if it hashes to the pin from the code (and so matches the cert
    // the TLS connection just proved). Otherwise null: no relay for this peer.
    certPem,
    now,
  });
}
