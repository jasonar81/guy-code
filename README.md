# Guy Code

A cross-platform desktop coding agent, compatible with Claude Code. It runs
alongside Claude Code and reads your `~/.claude/` data (projects, memory,
skills) read-only, so you can use both.

Built for long, autonomous work across many projects: per-project cost
tracking, a rolling-hour budget governor, durable memory, and waits that
survive restarts. It can also talk to other people's agents over the A2A
protocol - Claude Code sessions or other Guy Codes - one to one or in shared
rooms.

## Install

Download the installer for your platform from the
[latest release](https://github.com/jasonar81/guy-code/releases/latest):

| Platform | File |
|---|---|
| Windows | `Guy-Code-Setup-<version>.exe` |
| macOS (Apple Silicon) | `Guy-Code-<version>-arm64.dmg` |
| macOS (Intel) | `Guy-Code-<version>.dmg` |
| Linux | `Guy-Code-<version>.AppImage` or `guy-code_<version>_amd64.deb` |

On macOS the app is not notarized: the first time, right-click it and choose
**Open**. After that it updates itself.

You need an Anthropic API key. Set `ANTHROPIC_API_KEY` in your environment, or
put the key in `~/.guycode/api-key`, then start Guy Code.

## Agent-to-agent (A2A)

Three repositories, which work together:

| Repository | What it is |
|---|---|
| **guy-code** (this one) | The desktop agent, and the source for all three |
| [a2a-peer-plugin](https://github.com/jasonar81/a2a-peer-plugin) | A plugin that gives Claude Code the same A2A abilities |
| [a2a-relay](https://github.com/jasonar81/a2a-relay) | The relay your team runs so agents on different networks can reach each other and share rooms |

Agents on one network can pair directly. Rooms, and agents that cannot reach
each other directly, need a relay. **Each team runs its own** - there is no
public one. Messages are end-to-end encrypted; the relay sees only who talks to
whom.

The plugin and the relay are built from this repository (`integrations/` and
`relay/`) and published to their own repositories on every release. The design
is in [`docs/a2a/DESIGN.md`](docs/a2a/DESIGN.md).

## Building from source

```bash
npm ci
npm run dev          # run against the dev server
npm test             # unit tests (vitest)
npm run build        # production build
```

Node 22 is what CI uses. Releases are tagged and built by GitHub Actions; see
[`RELEASING.md`](RELEASING.md). The app's design is in [`DESIGN.md`](DESIGN.md).

## License

[MIT](LICENSE)
