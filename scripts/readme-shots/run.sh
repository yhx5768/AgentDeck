#!/usr/bin/env bash
# Rebuild the English README screenshots from scratch.
#
# Everything is isolated: a throwaway data dir, a throwaway project under /tmp,
# a dedicated port, and CLI paths that do not exist (so no model can run and no
# real credential is used). The dogfooding instance on :8321 is never touched.
set -euo pipefail
cd "$(dirname "$0")"
HERE=$(pwd)
ROOT=../..
export CC_WEBUI_LISTEN=${CC_WEBUI_LISTEN:-127.0.0.1:8324}

python3 seed.py
bash make-project.sh
( cd "$ROOT" && go build -o agentdeck-readme . )

( cd "$ROOT" && exec ./agentdeck-readme -config scripts/readme-shots/demo-config.yaml > /tmp/agentdeck-readme.log 2>&1 ) &
PID=$!
trap 'kill "$PID" 2>/dev/null || true' EXIT
for _ in $(seq 1 50); do
  if curl -sf -o /dev/null "http://127.0.0.1:8324/login"; then break; fi
  sleep 0.2
done

python3 seed-board.py
node capture.mjs
echo "screenshots ready in docs/images/readme/en/"
