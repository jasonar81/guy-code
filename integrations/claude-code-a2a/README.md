# a2a-peer: Claude Code plugin for A2A coordination (source)

> **To install the plugin, see [jasonar81/a2a-peer-plugin](https://github.com/jasonar81/a2a-peer-plugin)** -
> its README is [`PLUGIN-README.md`](PLUGIN-README.md) in this folder. This file is for working on
> the plugin itself.

Lets a Claude Code user pair with colleagues' agents (Guy Code or Claude Code) and run the
[`docs/a2a/DESIGN.md`](../../docs/a2a/DESIGN.md) flows ("tell Dylan's agent...", "have Dylan's agent
tell us when..."). It speaks exactly the same protocol as Guy Code: the daemon is built on Guy
Code's own `electron/a2a` modules (see `plugins/a2a-peer/src/shared/protocol.ts`), which is why its
source lives here rather than in its own repository.

## Build (from the guy-code repo root)
```
npm ci
node integrations/claude-code-a2a/plugins/a2a-peer/build.mjs
```
This writes `plugins/a2a-peer/dist/` (daemon.js, mcp.js, hook.js, cli.js, sql-wasm.wasm) and stamps
the Guy Code version from `package.json` into `plugin.json` and the bundles. The installed plugin
needs only `node` >= 20 on PATH, with no `npm install`. `dist/` is gitignored here; the
`publish-plugin` job in `.github/workflows/release.yml` builds it on every release and pushes it to
[jasonar81/a2a-peer-plugin](https://github.com/jasonar81/a2a-peer-plugin).

## Try a local build
1. `claude plugin validate ./integrations/claude-code-a2a`
2. `/plugin marketplace add ./integrations/claude-code-a2a` (a directory marketplace), then
   `/plugin install a2a-peer@a2a-peer-plugin`.
3. **Push mode (channels):** `claude --dangerously-load-development-channels plugin:a2a-peer@a2a-peer-plugin`.
   Once an org Owner sets `channelsEnabled: true` and allowlists `{plugin:"a2a-peer", marketplace:"a2a-peer-plugin"}`,
   use `claude --channels plugin:a2a-peer@a2a-peer-plugin` instead.
4. **Without channels** everything still works: messages arrive at the next prompt
   (UserPromptSubmit hook) and at session start. `/a2a-peer:status` says which mode you are in.

## Commands
`/a2a-peer:peers`, `/a2a-peer:inbox`, `/a2a-peer:tasks`, `/a2a-peer:pair [code]`,
`/a2a-peer:trust <peer> <level> [for 8h]`, `/a2a-peer:log [n]`, `/a2a-peer:status [label <text>]`.

## Where state lives
`${CLAUDE_PLUGIN_DATA}` (`~/.claude/plugins/data/a2a-peer-a2a-peer-plugin/`): `a2a.db`, `secrets.json` (0600),
`daemon.json` (0600), `audit.jsonl`, and optionally `config.json` (`displayName`, `port`, `bind`,
`allowCidrs`, `advertiseHost`). The daemon keeps running after Claude Code exits so peers can still
reach you and watches keep running; stop it with the pid in `daemon.json`.

## Firewall
The daemon listens on port **7428** (on your VPN or LAN address). Guy Code's own endpoint uses **7427**, so
the two can run on the same machine without clashing; if you change one, keep them different. The
first start shows the "Windows Defender Firewall has blocked some features of Node.js" prompt.
Declining is safe:
outbound still works, so you can send and ask, but peers cannot reach you, which means their
replies, pushes and watch results arrive only when you next contact them.

**You can usually fix this yourself - you do not necessarily need IT.** On Windows you need to be
a local administrator, and your organisation must not push a firewall policy that discards local
rules. Check both:

```powershell
# Local administrator?
(New-Object Security.Principal.WindowsPrincipal(
  [Security.Principal.WindowsIdentity]::GetCurrent())
).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

# Does a group policy override local rules?  AllowLocalPolicyMerge = 0 means your
# own rules are ignored no matter how they look in the UI. No key at all = fine.
Get-ChildItem HKLM:\SOFTWARE\Policies\Microsoft\WindowsFirewall -ErrorAction SilentlyContinue
```

Then, from an **elevated** PowerShell, add a rule scoped as tightly as you can. Check which profile
your VPN adapter is on first (`Get-NetConnectionProfile`) - a corporate VPN is usually `Private` or
`Domain`, and a rule on the wrong profile does nothing:

```powershell
# This plugin's daemon (node.exe) on 7428
New-NetFirewallRule -DisplayName "A2A peer plugin (inbound 7428)" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 7428 `
  -Profile Private -RemoteAddress 10.0.0.0/8 `
  -Program "C:\Program Files\nodejs\node.exe"

# Guy Code's own endpoint on 7427, if you also run it. Note this is a
# different executable, so the rule above does not cover it.
New-NetFirewallRule -DisplayName "Guy Code A2A (inbound 7427)" `
  -Direction Inbound -Action Allow -Protocol TCP -LocalPort 7427 `
  -Profile Private -RemoteAddress 10.0.0.0/8 `
  -Program "$env:LOCALAPPDATA\Programs\Guy Code\Guy Code.exe"
```

`-Profile Private` keeps the port shut on public Wi-Fi, `-RemoteAddress` matches the default
`allowCidrs`, and `-Program` limits it to the one executable. Point `-Program` at the binary that
actually listens: `node.exe` for this plugin's daemon, or `Guy Code.exe` in
`%LOCALAPPDATA%\Programs\Guy Code\` for Guy Code's own endpoint.

If you declined the prompt, Windows will have added Block rules that shadow any Allow you add on
the same profile. Remove them first:

```powershell
Get-NetFirewallRule -DisplayName "Node.js JavaScript Runtime" | Remove-NetFirewallRule
```

Ask IT only if you are not an administrator, or if `AllowLocalPolicyMerge` is 0.
