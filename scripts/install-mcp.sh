#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
MCP_SCRIPT="$(cd "$SCRIPT_DIR/.." && pwd)/mcp/opensky-mcp.mjs"
CONFIG_PATH="${1:-$HOME/.gemini/config/mcp_config.json}"

command -v node >/dev/null 2>&1 || {
  echo "Error: node is required in PATH." >&2
  exit 1
}

mkdir -p "$(dirname "$CONFIG_PATH")"

node - "$CONFIG_PATH" "$MCP_SCRIPT" <<'EOF'
const fs = require("node:fs");
const [configPath, mcpScriptPath] = process.argv.slice(2);
let data = {};
if (fs.existsSync(configPath)) {
  const raw = fs.readFileSync(configPath, "utf8").replace(/^\uFEFF/, "").trim();
  if (raw) data = JSON.parse(raw);
}
if (!data.mcpServers || typeof data.mcpServers !== "object") {
  data.mcpServers = {};
}
data.mcpServers.opensky = {
  command: "node",
  args: [mcpScriptPath],
};
fs.writeFileSync(configPath, JSON.stringify(data, null, 2) + "\n", "utf8");
console.log("Updated:", configPath);
console.log("Servers:", Object.keys(data.mcpServers).join(", "));
EOF

echo ""
echo "Codex (~/.codex/config.toml) snippet (optional):"
echo "[mcp_servers.opensky]"
echo 'command = "node"'
echo "args = [\"$MCP_SCRIPT\"]"
