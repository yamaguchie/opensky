#!/usr/bin/env node
/**
 * Zero-dependency MCP stdio server bridging Orca / Antigravity / Codex
 * to Opensky's localhost HTTP API (127.0.0.1).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

const DEFAULT_PORT = 47890;
const PROTOCOL_VERSION = "2024-11-05";

function getUserDataDir() {
  if (process.env.OPENSKY_USER_DATA_DIR) {
    return process.env.OPENSKY_USER_DATA_DIR;
  }
  if (process.platform === "win32") {
    return path.join(
      process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"),
      "opensky",
    );
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "opensky");
  }
  return path.join(
    process.env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config"),
    "opensky",
  );
}

function readConnectionInfo() {
  const dir = getUserDataDir();
  const tokenPath = path.join(dir, "api-token");
  const infoPath = path.join(dir, "api-server.json");

  let token = process.env.OPENSKY_API_TOKEN || "";
  if (!token) {
    try {
      token = fs.readFileSync(tokenPath, "utf8").trim();
    } catch {
      throw new Error(
        `Opensky API token not found at ${tokenPath}. Start the forked Opensky app first.`,
      );
    }
  }

  let port = Number(process.env.OPENSKY_API_PORT || 0);
  if (!port) {
    try {
      const info = JSON.parse(fs.readFileSync(infoPath, "utf8"));
      if (Number.isFinite(info.port) && info.port > 0) port = info.port;
    } catch {
      port = DEFAULT_PORT;
    }
  }

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    token,
  };
}

async function apiFetch(route, { method = "GET", body, timeoutMs = 65000 } = {}) {
  const { baseUrl, token } = readConnectionInfo();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: controller.signal,
    });
    if (!res.ok) {
      let detail = `${res.status} ${res.statusText}`;
      try {
        const json = await res.json();
        if (json?.error) detail = json.error;
      } catch {
        // Ignore parse error.
      }
      throw new Error(`Opensky API error (${route}): ${detail}`);
    }
    return res;
  } catch (err) {
    if (err?.name === "AbortError") {
      throw new Error(`Opensky API request timed out after ${timeoutMs}ms.`);
    }
    throw new Error(
      `Could not reach Opensky local API at ${baseUrl}: ${err?.message || err}. Make sure the forked Opensky app is running.`,
    );
  } finally {
    clearTimeout(timer);
  }
}

const TOOLS = [
  {
    name: "opensky_status",
    description:
      "Get the current status of the running Opensky desktop agent (busy/idle, active provider/model, paused state, last result).",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "opensky_run",
    description:
      "Send a natural-language desktop/GUI instruction directly to Opensky's local HTTP API without touching the command bar or triggering bar-focus pauses.",
    inputSchema: {
      type: "object",
      properties: {
        instruction: {
          type: "string",
          description: "The instruction to execute on the desktop via Opensky.",
        },
        wait: {
          type: "boolean",
          description:
            "If true (default), wait until Opensky finishes or times out.",
          default: true,
        },
        timeoutMs: {
          type: "number",
          description: "Maximum wait time in milliseconds (default 60000).",
          default: 60000,
        },
        targetApp: {
          type: "string",
          description:
            "Optional Windows app name to launch or bring to the foreground before running (e.g., Teams, Kindle, PowerPoint). Uses Start Menu discovery and running-window focus without needing manual allowlisting.",
        },
        autoMode: {
          type: "boolean",
          description:
            "When true (default), auto-continues transient window-focus pauses (e.g., right after launching Teams/Chrome) instead of stopping on Carry on.",
          default: true,
        },
        autoApprove: {
          type: "boolean",
          description:
            "When true, skips confirmation prompts for explicitly user-authorized actions (default false). Use only when the user explicitly authorized the action.",
          default: false,
        },
      },
      required: ["instruction"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_focus",
    description:
      "Launch or bring a Windows app to the foreground safely (checks running windows first, then standard apps, then Start Menu shortcuts; shells like cmd/powershell are blocked).",
    inputSchema: {
      type: "object",
      properties: {
        app: {
          type: "string",
          description: "App name (e.g., Kindle, Teams, PowerPoint, Chrome).",
        },
      },
      required: ["app"],
      additionalProperties: false,
    },
  },
  {
    name: "opensky_resume",
    description:
      "Resume the most recent paused Opensky request (equivalent to clicking Carry on).",
    inputSchema: {
      type: "object",
      properties: {
        wait: {
          type: "boolean",
          description:
            "If true (default), wait until Opensky finishes or times out.",
          default: true,
        },
        timeoutMs: {
          type: "number",
          description: "Maximum wait time in milliseconds (default 60000).",
          default: 60000,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "opensky_stop",
    description: "Immediately stop any active Opensky session.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "opensky_screenshot",
    description:
      "Capture a PNG screenshot of the primary desktop screen via Opensky and save it to disk, returning the file path.",
    inputSchema: {
      type: "object",
      properties: {
        savePath: {
          type: "string",
          description:
            "Optional absolute PNG output path. Defaults to a timestamped file in the OS temp directory.",
        },
      },
      additionalProperties: false,
    },
  },
];

function defaultScreenshotPath() {
  const dir = path.join(os.tmpdir(), "opensky-mcp");
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return path.join(dir, `opensky-${stamp}.png`);
}

async function callTool(name, args = {}) {
  switch (name) {
    case "opensky_status": {
      const res = await apiFetch("/status", { timeoutMs: 10000 });
      const data = await res.json();
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
    case "opensky_run": {
      const instruction = String(args.instruction || "").trim();
      if (!instruction) {
        throw new Error("instruction is required.");
      }
      const wait = args.wait !== false;
      const timeoutMs =
        Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
          ? Number(args.timeoutMs)
          : 60000;
      const res = await apiFetch("/run", {
        method: "POST",
        body: {
          instruction,
          wait,
          timeoutMs,
          ...(args.targetApp ? { targetApp: String(args.targetApp) } : {}),
          ...(args.autoMode !== undefined
            ? { autoMode: Boolean(args.autoMode) }
            : {}),
          ...(args.autoApprove !== undefined
            ? { autoApprove: Boolean(args.autoApprove) }
            : {}),
        },
        timeoutMs: timeoutMs + 5000,
      });
      const data = await res.json();
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
    case "opensky_focus": {
      const app = String(args.app || "").trim();
      if (!app) {
        throw new Error("app is required.");
      }
      const res = await apiFetch("/focus", {
        method: "POST",
        body: { app },
        timeoutMs: 15000,
      });
      const data = await res.json();
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
    case "opensky_resume": {
      const wait = args.wait !== false;
      const timeoutMs =
        Number.isFinite(args.timeoutMs) && args.timeoutMs > 0
          ? Number(args.timeoutMs)
          : 60000;
      const res = await apiFetch("/resume", {
        method: "POST",
        body: { wait, timeoutMs },
        timeoutMs: timeoutMs + 5000,
      });
      const data = await res.json();
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
    case "opensky_stop": {
      const res = await apiFetch("/stop", { method: "POST", timeoutMs: 10000 });
      const data = await res.json();
      return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
    }
    case "opensky_screenshot": {
      const res = await apiFetch("/screenshot", { timeoutMs: 20000 });
      const buf = Buffer.from(await res.arrayBuffer());
      const outPath = args.savePath
        ? path.resolve(String(args.savePath))
        : defaultScreenshotPath();
      fs.mkdirSync(path.dirname(outPath), { recursive: true });
      fs.writeFileSync(outPath, buf);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify(
              { ok: true, screenshotPath: outPath, bytes: buf.length },
              null,
              2,
            ),
          },
        ],
      };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

function sendMessage(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function handleRpc(msg) {
  if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;
  const { id, method, params } = msg;

  // Notifications carry no id and expect no response.
  if (id === undefined || id === null) return;

  try {
    if (method === "initialize") {
      return sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: {
            name: "opensky-mcp",
            version: "1.0.0",
          },
        },
      });
    }
    if (method === "ping") {
      return sendMessage({ jsonrpc: "2.0", id, result: {} });
    }
    if (method === "tools/list") {
      return sendMessage({
        jsonrpc: "2.0",
        id,
        result: { tools: TOOLS },
      });
    }
    if (method === "tools/call") {
      const result = await callTool(params?.name, params?.arguments);
      return sendMessage({ jsonrpc: "2.0", id, result });
    }
    return sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  } catch (err) {
    if (method === "tools/call") {
      return sendMessage({
        jsonrpc: "2.0",
        id,
        result: {
          isError: true,
          content: [{ type: "text", text: err?.message || String(err) }],
        },
      });
    }
    return sendMessage({
      jsonrpc: "2.0",
      id,
      error: { code: -32000, message: err?.message || String(err) },
    });
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    sendMessage({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32700, message: "Parse error" },
    });
    return;
  }
  handleRpc(msg);
});
