#!/usr/bin/env bash
#
# Blocks until an auto-run agent arms for a session, then prints the target it
# reported (host, PowerShell version, elevation).
#
# Run it in the FOREGROUND, in the same turn that handed over the arming code.
# A background task does not survive the end of your turn on every host (some
# start a fresh process per turn and kill what is still running), and nothing
# wakes you when one finishes, so "run it in the background and wait to be told"
# can end with [killed] and no notification.
#
# It returns within MAX seconds (default 540, under a typical 10 minute tool
# limit) either way:
#   armed          -> prints the session's autorun JSON (has "armed":true), exit 0
#   still waiting  -> prints {"armed":false,"still_waiting":true,...}, exit 2.
#                     Run it again while the arming code (15 min) is still valid.
#   gave up        -> prints {"armed":false,"gave_up":true,...} after 20 minutes.
#
#   bash ~/.claude/skills/tempshell-session/tempshell-wait-arm.sh <slug> [max_seconds]
#
set -euo pipefail

SLUG="${1:?usage: tempshell-wait-arm.sh <slug> [max_seconds]}"
MAX="${2:-540}"
# Which TempShell instance, and which token. TempShell is self-hosted, so there
# is no default: point these at your own instance.
#   TEMPSHELL_BASE, else ~/.claude/tempshell-base
#   TEMPSHELL_TOKEN, else ~/.claude/tempshell-token
BASE="${TEMPSHELL_BASE:-}"
[ -z "$BASE" ] && [ -f "$HOME/.claude/tempshell-base" ] && BASE="$(tr -d "[:space:]" < "$HOME/.claude/tempshell-base")"
if [ -z "$BASE" ]; then
  echo "no TempShell instance configured." >&2
  echo "  put its address (e.g. https://tempshell.example.com) in ~/.claude/tempshell-base, or set TEMPSHELL_BASE." >&2
  exit 1
fi

TOKEN="${TEMPSHELL_TOKEN:-}"
[ -z "$TOKEN" ] && [ -f "$HOME/.claude/tempshell-token" ] && TOKEN="$(tr -d "[:space:]" < "$HOME/.claude/tempshell-token")"
if [ -z "$TOKEN" ]; then
  echo "no tempshell API token found." >&2
  echo "  put one in ~/.claude/tempshell-token, or set TEMPSHELL_TOKEN." >&2
  echo "  point at your own instance with ~/.claude/tempshell-base or TEMPSHELL_BASE." >&2
  exit 1
fi

# Never longer than 20 minutes (the arming code itself lasts 15), and never
# longer than MAX for this call.
CAP=1200
[ "$MAX" -gt "$CAP" ] && MAX=$CAP
END=$(( $(date +%s) + MAX ))

while [ "$(date +%s)" -lt "$END" ]; do
  R="$(curl -s --max-time 20 -H "Authorization: Bearer $TOKEN" "$BASE/api/sessions/$SLUG/autorun" || true)"
  if printf '%s' "$R" | grep -q '"armed":true'; then
    printf '%s\n' "$R"
    exit 0
  fi
  sleep 5
done

if [ "$MAX" -lt "$CAP" ]; then
  printf '{"armed":false,"still_waiting":true,"note":"not armed yet; run this again while the arming code is valid"}\n'
  exit 2
fi
printf '{"armed":false,"gave_up":true,"note":"agent did not arm within 20 minutes"}\n'
