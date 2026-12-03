#!/usr/bin/env bash
#
# Deliver a signal to a systemd unit's main process.
#
# Why not systemctl(1)'s kill subcommand: over the non-interactive ssh session a
# deploy uses, it fails for a non-root deploy user with
#
#   Failed to kill unit pi-discord.service: Interactive authentication required
#
# The deploy then waits on a drain that was never requested and burns the whole
# --max-wait on a bot that was never asked to stop. The unit runs as the deploy
# user itself (a live check: `systemctl show pi-discord -p User --value` ->
# `ubuntu`, the same account the deploy ssh logs in as), so signalling the
# MainPID requires no privilege, and reading the MainPID needs none either.
#
# The pid is resolved and signalled inside a single remote shell snippet, so the
# dry-run prints exactly the command that would run and there is no window in
# which a stale pid could be used.

# Build the remote shell snippet that sends SIG$3 to $2's main process.
# $1 is the read-only systemctl invocation ("systemctl" or "systemctl --user").
#
# Fatal when the pid cannot be resolved: signalling an empty or literal `0` pid
# would either signal the whole process group or fail obscurely, and a drain
# that was never delivered must abort the deploy rather than quietly fall
# through to the idle wait.
signal_snippet() {
  local sysctl="$1" unit="$2" sig="$3"
  printf 'pid="$(%s show %s -p MainPID --value)"; case "$pid" in ""|0|*[!0-9]*) echo "deploy: SIG%s not delivered: %s MainPID is ${pid:-empty} (unit not running?) - nothing changed" >&2; exit 1;; esac; kill -%s "$pid"' \
    "$sysctl" "$unit" "$sig" "$unit" "$sig"
}
