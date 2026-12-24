#!/usr/bin/env bash
# BOT_RESTART_SAFE_HEADER
#
# restart-bot-safely.sh — restart the Telegram bot only when the OpenCode server
# has no session with a turn in flight.
#
# Why: restarting the bot kills its SSE subscriptions and its in-memory stream
# state. A session that is mid-turn keeps working on the server, but its live
# stream (thinking bubbles, tool lines, partial answer) is cut in half and the
# final answer may be delivered without the preceding stream.
#
# Usage:
#   scripts/restart-bot-safely.sh                 # wait for idle, then restart
#   scripts/restart-bot-safely.sh --timeout 600   # give up waiting after 10 min
#   scripts/restart-bot-safely.sh --force         # restart now, even if busy
#   scripts/restart-bot-safely.sh --dry-run       # show what would happen
#   scripts/restart-bot-safely.sh --settle 60     # wait 60 s after the last turn
#                                                  (use this when the deploy itself
#                                                   runs from a live session: the
#                                                   bot needs time to stream the
#                                                   final message - 20 s was not
#                                                   enough, ses_dd667a6b, 2026-12-02)
#
# Environment:
#   OPENCODE_BOT_ENV     env file with OPENCODE_API_URL + credentials
#                        (default ~/.config/opencode-telegram-group-topics-bot/.env)
#   BOT_UNIT             systemd --user unit (default opencode-telegram.service)
#   POLL_INTERVAL_SEC    how often to re-check (default 5)
set -euo pipefail

ENV_FILE="${OPENCODE_BOT_ENV:-$HOME/.config/opencode-telegram-group-topics-bot/.env}"
BOT_UNIT="${BOT_UNIT:-opencode-telegram.service}"
POLL_INTERVAL_SEC="${POLL_INTERVAL_SEC:-5}"
# Default 45 s, not 0: a session reports "idle" before the bot has finished
# streaming its final message. Restarting in that gap truncates the answer on
# the user's screen (seen 2026-12-02: idle 07:19:12, final stream 07:19:30,
# restart 07:19:34 -> last sentence lost).
SETTLE_SEC="${SETTLE_SEC:-45}"
TIMEOUT_SEC=3600
FORCE=0
DRY_RUN=0

while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1 ;;
    --dry-run) DRY_RUN=1 ;;
    --timeout)
      shift
      TIMEOUT_SEC="${1:?--timeout needs a value in seconds}"
      ;;
    --settle)
      shift
      SETTLE_SEC="${1:?--settle needs a value in seconds}"
      ;;
    -h | --help)
      sed -n '2,28p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
  shift
done

# shellcheck disable=SC1090
set -a
. "$ENV_FILE"
set +a

API_URL="${OPENCODE_API_URL:-http://127.0.0.1:4096}"
API_USER="${OPENCODE_SERVER_USERNAME:-opencode}"
API_PASS="${OPENCODE_SERVER_PASSWORD:-}"

# The local server writes its password to its own env file; the bot reads it the
# same way, so do that here instead of duplicating the secret.
if [ -z "$API_PASS" ]; then
  SERVER_ENV="${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}/server.env"
  if [ -r "$SERVER_ENV" ]; then
    API_PASS="$(sed -n 's/^OPENCODE_PASSWORD=//p' "$SERVER_ENV" | head -n 1)"
    if [ -z "$API_PASS" ]; then
      API_PASS="$(sed -n 's/^OPENCODE_SERVER_PASSWORD=//p' "$SERVER_ENV" | head -n 1)"
    fi
  fi
fi

if [ -z "$API_PASS" ]; then
  echo "error: no server password (checked $ENV_FILE and ${OPENCODE_CONFIG_DIR:-$HOME/.config/opencode}/server.env)" >&2
  exit 1
fi

active_sessions() {
  curl -sS --max-time 10 -u "$API_USER:$API_PASS" "$API_URL/api/session/active"
}

describe() {
  local json="$1"
  # {"data":{"ses_abc":{"type":"running"},...}} -> "ses_abc, ses_def"
  jq -r '(.data // {}) | if length == 0 then "" else (keys | sort | join(", ")) end' <<<"$json"
}

echo "checking active sessions on $API_URL ..."
json="$(active_sessions)"

if [ -z "$(describe "$json")" ]; then
  echo "no session is running."
else
  if [ "$FORCE" -eq 1 ]; then
    echo "sessions still running (forced): $(describe "$json")"
  else
    echo "waiting for these sessions to finish: $(describe "$json")"
    waited=0
    while :; do
      sleep "$POLL_INTERVAL_SEC"
      waited=$((waited + POLL_INTERVAL_SEC))
      json="$(active_sessions)" || {
        echo "warning: could not query the server; still waiting" >&2
        continue
      }
      names="$(describe "$json")"
      if [ -z "$names" ]; then
        echo "all sessions idle after ${waited}s."
        break
      fi
      if [ "$waited" -ge "$TIMEOUT_SEC" ]; then
        echo "timed out after ${waited}s with sessions still running: $names" >&2
        echo "re-run with --force to restart anyway (their streams will be cut)." >&2
        exit 3
      fi
      printf '  %ss still running: %s\n' "$waited" "$names"
    done
  fi
fi

if [ "$SETTLE_SEC" -gt 0 ]; then
  echo "waiting ${SETTLE_SEC}s for in-flight deliveries to finish ..."
  sleep "$SETTLE_SEC"
fi

if [ "$DRY_RUN" -eq 1 ]; then
  echo "dry run: would run 'systemctl --user restart $BOT_UNIT'"
  exit 0
fi

echo "restarting $BOT_UNIT ..."
systemctl --user restart "$BOT_UNIT"
systemctl --user is-active "$BOT_UNIT"
echo "done."
