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

printf '\n%s checks, %s failed\n' "$checks" "$failures"
[ "$failures" -eq 0 ] || exit 1
