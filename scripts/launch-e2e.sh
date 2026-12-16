#!/bin/bash
# End-to-end proof for `chatoss launch` (manual; NOT part of any test suite):
#   1. Starts the REAL launch server (the example harness uses the production
#      handle_connection) with a mock OpenAI SSE upstream.
#   2. Curls /health, /v1/models, and POST /v1/chat/completions — proving SSE
#      passthrough through the real server to the mock upstream.
#   3. Runs the COMPILED chatoss CLI with a fake `claude` binary on PATH —
#      proving the CLI handshake + env wiring (ANTHROPIC_BASE_URL/token) and
#      the /launch/configure model override.
set -euo pipefail
cd "$(dirname "$0")/.."   # repo root

DIR=$(mktemp -d /tmp/chatoss-e2e.XXXXXX)
trap 'kill "$SERVER_PID" 2>/dev/null || true; rm -rf "$DIR"' EXIT

# 1) Real launch server + built-in mock upstream.
CHATOSS_DATA_DIR="$DIR" ./src-tauri/target/debug/examples/launch_e2e >"$DIR/server.log" 2>&1 &
SERVER_PID=$!
for i in $(seq 1 50); do
  [ -s "$DIR/launch-server.json" ] && grep -q '"port"' "$DIR/launch-server.json" && break
  sleep 0.2
done
PORT=$(sed -E 's/.*"port":([0-9]+).*/\1/' "$DIR/launch-server.json")
echo "── server up on 127.0.0.1:$PORT (dir $DIR)"

echo "── GET /health:"
curl -s "http://127.0.0.1:$PORT/health"; echo

echo "── GET /v1/models:"
curl -s "http://127.0.0.1:$PORT/v1/models"; echo

echo "── POST /v1/chat/completions (streaming through the mock upstream):"
curl -sN -X POST "http://127.0.0.1:$PORT/v1/chat/completions" \
  -H 'Content-Type: application/json' \
  -d '{"model":"whatever","stream":true,"messages":[{"role":"user","content":"hi"}]}' | head -c 600; echo

echo "── POST /v1/messages (Anthropic wire, translated to the OpenAI mock):"
curl -sN -X POST "http://127.0.0.1:$PORT/v1/messages" \
  -H 'Content-Type: application/json' \
  -d '{"model":"claude-x","max_tokens":50,"stream":true,"messages":[{"role":"user","content":[{"type":"text","text":"hi"}]}]}' | head -c 700; echo

# 2) The real CLI with a fake claude binary.
mkdir -p "$DIR/fakebin"
cat >"$DIR/fakebin/claude" <<'EOF'
#!/bin/sh
echo "FAKE_CLAUDE argv: $*"
echo "ANTHROPIC_BASE_URL=$ANTHROPIC_BASE_URL"
echo "ANTHROPIC_AUTH_TOKEN=$ANTHROPIC_AUTH_TOKEN"
EOF
chmod +x "$DIR/fakebin/claude"

echo "── chatoss launch claude (real CLI → fake claude):"
PATH="$DIR/fakebin:$PATH" CHATOSS_DATA_DIR="$DIR" ./src-tauri/target/debug/chatoss launch claude --model gemma4:12b
echo "── chatoss launch claude-code (the legacy alias still works):"
PATH="$DIR/fakebin:$PATH" CHATOSS_DATA_DIR="$DIR" ./src-tauri/target/debug/chatoss launch claude-code --model gemma4:12b
echo "── model override persisted:"
cat "$DIR/launch-model.json"; echo

echo "── chatoss with no args (help):"
CHATOSS_DATA_DIR="$DIR" ./src-tauri/target/debug/chatoss || echo "(exit $?)"

echo "── chatoss launch unknown-target (help + error):"
CHATOSS_DATA_DIR="$DIR" ./src-tauri/target/debug/chatoss launch cursor >/dev/null 2>&1 || echo "(exit $?)"

echo "── chatoss with target missing from PATH:"
CHATOSS_DATA_DIR="$DIR" ./src-tauri/target/debug/chatoss launch codex || echo "(exit $?)"

echo "── E2E OK"