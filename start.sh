#!/usr/bin/env bash
#
# Single-instance bot + dashboard launcher.
# Kills ALL existing bot/dashboard processes before starting new ones.
# Verifies single instance after launch — aborts if duplicates detected.
# Uses a lockfile to prevent concurrent starts.
# Rotates bot.log so prior session logs are always preserved.
# Usage: ./start.sh
#
set -euo pipefail
cd "$(dirname "$0")"

BOT_PORT=3456
DASHBOARD_PORT=5173
LOCKFILE=".bot.lock"
LOG_DIR="logs"
BOT_LOG="bot.log"
MAX_LOG_HISTORY=10

# === LOCKFILE — prevent concurrent start.sh invocations ===
if [ -f "$LOCKFILE" ]; then
  lock_pid=$(cat "$LOCKFILE" 2>/dev/null || true)
  if [ -n "$lock_pid" ] && kill -0 "$lock_pid" 2>/dev/null; then
    echo "FATAL: Another start.sh is running (PID $lock_pid). Aborting."
    exit 1
  fi
  echo "  Stale lockfile found (PID $lock_pid dead). Removing."
  rm -f "$LOCKFILE"
fi
echo $$ > "$LOCKFILE"
trap 'rm -f "$LOCKFILE"' EXIT

# === LOG ROTATION — never overwrite prior session logs ===
mkdir -p "$LOG_DIR"
if [ -f "$BOT_LOG" ] && [ -s "$BOT_LOG" ]; then
  timestamp=$(date +%Y%m%d-%H%M%S)
  mv "$BOT_LOG" "$LOG_DIR/bot-${timestamp}.log"
  echo "  Rotated bot.log → $LOG_DIR/bot-${timestamp}.log"

  # Prune old logs beyond MAX_LOG_HISTORY
  log_count=$(ls -1 "$LOG_DIR"/bot-*.log 2>/dev/null | wc -l | tr -d ' ')
  if [ "$log_count" -gt "$MAX_LOG_HISTORY" ]; then
    ls -1t "$LOG_DIR"/bot-*.log | tail -n +"$((MAX_LOG_HISTORY + 1))" | xargs rm -f
    echo "  Pruned old logs (keeping last $MAX_LOG_HISTORY)"
  fi
fi

echo "=== Killing existing processes ==="

# Kill by PID files — SIGTERM first, wait up to 10s for graceful shutdown
for pidfile in bot.pid dashboard/bot.pid; do
  if [ -f "$pidfile" ]; then
    pid=$(cat "$pidfile")
    if kill -0 "$pid" 2>/dev/null; then
      echo "  Sending SIGTERM to PID $pid (from $pidfile)"
      kill "$pid" 2>/dev/null || true
      # Wait up to 10s for graceful exit (writes summary, saves state)
      for i in $(seq 1 10); do
        if ! kill -0 "$pid" 2>/dev/null; then
          echo "  PID $pid exited gracefully after ${i}s"
          break
        fi
        sleep 1
      done
      # Force kill if still alive
      if kill -0 "$pid" 2>/dev/null; then
        echo "  PID $pid didn't exit gracefully — force killing"
        kill -9 "$pid" 2>/dev/null || true
        sleep 1
      fi
    fi
    rm -f "$pidfile"
  fi
done

# Kill any remaining bot processes — broad pattern to catch ANY way node was started
# Matches: node dist/index.js, npx ts-node, tsx, npm start, etc.
for pattern in \
  "node.*dist/index\.js" \
  "node.*src/index" \
  "ts-node.*index" \
  "tsx.*index" \
  "npm.*start.*kalshi" \
  "npx.*kalshi"; do
  pids=$(pgrep -f "$pattern" 2>/dev/null || true)
  if [ -n "$pids" ]; then
    echo "  Killing bot processes matching '$pattern': $pids"
    echo "$pids" | xargs kill 2>/dev/null || true
  fi
done

# Wait up to 10s for all bot processes to die
for i in $(seq 1 10); do
  remaining=$(pgrep -f "node.*dist/index\.js|node.*src/index|ts-node.*index|tsx.*index" 2>/dev/null || true)
  if [ -z "$remaining" ]; then
    [ "$i" -gt 1 ] && echo "  Bot processes exited after ${i}s"
    break
  fi
  sleep 1
done

# Force kill any survivors
remaining=$(pgrep -f "node.*dist/index\.js|node.*src/index|ts-node.*index|tsx.*index" 2>/dev/null || true)
if [ -n "$remaining" ]; then
  echo "  Force killing stubborn bot processes: $remaining"
  echo "$remaining" | xargs kill -9 2>/dev/null || true
  sleep 2
fi

# Kill any remaining dashboard processes
pids=$(pgrep -f "dashboard.*vite|vite.*dashboard" 2>/dev/null || true)
if [ -n "$pids" ]; then
  echo "  Killing leftover dashboard processes: $pids"
  echo "$pids" | xargs kill 2>/dev/null || true
fi

pids=$(pgrep -f "tsx.*dashboard/serve" 2>/dev/null || true)
if [ -n "$pids" ]; then
  echo "  Killing leftover dashboard serve processes: $pids"
  echo "$pids" | xargs kill 2>/dev/null || true
fi

# Kill anything holding the bot port
port_pid=$(lsof -ti :$BOT_PORT 2>/dev/null || true)
if [ -n "$port_pid" ]; then
  echo "  Killing process on port $BOT_PORT: $port_pid"
  echo "$port_pid" | xargs kill -9 2>/dev/null || true
fi

# Kill anything holding the dashboard port
port_pid=$(lsof -ti :$DASHBOARD_PORT 2>/dev/null || true)
if [ -n "$port_pid" ]; then
  echo "  Killing process on port $DASHBOARD_PORT: $port_pid"
  echo "$port_pid" | xargs kill -9 2>/dev/null || true
fi

# Wait for processes to die and ports to free
sleep 2

# Verify nothing left — hard fail if anything survives
remaining=$(pgrep -f "node.*dist/index\.js|node.*src/index|ts-node.*index|tsx.*index" 2>/dev/null || true)
if [ -n "$remaining" ]; then
  echo "  Force killing stubborn bot processes: $remaining"
  echo "$remaining" | xargs kill -9 2>/dev/null || true
  sleep 2
  # Check AGAIN
  remaining=$(pgrep -f "node.*dist/index\.js|node.*src/index|ts-node.*index|tsx.*index" 2>/dev/null || true)
  if [ -n "$remaining" ]; then
    echo "FATAL: Cannot kill bot processes: $remaining"
    echo "  Run 'kill -9 $remaining' manually and try again."
    exit 1
  fi
fi

remaining=$(pgrep -f "dashboard.*vite|vite.*dashboard" 2>/dev/null || true)
if [ -n "$remaining" ]; then
  echo "  Force killing stubborn dashboard processes: $remaining"
  echo "$remaining" | xargs kill -9 2>/dev/null || true
  sleep 1
fi

# Verify port is free
port_pid=$(lsof -ti :$BOT_PORT 2>/dev/null || true)
if [ -n "$port_pid" ]; then
  echo "FATAL: Port $BOT_PORT still in use by PID $port_pid after cleanup."
  echo "  Run 'kill -9 $port_pid' manually and try again."
  exit 1
fi

port_pid=$(lsof -ti :$DASHBOARD_PORT 2>/dev/null || true)
if [ -n "$port_pid" ]; then
  echo "FATAL: Port $DASHBOARD_PORT still in use by PID $port_pid after cleanup."
  echo "  Run 'kill -9 $port_pid' manually and try again."
  exit 1
fi

echo "  All clear."

echo ""
echo "=== Building ==="
npx tsc
echo "  Build complete."

echo ""
echo "=== Starting bot ==="
# Run node directly (not via npm start) so $! captures the real node PID.
# npm start forks a child — the PID we record would be the npm parent,
# which can die while the orphaned child keeps trading.
nohup sh -c 'exec node -r dotenv/config dist/index.js' >> "$BOT_LOG" 2>&1 < /dev/null &
BOT_PID=$!
disown "$BOT_PID" 2>/dev/null || true
echo "$BOT_PID" > bot.pid
echo "  Bot started, PID: $BOT_PID"

echo ""
echo "=== Starting dashboard ==="
cd dashboard
nohup sh -c 'exec ../node_modules/.bin/tsx serve.ts' > bot.log 2>&1 < /dev/null &
DASH_PID=$!
disown "$DASH_PID" 2>/dev/null || true
echo "$DASH_PID" > bot.pid
echo "  Dashboard started, PID: $DASH_PID"
cd ..

# === POST-LAUNCH VERIFICATION ===
echo ""
echo "=== Verifying single instance ==="
sleep 3

# 1. Check bot PID is still alive
if ! kill -0 "$BOT_PID" 2>/dev/null; then
  echo "FATAL: Bot process $BOT_PID died immediately after launch!"
  echo "  Check bot.log for errors."
  exit 1
fi

# 1b. Check dashboard PID is still alive
if ! kill -0 "$DASH_PID" 2>/dev/null; then
  echo "FATAL: Dashboard process $DASH_PID died immediately after launch!"
  echo "  Check dashboard/bot.log for errors."
  exit 1
fi

# 2. Check for duplicate bot processes
bot_count=$(pgrep -f "node.*dist/index\.js" 2>/dev/null | wc -l | tr -d ' ')
if [ "$bot_count" -gt 1 ]; then
  echo "FATAL: $bot_count bot processes detected! Killing ALL."
  pgrep -f "node.*dist/index\.js" 2>/dev/null | xargs kill -9 2>/dev/null || true
  rm -f bot.pid
  echo "  All killed. Something is spawning duplicate processes."
  echo "  DO NOT start manually — investigate first."
  exit 1
fi

# 3. Verify our PID matches the running process
running_pid=$(pgrep -f "node.*dist/index\.js" 2>/dev/null || true)
if [ "$running_pid" != "$BOT_PID" ]; then
  echo "FATAL: Running bot PID ($running_pid) doesn't match launched PID ($BOT_PID)!"
  echo "  A rogue process may be running. Killing all."
  pgrep -f "node.*dist/index\.js" 2>/dev/null | xargs kill -9 2>/dev/null || true
  rm -f bot.pid
  exit 1
fi

# 4. Verify bot API port is actually live
bot_owner=""
for _ in $(seq 1 20); do
  bot_owner=$(lsof -ti :$BOT_PORT 2>/dev/null || true)
  if [ -n "$bot_owner" ]; then
    break
  fi
  sleep 1
done

if [ -z "$bot_owner" ]; then
  echo "FATAL: Bot API port $BOT_PORT never came online."
  echo "  Check bot.log for errors."
  exit 1
fi

if [ "$bot_owner" != "$BOT_PID" ]; then
  echo "WARNING: Bot API port $BOT_PORT is owned by PID $bot_owner, not launched PID $BOT_PID"
  echo "  Continuing because the listener may belong to a direct child process."
fi

# 5. Verify dashboard port is actually live
dashboard_owner=""
for _ in $(seq 1 10); do
  dashboard_owner=$(lsof -ti :$DASHBOARD_PORT 2>/dev/null || true)
  if [ -n "$dashboard_owner" ]; then
    break
  fi
  sleep 1
done

if [ -z "$dashboard_owner" ]; then
  echo "FATAL: Dashboard port $DASHBOARD_PORT never came online."
  echo "  Check dashboard/bot.log for errors."
  exit 1
fi

if [ "$dashboard_owner" != "$DASH_PID" ]; then
  echo "WARNING: Dashboard port $DASHBOARD_PORT is owned by PID $dashboard_owner, not launched PID $DASH_PID"
  echo "  Continuing because the listener may belong to a direct child process."
fi

echo "  Single instance verified: PID $BOT_PID (1 process)"

echo ""
echo "=== All running ==="
echo "  Bot PID:       $BOT_PID (log: $BOT_LOG)"
echo "  Dashboard PID: $DASH_PID (log: dashboard/bot.log)"
echo "  Dashboard URL:  http://localhost:5173/"
