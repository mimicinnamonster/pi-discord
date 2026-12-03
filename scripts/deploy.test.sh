#!/usr/bin/env bash
#
# Standalone regression tests for the deploy preflight guard
# (scripts/lib/checkout-guard.sh) and the deploy tunables that decide when a
# healthy revision is declared failed. The repo has no shell test runner, so
# this is directly executable: ./scripts/deploy.test.sh
#
set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/checkout-guard.sh
. "$SCRIPT_DIR/lib/checkout-guard.sh"
# shellcheck source=lib/signal-unit.sh
. "$SCRIPT_DIR/lib/signal-unit.sh"

failures=0
checks=0

check() {
  local name="$1" expected="$2" actual="$3"
  checks=$((checks + 1))
  if [ "$actual" = "$expected" ]; then
    printf 'ok   %s\n' "$name"
  else
    printf 'FAIL %s\n     expected: %q\n     actual:   %q\n' "$name" "$expected" "$actual"
    failures=$((failures + 1))
  fi
}

# A modified tracked file must block the deploy: that work is genuinely at risk.
check "modified tracked file refuses" \
  "refuse" \
  "$(guard_verdict ' M src/index.ts' ' M src/index.ts')"

# Staged additions are tracked changes too.
check "staged tracked file refuses" \
  "refuse" \
  "$(guard_verdict 'A  src/new.ts' 'A  src/new.ts')"

# Untracked files alone must not block: a --ff-only pull cannot clobber them.
check "untracked only proceeds with count" \
  "proceed-untracked 2" \
  "$(guard_verdict '' '?? notes-a.md
?? notes-b.md')"

# Mixed tracked + untracked still refuses (the tracked change is the risk).
check "tracked plus untracked refuses" \
  "refuse" \
  "$(guard_verdict ' M src/index.ts' ' M src/index.ts
?? notes-a.md')"

# Clean tree proceeds.
check "clean tree proceeds" \
  "proceed-clean" \
  "$(guard_verdict '' '')"

# Untracked path extraction yields bare paths, in order, without the "?? " prefix.
check "untracked paths are stripped and ordered" \
  "prior-research-forth-native.md
research-cdda-4systems.md" \
  "$(untracked_paths '?? prior-research-forth-native.md
 M src/index.ts
?? research-cdda-4systems.md')"

# The boot smoke test must tolerate a slow cold start: a host under memory
# pressure has taken ~71 s to log in, which a 60 s window reported as a failed
# deploy and rolled back. The dry-run prints the poll window it would use.
smoke_window() {
  local out
  out="$("$SCRIPT_DIR/deploy.sh" --host dummy --dry-run 2>/dev/null)"
  printf '%s' "$out" | sed -n 's/.*journalctl -u [^ ]* for \([0-9]*\)s, requiring active.*/\1/p'
}

check "smoke timeout default tolerates a slow cold start" \
  "180" \
  "$(smoke_window)"

check "smoke timeout honours PI_DEPLOY_SMOKE_TIMEOUT" \
  "240" \
  "$(PI_DEPLOY_SMOKE_TIMEOUT=240 smoke_window)"

# The bot must be quiesced before the idle wait, not during it: without the drain
# signal a deploy races the turns, scheduled runs and replays the bot keeps
# starting, which is how it used to end up in "still busy" or --force.
drain_line() {
  "$SCRIPT_DIR/deploy.sh" --host dummy --dry-run 2>/dev/null \
    | grep -c 'drain: SIGUSR1 -> .*then wait for idle=1' || true
}

check "dry-run announces the drain before the idle wait" \
  "1" \
  "$(drain_line)"

# --force stays the escape hatch: no drain, no wait.
force_skips_drain() {
  "$SCRIPT_DIR/deploy.sh" --host dummy --dry-run --force 2>/dev/null \
    | grep -c 'drain: skipped (--force)' || true
}

check "--force skips the drain" \
  "1" \
  "$(force_skips_drain)"

# The drain signal must reach the main process without privilege. Over the
# non-interactive ssh session a deploy uses, systemctl(1)'s kill subcommand fails
# for a non-root deploy user with "Interactive authentication required", which
# left the deploy waiting on a drain that was never requested. The unit runs as
# the deploy user, so the MainPID is signalled directly.
drain_signal_line() {
  "$SCRIPT_DIR/deploy.sh" --host dummy --dry-run 2>/dev/null \
    | grep -c 'kill -USR1' || true
}

check "dry-run drains by signalling the MainPID" \
  "1" \
  "$(drain_signal_line)"

check "deploy.sh never shells out to the systemctl kill subcommand" \
  "0" \
  "$(grep -c 'systemctl kill' "$SCRIPT_DIR/deploy.sh" || true)"

# The snippet resolves and signals in one remote shell, so the pid it kills is
# the pid the unit reported. `sleep` stands in for the unit process: SIGUSR1
# terminates it, which proves the resolved pid was the one used.
fake_systemctl() {
  local dir="$1" pid="$2"
  printf '#!/bin/sh\nprintf "%%s\\n" %s\n' "$pid" >"$dir/systemctl"
  chmod +x "$dir/systemctl"
}

signal_outcome() {
  local sig="$1" reported="$2" dir pid rc alive
  dir="$(mktemp -d)"
  sleep 30 &
  pid=$!
  if [ "$reported" = "pid" ]; then reported="$pid"; fi
  fake_systemctl "$dir" "$reported"
  PATH="$dir:$PATH" bash -c "$(signal_snippet systemctl pi-discord "$sig")" >/dev/null 2>&1
  rc=$?
  sleep 0.3
  alive=dead
  if kill -0 "$pid" 2>/dev/null; then
    alive=alive
    kill "$pid" 2>/dev/null || true
  fi
  rm -rf "$dir"
  printf 'rc=%s process=%s' "$rc" "$alive"
}

check "signal snippet delivers SIGUSR1 to the MainPID the unit reports" \
  "rc=0 process=dead" \
  "$(signal_outcome USR1 pid)"

# A stopped unit reports MainPID 0. Signalling that would hit the whole process
# group (or fail obscurely), so the snippet must refuse loudly instead.
signal_refusal() {
  local dir rc err
  dir="$(mktemp -d)"
  fake_systemctl "$dir" "0"
  err="$(PATH="$dir:$PATH" bash -c "$(signal_snippet systemctl pi-discord USR1)" 2>&1)"
  rc=$?
  rm -rf "$dir"
  printf 'rc=%s %s' "$rc" "$(printf '%s' "$err" | grep -c 'SIGUSR1 not delivered' || true)"
}

check "a stopped unit fails loudly instead of signalling pid 0" \
  "rc=1 1" \
  "$(signal_refusal)"

printf '\n%s checks, %s failed\n' "$checks" "$failures"
[ "$failures" -eq 0 ] || exit 1
