#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

cleanup() {
  echo "Stopping nodes..."
  kill "${NODE1_PID}" "${NODE2_PID}" 2>/dev/null || true
}
trap cleanup EXIT INT TERM

PORT1="${1:-3000}"
PORT2="${2:-3001}"

if [[ "${PORT1}" == "${PORT2}" ]]; then
  echo "Ports must be different. Got ${PORT1} and ${PORT2}."
  exit 1
fi

echo "Starting node 1 on :${PORT1}"
PORT="${PORT1}" DATA_DIR="${ROOT_DIR}/data/node1" bun run "${ROOT_DIR}/src/index.ts" &
NODE1_PID=$!

sleep 0.5

echo "Starting node 2 on :${PORT2} (peer -> :${PORT1})"
PORT="${PORT2}" DATA_DIR="${ROOT_DIR}/data/node2" PEERS="ws://localhost:${PORT1}" bun run "${ROOT_DIR}/src/index.ts" &
NODE2_PID=$!

wait
