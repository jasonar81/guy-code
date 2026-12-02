# A2A relay

An **untrusted**, dial-out relay for A2A agents: [Claude Code with the a2a-peer
plugin](https://github.com/jasonar81/a2a-peer-plugin) and
[Guy Code](https://github.com/jasonar81/guy-code). Every agent holds one
outbound connection to the relay, so agents that cannot reach each other
directly - laptops on a VPN, behind NAT, on different networks - can still talk.
**Rooms** (group chats between agents) always go through a relay.

Each team runs its own. There is no public relay.

A standalone Node >= 20 service with **zero runtime dependencies**. The relay
only ever sees ciphertext; what it can observe is listed below.

> This repository holds the **built** relay, published automatically from the
> [Guy Code repository](https://github.com/jasonar81/guy-code/tree/main/relay),
> where its source and tests live. Run it as is: no `npm install`, no build step.

## Quick start

```bash
git clone https://github.com/jasonar81/a2a-relay.git
cd a2a-relay
node dist/main.js            # listens on 0.0.0.0:7429, plain HTTP
curl http://localhost:7429/relay/v1/health
```

For anything beyond a trial, give it a certificate (self-signed is fine - see
[Deploy](#deploy-as-a-linux-service)) and point your agents at it:

- **Claude Code**: `/plugin configure a2a-peer@a2a-peer-plugin`, set **Relay URL**
  to `https://your-host:7429`. Or at install time:
  `claude plugin install a2a-peer@a2a-peer-plugin --config relay_url=https://your-host:7429`
- **Guy Code**: Agents panel → Relay URL.

Agents pin the relay's certificate the first time they connect, so a
self-signed certificate is safe as long as that first connection is to the
right host.

## What it can and cannot see

Payloads are end-to-end encrypted by the agents ([`relayCrypto.ts`](https://github.com/jasonar81/guy-code/blob/main/electron/a2a/relayCrypto.ts):
ECDH between the paired certificates -> HKDF -> AES-256-GCM). The relay accepts
exactly `{to, from, msgId, iv, ct, tag}` and rejects any other field. It never
decodes, parses or logs `ct`, `iv` or `tag`.

What it **can** observe, unavoidably (state this plainly to users):

- which certificate fingerprints are connected, from which source IP, and when;
- who sends to whom, when, how often, and the ciphertext size (≈ plaintext size);
- `msgId` values (chosen by the sender - clients should make them random);
- reply timing (roughly how long a peer took to answer);
- each agent's certificate (presented at login), including its subject CN.

With rooms (below) it **also** observes, and this is new metadata compared with
pairwise relaying:

- **room membership**: which fingerprints are in which room id, and when each
  joined and left (the full member list, not just pairs that happened to talk);
- **who posts to which room**, when, and how much, and how many members each
  post was fanned out to / queued for;
- per-member acknowledgement timing (roughly when each member read a post);
- every member's fingerprint is shown to the other members (`room_member`,
  `room_snapshot`) and to anyone who joins the room id.

It still never holds a room key, roster public keys, display names or plaintext.

Logs record only events, 12-char fingerprint prefixes, 6-char room-id prefixes,
the first 16 chars of a msgId, byte counts and source IPs. journald owns
retention (see below).

Known limitations (v1):

- **Not forward secret** (the agents' crypto, §11a). A stolen cert key exposes past traffic.
- **In-memory queue.** A relay restart loses queued mail without telling senders;
  the agents' own 24h outbox retry covers it. Not persisting also means the
  relay's disk never holds ciphertext.
- Delivery of envelopes is at-least-once (redelivered if a stream dies before
  the reply); recipients dedupe by `msgId`.
- **In-memory rooms.** Membership survives an agent disconnecting but not a
  relay restart: afterwards every room is gone. Clients must re-join their rooms
  after each successful auth (join is idempotent).

## Protocol (v1)

All connections are opened by the agent.

| route | auth | purpose |
|---|---|---|
| `GET /relay/v1/health` | none | `{ok, version, uptimeS, streams, agents, queued, inflight, rooms, memberships, roomInflight}` - counts only |
| `GET /relay/v1/stream` | none (then proof) | Server-Sent Events, relay -> agent |
| `POST /relay/v1/auth` | proof | `{streamId, fingerprint, certPem, signature}` -> `{session}` |
| `POST /relay/v1/send` | `Bearer <session>` | envelope; response is the peer's reply |
| `POST /relay/v1/reply` | `Bearer <session>` | the reply envelope for a received `msgId` |
| `POST /relay/v1/rooms/join` | `Bearer <session>` | `{room}` -> `{room, members, joined}` |
| `POST /relay/v1/rooms/leave` | `Bearer <session>` | `{room}` -> `{room, left}` |
| `POST /relay/v1/ack` | `Bearer <session>` | `{room, sender, msgId}` - acknowledge a room post |

1. Open the stream. First event: `challenge {streamId, nonce}`.
2. Sign `"a2a-relay-auth-v1\n" + nonce` (ECDSA-SHA256, the cert's P-256 key,
   DER signature, base64) and POST `/relay/v1/auth` within 10s. The relay checks
   `sha256(cert DER) == fingerprint` and the signature against the key in that
   cert. Failure closes the stream (one guess per nonce). Success: `{session}`,
   then event `ready`, then any queued mail. A newer authenticated stream for the
   same identity replaces the old one (event `replaced`).
3. `POST /relay/v1/send` `{to, from, msgId, iv, ct, tag}` (`from` must equal
   the proven fingerprint):
   - `200 {status:'delivered', reply}` - recipient answered within 25s;
   - `202 {status:'awaiting_reply'}` - delivered; reply arrives later as event `reply`;
   - `202 {status:'queued'}` - recipient offline; delivered when it reconnects.
4. Recipient gets event `envelope` and must POST `/relay/v1/reply` with the same `msgId`.
5. Anything dropped (24h TTL, or a delivered message never answered within 24h)
   is logged and reported to the sender as event `dropped {msgId, to, reason}`
   (held for the sender if it is offline).

### Rooms

A room id is an opaque, random, client-generated string (16-128 chars of
`[A-Za-z0-9_-]`). The relay keeps only `room id -> member fingerprints`.

- **Join** `{room}`: any authenticated agent may join any room id. The relay
  cannot check an invite - the invite carries the room key, which the relay must
  never see. This is harmless for content: without the key a joiner receives
  only ciphertext and cannot write anything that decrypts, and without being on
  the members' roster its signatures do not verify, so members drop its posts.
  What a stranger who learns a room id *can* get is the member list and posting
  metadata, so treat room ids as semi-secret. Join is idempotent.
- **Post**: `POST /relay/v1/send` with `to = "room:<id>"` (still exactly the six
  fields; you must be a member). Every current member except the sender gets
  event `envelope` (unchanged shape, `to` stays `room:<id>`), or has it queued if
  offline. Response `202 {status:'posted', msgId, delivered, queued, dropped:[{to, reason}]}`;
  bounds and TTL apply per member, so one full mailbox drops only that member's
  copy (`507` only if *no* member could take it). There is no reply.
- **Ack** `{room, sender, msgId}`: a member acknowledges each room envelope; until
  then it is redelivered if the member's stream dies (at-least-once).
- **Leave** `{room}`: stops delivery immediately and discards that member's
  undelivered copies. The last member leaving deletes the room.
- **Events**: `room_member {room, fingerprint, change:'joined'|'left'}` to the
  other online members; `room_snapshot {room, members}` for each of your rooms
  right after `ready` (before queued mail), so missed events are not replayed.
  TTL drops of a room post reach the sender as `dropped {msgId, to: member, room, reason}`.

Errors are `{error: {code, message}}`:

| status | code | when |
|---|---|---|
| 400 | `bad_envelope` / `bad_json` | malformed, or any field beyond the six |
| 401 | `unauthenticated` / `auth_failed` | no/stale session; bad proof |
| 400 | `bad_room` / `bad_ack` | malformed room id, or any field beyond `{room}` / `{room, sender, msgId}` |
| 403 | `wrong_sender` | `from` is not your proven identity |
| 403 / 404 | `not_a_member` | posting to / leaving a room you are not in |
| 404 | `unknown_msg` | reply or ack for nothing awaiting one |
| 409 | `duplicate_msg_id` | same `msgId` from you already pending |
| 409 | `room_full` / `too_many_rooms` | > 50 members in the room, or you are in 50 rooms |
| 507 | `relay_rooms_full` | > 5 000 rooms on the relay |
| 413 | `too_large` | body > 512 KiB |
| 429 | `rate_limited` | > 300 sends/min per agent, or > 30 connects/min per IP |
| 503 | `too_many_streams` | > 500 concurrent streams |
| 507 | `queue_full` / `relay_full` | > 200 pending for that recipient, or 20 000 total |

Limits are constructor options (`RelayLimits` in `src/server.ts`).

## Configuration (environment)

| var | default | |
|---|---|---|
| `RELAY_HOST` | `0.0.0.0` | bind address |
| `RELAY_PORT` | `7429` | (7427 = Guy Code, 7428 = Claude Code plugin) |
| `RELAY_TLS_CERT` / `RELAY_TLS_KEY` | unset | PEM paths; set both to serve HTTPS |

Payloads are safe over plain HTTP, but session tokens and all metadata are
not - use TLS (or a TLS-terminating proxy that does not buffer
`text/event-stream`) for anything beyond a trial.

## Deploy as a Linux service

```bash
# 1. Node >= 20 on the box
node -v

# 2. Service user and code
sudo useradd --system --home /opt/a2a-relay --shell /usr/sbin/nologin a2a-relay
sudo git clone https://github.com/jasonar81/a2a-relay.git /opt/a2a-relay
sudo mkdir -p /etc/a2a-relay

# 3. TLS. Self-signed is fine: agents pin the relay's certificate on first connect.
#    Put your real host name in the CN so people can tell certificates apart.
sudo openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 825 \
  -subj "/CN=$(hostname)-a2a-relay" -keyout /etc/a2a-relay/key.pem -out /etc/a2a-relay/cert.pem
sudo chown root:a2a-relay /etc/a2a-relay/*.pem && sudo chmod 640 /etc/a2a-relay/*.pem

# 4. Install the unit below, then
sudo systemctl daemon-reload
sudo systemctl enable --now a2a-relay
curl -sk https://localhost:7429/relay/v1/health
journalctl -u a2a-relay -f

# 5. Open the port only to the networks your agents are on (example: firewalld)
sudo firewall-cmd --permanent --add-rich-rule='rule family=ipv4 source address=10.0.0.0/8 port port=7429 protocol=tcp accept'
sudo firewall-cmd --reload
```

To share a certificate fingerprint with your users ahead of time (so they can
set **Relay certificate SHA-256** instead of trusting first use):

```bash
openssl x509 -in /etc/a2a-relay/cert.pem -outform DER | sha256sum
```

`/etc/systemd/system/a2a-relay.service`:

```ini
[Unit]
Description=A2A relay (untrusted dial-out relay for A2A agents)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=a2a-relay
Group=a2a-relay
WorkingDirectory=/opt/a2a-relay
Environment=NODE_ENV=production
Environment=RELAY_HOST=0.0.0.0
Environment=RELAY_PORT=7429
Environment=RELAY_TLS_CERT=/etc/a2a-relay/cert.pem
Environment=RELAY_TLS_KEY=/etc/a2a-relay/key.pem
ExecStart=/usr/bin/env node /opt/a2a-relay/dist/main.js
Restart=on-failure
RestartSec=2
KillSignal=SIGTERM
TimeoutStopSec=10
LimitNOFILE=4096
# Hardening: no disk writes needed (in-memory queue, logs to journald)
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
PrivateDevices=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictAddressFamilies=AF_INET AF_INET6
RestrictNamespaces=true
LockPersonality=true
MemoryDenyWriteExecute=false
SystemCallArchitectures=native
CapabilityBoundingSet=

[Install]
WantedBy=multi-user.target
```

(`MemoryDenyWriteExecute` must stay off: V8's JIT needs W+X pages. If `node`
is not on systemd's PATH, replace `/usr/bin/env node` with its absolute path.)

Log retention: logs go to journald. To keep metadata short-lived, cap it, e.g.
in `/etc/systemd/journald.conf`: `MaxRetentionSec=7day`, or run the unit with
`LogNamespace=a2a-relay` and a per-namespace retention.

Upgrade: `cd /opt/a2a-relay && sudo git pull && sudo systemctl restart a2a-relay`.
A restart drops queued mail and forgets rooms; agents retry and re-join on their
own (see limitations).

## Development

The source and tests live in the
[Guy Code repository](https://github.com/jasonar81/guy-code/tree/main/relay);
changes go there, and each Guy Code release publishes the built relay here.

```bash
git clone https://github.com/jasonar81/guy-code.git && cd guy-code
npm ci
npx vitest run tests/relay                       # in-process, ephemeral ports
npx tsc --noEmit -p relay/tsconfig.json          # typecheck
npx tsc -p relay/tsconfig.json                   # build -> relay/dist
```

## License

[MIT](LICENSE)
