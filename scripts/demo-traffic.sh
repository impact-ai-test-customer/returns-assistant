#!/bin/sh
# Bound the whole process group, including Azure CLI and any stuck file or network I/O.
if [ "$#" -ne 1 ] || { [ "$1" != check ] && [ "$1" != once ]; }; then
  echo '{"ok":false,"error":"arguments"}'
  exit 2
fi
if result=$(timeout -k 2s 85s node "$(dirname "$0")/demo-traffic.ts" "$1" 2>/dev/null) && [ -n "$result" ]; then
  printf '%s\n' "$result"
else
  [ -n "$result" ] || result='{"ok":false,"error":"process_failed"}'
  printf '%s\n' "$result"
  exit 1
fi
