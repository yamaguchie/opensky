<#
.SYNOPSIS
  Register Opensky's zero-dependency MCP server in Antigravity (~/.gemini/config/mcp_config.json)
  without overwriting existing MCP server entries.
#>
[CmdletBinding()]
param(
  [string]$ConfigPath = '',
  [string]$McpScriptPath = ''
)

$ErrorActionPreference = 'Stop'

if (-not $ConfigPath) {
  $ConfigPath = Join-Path $HOME '.gemini\config\mcp_config.json'
}
if (-not $McpScriptPath) {
  $McpScriptPath = (Resolve-Path (Join-Path $PSScriptRoot '..\mcp\opensky-mcp.mjs')).Path
}

$nodeCmd = Get-Command node -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  throw 'node is required in PATH to run opensky-mcp.mjs.'
}

$parent = Split-Path -Parent $ConfigPath
if (-not (Test-Path $parent)) {
  New-Item -ItemType Directory -Force -Path $parent | Out-Null
}

# Use Node to safely parse/merge/write UTF-8 JSON without BOM.
$nodeScript = @'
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
'@

$nodeScript | node - $ConfigPath $McpScriptPath
if ($LASTEXITCODE -ne 0) {
  throw "Failed to update $ConfigPath"
}

Write-Host ""
Write-Host "Codex (~/.codex/config.toml) snippet (optional):"
Write-Host "[mcp_servers.opensky]"
Write-Host 'command = "node"'
$escaped = $McpScriptPath -replace '\\', '\\'
Write-Host "args = [`"$escaped`"]"
