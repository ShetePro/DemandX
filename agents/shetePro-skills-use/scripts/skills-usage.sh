#!/usr/bin/env bash
# Record skill usage per session and print the end-of-session summary.
# Author: shetePro
#
# Commands:
#   start                       begin a new session (auto-created by `record` when missing)
#   record <skill> [purpose]    append one skill usage record to the current session
#   summary                     print the current session summary as a markdown table
#   list                        list recorded sessions
#   end                         close the current session (prints the summary)
#
# Env:
#   SKILLS_USAGE_DIR   override the log directory (default: <git-root>/data/skills-usage)

set -euo pipefail

cmd="${1-}"
[ -n "$cmd" ] || {
  echo "usage: skills-usage.sh {start|record <skill> [purpose]|summary|list|end}" >&2
  exit 2
}
shift || true

root="$(git rev-parse --show-toplevel 2>/dev/null || pwd)"
dir="${SKILLS_USAGE_DIR:-$root/data/skills-usage}"
mkdir -p "$dir"
current="$dir/current"

mtime() {
  # GNU first (Linux), then BSD (macOS): `stat -f %m` on GNU means --file-system.
  stat -c %Y "$1" 2>/dev/null || stat -f %m "$1" 2>/dev/null || echo 0
}

new_session() {
  local base sid n=1
  base="$(date +%Y%m%d-%H%M%S)"
  sid="$base"
  while [ -e "$dir/$sid.tsv" ]; do
    n=$((n + 1))
    sid="$base-$n"
  done
  : >"$dir/$sid.tsv"
  printf '%s\n' "$sid" >"$current"
  printf '%s\n' "$sid"
}

ensure_session() {
  local sid age
  if [ ! -f "$current" ]; then
    new_session >/dev/null
    return
  fi
  sid="$(cat "$current")"
  if [ ! -f "$dir/$sid.tsv" ]; then
    new_session >/dev/null
    return
  fi
  # A pointer older than 12h belongs to a finished session: start a new one.
  age=$(( $(date +%s) - $(mtime "$current") ))
  if [ "$age" -gt 43200 ]; then
    new_session >/dev/null
  fi
}

cmd_start() {
  printf 'session: %s\n' "$(new_session)"
}

cmd_record() {
  local skill="${1-}" purpose="${2-}" sid ts clean
  if [ -z "$skill" ]; then
    echo "record requires a skill name" >&2
    exit 2
  fi
  ensure_session
  sid="$(cat "$current")"
  ts="$(date +%H:%M:%S)"
  clean="$(printf '%s' "$purpose" | tr '\t\n\r' '   ' | sed 's/  */ /g; s/^ //; s/ $//')"
  printf '%s\t%s\t%s\n' "$ts" "$skill" "$clean" >>"$dir/$sid.tsv"
  touch "$current"
  echo "recorded: $skill ($sid)"
}

cmd_summary() {
  local sid f
  ensure_session
  sid="$(cat "$current")"
  f="$dir/$sid.tsv"
  echo "session: $sid — $(wc -l <"$f" | tr -d ' ') record(s)"
  awk -F'\t' '
    {
      skill=$2; purpose=$3
      if (skill == "") next
      count[skill]++
      if (!(skill in seen)) { seen[skill]=1; order[++n]=skill; pur[skill]=purpose }
      else if (purpose != "") pur[skill]=pur[skill] "；" purpose
    }
    END {
      print "| Skill | 次数 | 用途 |"
      print "| --- | --- | --- |"
      for (i=1; i<=n; i++) {
        s=order[i]
        printf "| `%s` | %d | %s |\n", s, count[s], pur[s]
      }
    }
  ' "$f"
}

cmd_list() {
  local f
  for f in "$dir"/*.tsv; do
    [ -e "$f" ] || continue
    printf '%s — %s record(s)\n' "$(basename "$f" .tsv)" "$(wc -l <"$f" | tr -d ' ')"
  done
}

cmd_end() {
  cmd_summary
  rm -f "$current"
}

case "$cmd" in
  start) cmd_start ;;
  record) cmd_record "$@" ;;
  summary) cmd_summary ;;
  list) cmd_list ;;
  end) cmd_end ;;
  *)
    echo "unknown command: $cmd" >&2
    exit 2
    ;;
esac
