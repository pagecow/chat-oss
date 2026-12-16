#!/bin/bash
# End-to-end probe of the Expo MCP endpoint using the USER'S OWN saved credential.
# Replays EXACTLY the transport lib/connectCatalog.ts's expo entry + lib/mcp.ts's
# rpcRequest build (Streamable HTTP POST, same headers): initialize ->
# notifications/initialized -> tools/list. Prints statuses/counts/tool names only.
#
# Run: bash scripts/harness/expo-mcp-probe.sh   (macOS path to the desktop app's store; the
# credential is read at run time and never printed or written to disk)
set -euo pipefail

STORE="$HOME/Library/Application Support/com.chatoss.desktop/mcp-connections.json"
URL="https://mcp.expo.dev/mcp"
PROTO="2025-06-18"
HDR=$(mktemp "${TMPDIR:-/tmp}/expo-init-headers.XXXXXX")
trap 'rm -f "$HDR"' EXIT

TOKEN=$(python3 -c "import json,sys; d=json.load(open(sys.argv[1])); c=[x for x in d['connections'] if x.get('name','').lower()=='expo'][0]; print(c['transport']['headers']['Authorization'])" "$STORE")
echo "credential: ${TOKEN%% *} <redacted, ${#TOKEN} chars total>"

INIT_BODY='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"'"$PROTO"'","capabilities":{},"clientInfo":{"name":"ChatOSS","version":"1.0"}}}'

RESP=$(curl -s -D "$HDR" -X POST "$URL" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: $PROTO" \
  -H "Authorization: $TOKEN" \
  -d "$INIT_BODY")
echo "initialize -> $(head -1 "$HDR" | tr -d '\r')"
echo "initialize body[:240]: $(printf '%s' "$RESP" | head -c 240)"
SESSION=$(awk 'tolower($1)=="mcp-session-id:" {print $2}' "$HDR" | tr -d '\r' || true)
echo "Mcp-Session-Id: ${SESSION:-<none>}"

H=(-H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" -H "MCP-Protocol-Version: $PROTO" -H "Authorization: $TOKEN")
[ -n "${SESSION:-}" ] && H+=(-H "Mcp-Session-Id: $SESSION")

curl -s -o /dev/null -w "notifications/initialized -> HTTP %{http_code}\n" -X POST "$URL" "${H[@]}" -d '{"jsonrpc":"2.0","method":"notifications/initialized"}'

TOOLS=$(curl -s -X POST "$URL" "${H[@]}" -d '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}')
printf '%s' "$TOOLS" | python3 -c "
import json, sys
raw = sys.stdin.read()
if 'data:' in raw and not raw.lstrip().startswith('{'):
    for line in raw.split('\n'):
        if line.strip().startswith('data:'):
            raw = line.strip()[5:].strip(); break
d = json.loads(raw)
tools = d.get('result', {}).get('tools', [])
print(f'tools/list -> {len(tools)} tools')
for t in tools: print('  -', t['name'])
"
