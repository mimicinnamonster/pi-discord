# pi-discord

Discord bot for the pi coding agent.

## Getting Started

1. Clone the repository
2. Run `npm install`
3. Create `.env` with your `DISCORD_BOT_TOKEN`
4. Run `npm start`

## Development

- `npm run dev` - Run with auto-reload
- `npm test` - Run tests
- `npm run build` - Type-check

## Deployment via launchd (macOS)

Template files are provided:
- `com.pi-discord.plist.example` - LaunchAgent configuration
- `start-bot.sh.example` - Wrapper script

Copy and customize these files, then:
```bash
cp com.pi-discord.plist.example ~/Library/LaunchAgents/com.pi-discord.plist
cp start-bot.sh.example start-bot.sh  # Edit paths in start-bot.sh
launchctl load ~/Library/LaunchAgents/com.pi-discord.plist
```

## Deployment via systemd (Linux)

On Linux the bot runs as a `pi-discord.service` systemd unit, as a non-root user,
with runtime state in `~/.pi-discord/` rather than in the checkout. The checkout is
**pull-only** (public HTTPS remote, no credentials stored on the host), so updates
are pushed from a development machine and applied by fetching on the host.

See [Deployment (Linux systemd)](README.md#deployment-linux-systemd) for the unit
body, the required `ExecStart` / `PATH` / `--env-file-if-exists` and `Environment=`
gotchas, and the update procedure.

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `DISCORD_BOT_TOKEN` | Yes | Discord bot token |
| `DISCORD_DEBUG` | No | Enable debug logging (`true`) |
| `PI_DISCORD_SESSION_DIR` | No | Custom session directory (default: `~/.pi-discord/sessions`) |
| `PI_DISCORD_ORPHAN_WAKE_MAX_ATTEMPTS` | No | Failed orphan-wake attempts before the watchdog abandons one (default: `3`) |
| `PI_DISCORD_ORPHAN_WAKE_BACKOFF_MS` | No | Base backoff between orphan-wake attempts (default: `30000`) |

## Architecture

- `src/index.ts` - Main bot entry point with Discord client setup
- `src/session-store.ts` - Session management (pi agent sessions per channel)
- `src/drain.ts` - Deploy drain mode: `SIGUSR1` quiesces the bot (no new turns,
  jobs, replays or orphan wakes), `SIGUSR2` releases it, and the marker file it
  writes is what `scripts/deploy.sh` waits on before restarting
- `src/orphan-wake-delivery.ts` - Orphan-completion wake delivery: a wake that
  started a turn counts as delivered (the send settles at `agent_end`, so a
  settle timeout is not evidence of non-delivery), plus the bounded retry budget
  that stops a wake from being re-injected on every sweep
- `src/sweep-guard.ts` - Latch and hard ceiling for the 60s self-heal sweep: a
  sweep that overruns is abandoned so a fresh one can start, and a generation
  number keeps the dead sweep from clearing the new one's latch (an unbounded
  await in the sweep used to stop replay for every channel until restart)
- `src/user-turn-delivery.ts` - Bound on how long one user message may hold its
  channel's delivery slot, with a log line naming the released delivery
- `src/branch-manager.ts` - Discord reply tree ↔ pi session tree mapping
- `src/typing-manager.ts` - Typing indicator management
- `src/token-stats.ts` - Token utilization statistics
- `src/model-utils.ts` - Model search/filter utilities

## License

MIT
