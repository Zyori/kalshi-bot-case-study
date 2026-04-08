#!/usr/bin/env bash
#
# Kill ALL bot and dashboard processes.
# Usage: ./stop.sh
#
set -euo pipefail
cd "$(dirname "$0")"

BOT_PORT=3456
DASHBOARD_PORT=5173

echo "=== Stopping all processes ==="

# Kill by PID files
for pidfile in bot.pid dashboard/bot.pid; do
  if [ -f "$pidfile" ]; then
    pid=$(cat "$pidfile")
    if kill -0 "$pid" 2>/dev/null; then
      echo "  Killing PID $pid (from $pidfile)"
      kill "$pid" 2>/dev/null || true
      sleep 1
      kill -9 "$pid" 2>/dev/null || true
    fi
    rm -f "$pidfile"
  fi
done

# Kill any remaining bot processes
pids=$(pgrep -f "node.*dist/index\.js" 2>/dev/null || true)
if [ -n "$pids" ]; then
  echo "  Killing leftover bot processes: $pids"
  echo "$pids" | xargs kill 2>/dev/null || true
  sleep 1
  echo "$pids" | xargs kill -9 2>/dev/null || true
fi

# Kill any remaining dashboard processes
for pattern in "vite.*dashboard" "tsx.*dashboard/serve" "tsx.*serve.ts" "node.*serve.ts"; do
  pids=$(pgrep -f "$pattern" 2>/dev/null || true)
  if [ -n "$pids" ]; then
    echo "  Killing $pattern: $pids"
    echo "$pids" | xargs kill 2>/dev/null || true
  fi
done

# Kill anything still holding the live ports
for port in "$BOT_PORT" "$DASHBOARD_PORT"; do
  pids=$(lsof -ti :"$port" 2>/dev/null || true)
  if [ -n "$pids" ]; then
    echo "  Killing processes on port $port: $pids"
    echo "$pids" | xargs kill 2>/dev/null || true
  fi
done

sleep 1

# Final check
remaining=$(pgrep -f "node.*dist/index\.js" 2>/dev/null || true)
if [ -n "$remaining" ]; then
  echo "  Force killing stubborn processes: $remaining"
  echo "$remaining" | xargs kill -9 2>/dev/null || true
fi

for port in "$BOT_PORT" "$DASHBOARD_PORT"; do
  remaining=$(lsof -ti :"$port" 2>/dev/null || true)
  if [ -n "$remaining" ]; then
    echo "  Force killing stubborn processes on port $port: $remaining"
    echo "$remaining" | xargs kill -9 2>/dev/null || true
  fi
done

echo "  All stopped."
