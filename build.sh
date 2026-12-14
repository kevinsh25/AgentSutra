#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/mcp_orchestrator"
if ! go version >/dev/null 2>&1; then
  echo "Install the Go toolchain (1.21 or newer) and put it on PATH." >&2
  exit 1
fi
mkdir -p bin
go build -trimpath -o bin/mcp-orchestrator .
go build -trimpath -o bin/mcp-orchestrator-stdio ./cmd/stdio
echo "Built backend and stdio proxy in $PWD/bin"
