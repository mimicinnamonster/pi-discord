# pi-discord 🎮💬

**Discord bot integration for [pi coding agent](https://github.com/mimicinnamonster/pi-coding-agent).**

Turn any Discord channel (DM, thread, or server text channel) into a full pi coding agent session. Send messages, ask questions, run code, review files — the agent responds directly in Discord, with thinking indicators, tool execution tracking, and multi-message output.

## Features

### 🧠 Full Agent Session per Channel
Each Discord channel gets its own isolated pi agent session with persistent history (survives bot restarts).

### 🔧 Live Tool Execution
See what the agent is doing in real-time — running tools, thinking, handling errors — all streamed to Discord.

### 🖼️ Image Support
Send images as Discord attachments — the agent can see and analyze them. Local files can
be inspected with the built-in `look_at_file` tool.

Images are **automatically downscaled/compressed** before being sent to the model
(max 1568px long edge, ~1MB, JPEG quality 80) so large photos don't bloat the request
payload — heavy multimodal requests made some providers (e.g. opencode-go) drop the
stream mid-generation. Files with an image extension but no real image content (e.g. an
HTML 404 page saved as `.jpg`) are rejected with a clear error instead of a provider 400.
If resizing is unavailable it falls back to the original image.

### 🧠 Channel Memory (`remember` tool)
The agent has a `remember` tool for persistent per-channel memory: whatever the
agent is told to remember is stored keyed by **Discord channel**, not pi session
UUID, so it survives bot restarts, `/session`, `/clear`, `/compact`, `/resume`,
`/fork` and reply-based forks within the same channel. The memory is injected
into the system prompt at the start of every turn via the official
`before_agent_start` extension hook. Legacy `memory-<sessionId>.json` sidecars
from earlier versions are migrated automatically on startup.

### 🎛️ Model-controlled Thinking (`thinkingmode` tool)
The model can raise or lower its own thinking/reasoning effort with the
`thinkingmode` tool (default: `off` — it only escalates for genuinely complex
tasks). The chosen level and the enable flag are persisted per Discord channel;
`/thinkingmode on|off` controls whether the model may change its own level, and
`/hide thinkingmode` suppresses its notifications.

### ⏰ Scheduled Prompts
Cron jobs (configured via the `pi-schedule-prompt` extension) fire into the channel's
session and stream the response to Discord. The bot keeps sessions alive for channels
with enabled jobs and **catches up runs missed while the bot was offline** (crash,
`/kill`, laptop battery): shortly after startup and every minute it checks for jobs
whose `nextRun` passed, advances the schedule *before* delivering (so a crash can't
duplicate a run), and retries on delivery failure. Unhandled exceptions/rejections are
logged and swallowed instead of killing the bot — scheduled jobs survive process hiccups.

### ⌨️ Persistent Typing Indicator
The "typing…" indicator stays visible for the entire turn instead of fading after ~10s:
it re-triggers every 7s (safely under Discord's 5s rate limit, before the 10s expiry)
and stops on `agent_end`, on failure, or via a 30-minute dead-man timer that guards
against a turn dying without a clean end event. It shows immediately for real prompts,
and stays up through tool calls, bash commands, retries, and long generations.

### 🌿 Branching & History
- **Reply branching** — reply to any previous bot message to fork the conversation
- **`/fork [label]`** — snapshot the current session (resumable via `/resume`) and continue in a full-context copy
- **`/label` / `/labels`** — bookmark any point in the conversation
- **`/merge`** — merge changes from a branch into the current thread
- **`/summary`** — preview what would be merged

### ⌨️ Slash Commands
| Command | Description |
|---|---|
| `/model [name]` | Switch AI model (e.g. `/model anthropic/claude-sonnet-4`) |
| `/models [query]` | List/search available models |
| `/thinking [level]` | Set thinking/effort level |
| `/thinkingmode on\|off` | Allow/prevent the model from changing its own thinking level via the `thinkingmode` tool |
| `/session` | Show session stats (messages, tokens, cost) |
| `/stats` | Show token utilization & delta |
| `/settings` | Show current agent settings |
| `/hide thinking\|tools\|thinkingmode` | Hide thinking/tool/thinking-mode-notification blocks in this channel |
| `/show thinking\|tools\|thinkingmode` | Show thinking/tool/thinking-mode-notification blocks in this channel |
| `/cwd [path]` | View/change working directory |
| `/queue [prompt]` | Queue a prompt for after current task |
| `/clear` | Reset session (start fresh) |
| `/reload` | Reload extensions, skills, and themes |
| `/fork [label]` | Snapshot current session and continue in a full-context copy (pre-fork state resumable via `/resume`) |
| `/label [name]` | Label current position |
| `/labels` | List all labels |
| `/merge [name]` | Merge from a label or reply |
| `/summary [name]` | Summarize branch changes |
| `/help` | Show all commands |
| `/exit` | Shut down the bot |
| `/stop` | Stop current agent operation |

### 💻 Bash Integration
- `!command` — run a bash command (added to agent context)
- `!!command` — run a bash command (hidden from agent context)

## Quick Start

### Prerequisites
- [Node.js](https://nodejs.org) >= 22.19
  With [mise](https://mise.jdx.dev), the pinned version is picked up automatically from `.mise.toml` — run `mise trust` once if prompted.
- A [Discord bot token](https://discord.com/developers/applications)
- pi coding agent configuration (API keys set up via `pi` CLI)

### Setup

```bash
# Clone and install
git clone https://github.com/mimicinnamonster/pi-discord.git
cd pi-discord
npm install

# Configure your bot token
export DISCORD_BOT_TOKEN="your-token-here"

# Run
npm start
```

### Discord Bot Setup
1. Go to [Discord Developer Portal](https://discord.com/developers/applications)
2. Create a new application and bot
3. Enable these **Privileged Gateway Intents**:
   - `MESSAGE CONTENT INTENT`
   - `SERVER MEMBERS INTENT` (optional, for guild features)
4. Invite the bot with `bot` scope and these permissions:
   - Send Messages
   - Read Message History
   - Attach Files
   - Use External Emojis (optional)

### Environment Variables

| Variable | Required | Default | Description |
|---|---|---|---|
| `DISCORD_BOT_TOKEN` | ✅ Yes | — | Discord bot token |
| `DISCORD_DEBUG` | No | `false` | Enable debug logging |
| `PI_DISCORD_SESSION_DIR` | No | `~/.pi-discord/sessions` | Custom session storage path |

## Deployment (macOS launchd)

Template files are included for running as a LaunchAgent:

```bash
cp com.pi-discord.plist.example ~/Library/LaunchAgents/com.pi-discord.plist
cp start-bot.sh.example start-bot.sh
# Edit start-bot.sh with your paths and token
launchctl load ~/Library/LaunchAgents/com.pi-discord.plist
```

### ⚠️ Calendar access (ical) when running under launchd

When the bot runs as a launchd LaunchAgent, macOS attributes any EventKit/Calendar
request (e.g. the `ical` CLI used by agent sessions) to the **Node.js** binary —
the process that launchd spawns. Node is a hardened-runtime binary, and macOS
**auto-denies** Calendar access for hardened-runtime binaries unless they carry the
`com.apple.security.personal-information.calendars` entitlement.

The fix is to re-sign Node with that entitlement (plus Reminders):

```bash
./scripts/re-sign-node.sh
```

This re-signs the Node binary ad-hoc with the Calendar/Reminders entitlements,
enabling the one-time macOS permission prompt (click **Allow** on the
"node wants to access your calendar" dialog).

> **Caveat:** any Node update or reinstall (e.g. `mise upgrade node`) overwrites
> the signature and silently breaks calendar access again. Re-run
> `./scripts/re-sign-node.sh` after every Node update.

## Deployment (Linux systemd)

Run the bot as a systemd service so it comes back after a crash or reboot. Two
shapes work — pick whichever matches how the host is administered:

- **System unit** — install to `/etc/systemd/system/pi-discord.service` with
  `User=<user>`, then `sudo systemctl restart pi-discord`.
- **User unit** — install to `~/.config/systemd/user/pi-discord.service`, then
  `systemctl --user restart pi-discord`. Needs `loginctl enable-linger <user>`,
  otherwise it only runs while that user is logged in.

Minimal unit body:

```ini
[Unit]
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=<user>
WorkingDirectory=/home/<user>/Projects/pi-discord
ExecStart=<node-bin> --env-file-if-exists=.env src/index.ts
Environment=PATH=<mise-shims>:<pi-bin>:/usr/local/bin:/usr/bin:/bin
Environment=PI_DISCORD_BOT=1
# Cron expressions for scheduled prompts are evaluated in this zone. Without it
# the host's UTC applies, so "0 0 7 * * 1-5" fires at 08:00/09:00 Amsterdam.
Environment=TZ=Europe/Amsterdam
Environment=PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT=<pi-coding-agent-root>
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
```

> **User unit:** drop `User=<user>` (the user manager ignores it) and set
> `WantedBy=default.target`. A `multi-user.target` unit enabled with
> `systemctl --user` is linked into a target the user manager never reaches, so it
> silently never starts at boot.

> **Timezone:** keep `Environment=TZ=Europe/Amsterdam`. `pi-schedule-prompt` has
> no timezone option and evaluates cron expressions in the process zone, so on a
> UTC host a job written as `0 0 7 * * 1-5` otherwise fires at 08:00 (winter) /
> 09:00 (summer) local time. The catch-up path in `src/schedule-catchup.ts` uses
> the same process zone, so the two agree.

### Unit gotchas

- **`ExecStart` must use an absolute node path, not `node`.** systemd's PATH does
  not include the mise shims dir, and the shim resolves its version from the
  checkout's `.mise.toml` — so this path has to track that pin.
- **`--env-file-if-exists=.env` is required.** `src/index.ts` reads
  `process.env.DISCORD_BOT_TOKEN` directly with no dotenv; without the flag the
  process exits 1 with "DISCORD_BOT_TOKEN environment variable is required".
- **`PATH` must still contain the mise shims and the `pi` bin dir**, even though
  `ExecStart` is absolute: the bot spawns child agent processes that shell out to
  `node`, `npm`, and `git`.
- **`PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT` must be set** to the absolute path
  of the local `@earendil-works/pi-coding-agent` install. pi-subagents cannot
  infer it from `argv[1]` in an embedded-SDK process, and otherwise fails every
  delegation with `ERR_MODULE_NOT_FOUND`.
- **Set `PI_DISCORD_BOT=1`** so a global `parent-tools-lockdown` extension, if one
  is installed, skips this process — the bot locks its own parent tool set in code.
- Runtime state (`sessions/`, plus per-feature state such as `email-state.json`)
  lives in `~/.pi-discord/`, outside the checkout, so redeploys never touch it.

### Deploying updates

The server checkout is **pull-only**:

```bash
cd ~/Projects/pi-discord
git pull --ff-only
sudo systemctl restart pi-discord   # or: systemctl --user restart pi-discord
```

`origin` is the public HTTPS URL, so the host needs no SSH key and stores no
credentials. Anonymous HTTPS is read-only by design — push from a development
machine, not from the server.

**Deploy with the script, not by hand.** `scripts/deploy.sh` runs from a
development machine, drives the whole sequence over ssh, and refuses to leave the
host on a revision that does not boot:

```bash
./scripts/deploy.sh --host oracle                  # pull, gate, restart, verify
./scripts/deploy.sh --host oracle --dry-run        # print the ssh commands only
./scripts/deploy.sh --host oracle --max-wait 600   # wait longer for in-flight runs
./scripts/deploy.sh --host oracle --force          # restart even if a run is live
./scripts/deploy.sh --host oracle --skip-build     # skip the tsc gate
./scripts/deploy.sh --host oracle --state-marker /tmp/draining  # non-default marker
```

The readiness poll waits 180 s by default, because systemd reports the start
before Node has finished loading and a memory-tight host can take over a minute
to log in. A window that is too short false-fails a healthy deploy and rolls it
back, so raise it for a slower host instead of re-running:

```bash
PI_DEPLOY_SMOKE_TIMEOUT=300 ./scripts/deploy.sh --host oracle
```

It goes, in order: refuse a dirty remote checkout (never stashes or commits
there) → **drain** the bot and wait for it to confirm it is idle → record the
current HEAD as the rollback point → `git pull --ff-only` → `npm run build` (the
`tsc` gate) → restart → poll for a `Bot is ready` / `Bot logged in` line written
*after* the restart → on failure `git reset --hard` the old revision, restart it,
and exit non-zero.

#### Drain: the bot stops working while it is being replaced

Waiting for idle is not enough on its own — the bot keeps *starting* work during
the deploy window (turns, scheduled jobs, parked-message replays, orphan wakes),
so the guard used to time out ("still busy after 300s") or the deploy fell back
to `--force` and killed a run whose completion could then never be announced.

So `deploy.sh` first sends `SIGUSR1` to the unit. The bot then:

- refuses to start anything new — user messages are parked to the durable
  pending-message store, and queued prompts, scheduled catch-ups, parked replays,
  orphan wakes and the self-heal sweep all stand down (each logs `[drain] skipped …`)
- lets whatever is already running finish, and stops typing indicators
- publishes `~/.pi-discord/draining` (`$PI_DISCORD_STATE_DIR` overrides) with
  `draining=1`, `pid`, `sinceMs`, `updatedMs`, `idle`, `reason`, refreshed every 2 s

The deploy waits for `idle=1`, which is the bot's own verdict over live work only:
active turn, subagent child, tool call in flight, held delivery slot, unsent
replies. Parked messages, the `/queue` list and scheduled jobs are **not** part of
it — they are durable and replay in the next process, so waiting for them would
block the deploy on exactly the work that is safe to postpone.

Safety properties, in order of importance:

- `SIGUSR2` un-drains. `deploy.sh` sends it on any exit before the restart, so a
  failed preflight or build gate never leaves the bot refusing messages.
- A marker that stops advancing is read as "the process is not polling" after
  `PI_DEPLOY_DRAIN_STALE_MS` (default 15000) and the deploy proceeds to the
  restart — a wedged run can cost `--max-wait`, never more.
- A revision without drain support is detected before the pull (`grep SIGUSR1` in
  the remote checkout) and falls back to `restart-when-idle.sh` instead of
  signalling a process whose default SIGUSR1 action is to terminate.
- The new process clears a stale marker on startup.
- `--force` skips the drain entirely and restarts immediately.

Both middle gates matter because the unit runs `node src/index.ts` directly
(Node type stripping, no compiled output). `tsc` catches syntax Node's strip-only
loader rejects — a parameter property once crash-looped the unit until systemd
refused to keep restarting it — and the readiness poll catches everything `tsc`
cannot see. `systemctl is-active` alone is not proof: it still reports `active`
for a process that crashed after startup.

**Never restart while a subagent run is in flight.** A background run reports its
result through the process that started it; restarting mid-run kills the runner
before it can announce anything, which leaves a completion nobody is waiting for
(the bot then stays silent until someone prompts it). Draining prevents this by
letting the run finish, and for the paths outside a deploy the guard is also
usable on its own:

```bash
./scripts/restart-when-idle.sh                 # waits, then restarts
./scripts/restart-when-idle.sh --dry-run       # just report what is in flight
./scripts/restart-when-idle.sh --check-only    # wait for idle, do not restart
./scripts/restart-when-idle.sh --max-wait 600  # wait longer
./scripts/restart-when-idle.sh --force         # restart anyway
```

It reads the async-run store (`$PI_SUBAGENTS_TEMP_ROOT`, else
`<tmpdir>/pi-subagents-<scope>/async-subagent-runs`) and only waits on runs that
are `queued`/`running` **with a live pid** — a stale record never blocks the
restart that would clear it.

### Diagnosing a hang

A wedged run shows up as the bot going quiet while every new message is answered
with 🛑 *Interrupted by user*. The self-heal sweep recovers these on its own and
every recovery logs a `[watchdog]` line, including a snapshot of the outstanding
subagent runs (`runId`, `state`, `pid`, `pidAlive`, `ageMs`) — that line names
the child that pinned the settle path.

When the journal is not enough, capture the live state. The process is idle by
definition (it is parked on a promise), so CPU profiling proves nothing and
`gdb -p <pid> -batch -ex bt` only shows `epoll_wait`.

```ini
# in the unit — quote it: systemd splits an unquoted Environment= on spaces
Environment="NODE_OPTIONS=--report-on-signal --report-signal=SIGUSR2 --report-directory=/var/lib/pi-discord/reports"
ExecStartPre=/bin/mkdir -p /var/lib/pi-discord/reports
```

```bash
kill -USR2 <bot pid>        # writes report.<date>.<pid>.0.001.json
jq '.libuv[] | select(.is_active) | {type, localEndpoint, remoteEndpoint, firesInMsFromNow}' \
  /var/lib/pi-discord/reports/report.*.json
```

The `libuv` section is what matters: an active TCP write/listen handle on a
provider socket with no matching progress is the fingerprint of a stalled
stream. `javascriptStack` is present but usually empty for a signal-triggered
report — Node only fills it when the report comes from a JS error — so for the
actual parked frame use the inspector: start the unit with
`--inspect=127.0.0.1:9229` (or send `SIGUSR1`), attach, run `Debugger.pause`, then
read the stack plus `process._getActiveHandles()` and
`process._getActiveRequests()`.

### Background completions that never arrive

A subagent completion is delivered through the process that started the run. If
that process is gone — a restart mid-workflow, the case the deploy guard above
avoids — the notice is written to the transcript as a `subagent-notify` record
and no turn starts: the channel stays silent until someone prompts it.

The orphan-completion watchdog covers that case. On startup and on every sweep it
reads the channel transcript and wakes the session itself when either

- a `subagent-notify` record has no assistant message after it, or
- a finished run's end is newer than everything the transcript recorded (the
  completion was never announced at all).

Every wake logs `[watchdog] orphan completion run=<id> channel=<id> ageMs=<..>`
and is recorded in `~/.pi-discord/sessions/orphan-wakes.json`, so a restart cannot
announce the same completion twice. The wake states plainly when a run left no
result payload, instead of implying one exists.

## Architecture

```
┌─────────────┐     ┌──────────────┐     ┌──────────────┐
│  Discord    │────▶│  pi-discord  │────▶│  pi Agent    │
│  Client     │     │  (index.ts)  │     │  Session     │
└─────────────┘     └──────────────┘     └──────────────┘
                          │
                    ┌─────┴──────┐
                    │  Session   │
                    │  Store     │
                    │ (per chat) │
                    └────────────┘
```

- **`src/index.ts`** — Discord client setup, message routing, command handlers, scheduled-prompt keeper
- **`src/session-store.ts`** — pi session lifecycle (create, persist, restore), image validation
- **`src/branch-manager.ts`** — Discord reply tree ↔ pi session tree mapping
- **`src/typing-manager.ts`** — Typing indicator management (renewal + dead-man switch, respects rate limits)
- **`src/image-utils.ts`** — Image downscaling/compression for LLM payloads
- **`src/session-memory.ts`** — Channel-scoped `remember` memory persistence + system-prompt injection
- **`src/thinking-mode.ts`** — Channel-scoped `thinkingmode` tool (model-controlled thinking level)
- **`src/token-stats.ts`** — Token utilization tracking and alerts
- **`src/model-utils.ts`** — Model search and filtering

## Development

```bash
npm run dev           # Run with auto-reload
npm run dev:debug     # Run with debug logging + auto-reload
npm test              # Run tests
npm run test:run      # Run tests once
npm run build         # Type-check only
```

## License

MIT
