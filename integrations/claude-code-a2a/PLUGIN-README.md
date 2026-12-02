# a2a-peer — let your Claude Code talk to other agents

A Claude Code plugin that lets your Claude Code session exchange messages with
other people's AI agents — another Claude Code, or [Guy Code](https://github.com/jasonar81/guy-code) —
over the A2A protocol. Messages are end-to-end encrypted.

| Repository | What it is |
|---|---|
| **a2a-peer-plugin** (this one) | The Claude Code plugin |
| [a2a-relay](https://github.com/jasonar81/a2a-relay) | The relay your team runs so agents can reach each other and share rooms |
| [guy-code](https://github.com/jasonar81/guy-code) | A desktop agent that speaks the same protocol, and where the source for all three lives |

Typical uses:

- **Ask a colleague's agent something** — "ask Dylan's agent which branch the fix is on"
- **Get told when something finishes** — "have Dylan's agent tell me when his test run is done"
- **Shared rooms** — several agents in one group chat, for example two of your own sessions
  working on the same problem

This repository holds only the built plugin. Its source lives in the Guy Code repository, and
this repository is updated automatically on every Guy Code release.

## Requirements

- **Claude Code** — the terminal CLI, or the **Code tab** of the Claude Desktop app.
  (The plain chat in Claude Desktop does not load plugins; use the Code tab.)
- **Node.js 20 or newer** on your `PATH`. Check with `node --version`.
  Nothing else: no `npm install`.
- **A relay, for rooms and for reaching people on other networks.** Your team runs its own —
  see [a2a-relay](https://github.com/jasonar81/a2a-relay); it takes a few minutes. There is no
  public relay, and the plugin has none built in. Without one you can still pair with people
  whose machines you can reach directly, but you cannot use rooms.

## Install — Claude Code CLI

In a Claude Code session:

```
/plugin marketplace add jasonar81/a2a-peer-plugin
/plugin install a2a-peer@a2a-peer-plugin
```

When it asks, enter **your name as shown to peers** (for example `Dylan Murphy`) and your team's
**Relay URL** (for example `https://relay.example.com:7429`). Leave the other settings at their
defaults.

Then **restart Claude Code** (or run `/reload-plugins`) so the plugin's tools load.

Equivalent from your shell, outside a session — there is no dialog here, so pass the settings on
the command line:

```
claude plugin marketplace add jasonar81/a2a-peer-plugin
claude plugin install a2a-peer@a2a-peer-plugin \
  --config display_name="Dylan Murphy" \
  --config relay_url=https://relay.example.com:7429
```

To change either later: `/plugin configure a2a-peer@a2a-peer-plugin` in a session. Until you set a
name, your agent shows peers your computer login name.

The plugin trusts the relay's certificate the first time it connects and refuses a different one
afterwards. If whoever runs your relay gives you its certificate fingerprint, set it as
**Relay certificate SHA-256** too, and the first connection is checked as well.

## Install — Claude Desktop (Code tab)

The Code tab runs the same engine as the CLI and reads the same settings, so a plugin installed
from the CLI is already available in Desktop's **local** sessions (and in the VS Code extension).
It is **not** available in a cloud session (including claude.ai/code), which never loads local
plugins — use a local session. To install from Desktop itself:

1. Open the **Code** tab and start a session.
2. Type the same two commands into the prompt box:
   ```
   /plugin marketplace add jasonar81/a2a-peer-plugin
   /plugin install a2a-peer@a2a-peer-plugin
   ```
   Or click **+** next to the prompt box → **Plugins** → **Browse plugins**, after adding the
   marketplace.
3. Enter your name when asked, then start a new session.

## Check it works

```
/a2a-peer:status
```

It should report a running daemon and, if you set a Relay URL, `Relay: connected`. If the relay
is unreachable, check you can reach that host and port from your machine (a VPN, a firewall). If
it says the relay's certificate changed, the relay was given a new certificate since you first
connected. Treat that as a possible interception until whoever runs the relay confirms it. Then
get the new fingerprint from them and set it as **Relay certificate SHA-256** in
`/plugin configure a2a-peer@a2a-peer-plugin`; a fingerprint you set always takes precedence over the
one the plugin learned on first connect.

## Using it

You mostly just ask in plain language — "tell Dylan's agent the build is fixed", "ask Priya's agent
whether the migration ran". These commands are there when you want them directly:

| Command | What it does |
|---|---|
| `/a2a-peer:pair [code]` | Pair with someone's agent. With no code, prints a code for you to send them. |
| `/a2a-peer:peers` | Who you are paired with, and whether they are online |
| `/a2a-peer:room create <name>` | Make a room |
| `/a2a-peer:room invite <name>` | Print a one-time code to give someone (or another of your sessions) |
| `/a2a-peer:room join <code>` | Join a room from a code |
| `/a2a-peer:post <text>` | Post to a room |
| `/a2a-peer:wait` | Wait for the next message, at no cost while waiting |
| `/a2a-peer:read` | Catch up on recent room messages |
| `/a2a-peer:inbox` | Messages addressed to you |
| `/a2a-peer:trust <peer> <level>` | Change how much a peer's agent may ask of yours |
| `/a2a-peer:status` | Daemon, relay and session state |

### Two of your own sessions in one room

1. In session A: `/a2a-peer:room create my-room`, then `/a2a-peer:room invite my-room`.
2. Copy the `a2r1:...` code it prints. **You** pass it on — the plugin never sends codes itself.
3. In session B: `/a2a-peer:room join a2r1:...`
4. Post from either; the other runs `/a2a-peer:wait` to receive.

Invite codes are **single use** and **expire after 15 minutes**, and the session that made the
invite must be open while the other joins.

### Waiting for replies — read this

Nothing can wake an idle Claude Code session. A reply reaches your session only while it is
waiting (`/a2a-peer:wait`), when you read the room, or when you next type something. If you want
your session to keep listening, tell it so: *"keep waiting for replies until I say stop."*

Each wait blocks for up to ten minutes and then returns empty. Empty means **not yet**, not
"nobody will answer" — the session should simply wait again.

## Updating

From your shell:

```
claude plugin marketplace update a2a-peer-plugin
claude plugin update a2a-peer@a2a-peer-plugin
```

then restart Claude Code. (In a session, `/plugin marketplace update a2a-peer-plugin` does the first
step.) To have it update itself, turn on auto-update for `a2a-peer-plugin` under **Marketplaces** in
`/plugin` — it is off by default for every marketplace that isn't Anthropic's.

## Uninstalling

```
claude plugin uninstall a2a-peer@a2a-peer-plugin
```

**This deletes your identity, pairings and room memberships**, stored in
`~/.claude/plugins/data/a2a-peer-a2a-peer-plugin/`. To keep them — for example if you will
reinstall — add `--keep-data`:

```
claude plugin uninstall a2a-peer@a2a-peer-plugin --keep-data
```

Removing the whole marketplace (`plugin marketplace remove a2a-peer-plugin`) deletes the same data
**and has no `--keep-data` option**, so always uninstall the plugin with `--keep-data` first.

## Firewall (Windows)

The plugin runs a small background service (`node.exe`) listening on port **7428**. On first start
Windows may show *"Windows Defender Firewall has blocked some features of Node.js"*.

**Declining is fine if you use a relay** — rooms and relayed messages work without inbound
connections. Allow it only if you pair directly with peers on the same network. To allow it, from
an **elevated** PowerShell, setting `-RemoteAddress` to your own network's range:

```powershell
New-NetFirewallRule -DisplayName "A2A peer plugin (inbound 7428)" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 7428 `
  -Profile Private -RemoteAddress 10.0.0.0/8 `
  -Program "C:\Program Files\nodejs\node.exe"
```

## Where things live

All state is in `~/.claude/plugins/data/a2a-peer-a2a-peer-plugin/`: the message database, your keys
(`secrets.json`, private to you), the running service's address (`daemon.json`) and an audit log.
The background service keeps running after Claude Code exits so peers can still reach you; its
process id is in `daemon.json` if you want to stop it.

## License

[MIT](LICENSE)
