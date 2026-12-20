const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const readline = require("node:readline");
const { createLocalApi } = require("../app/local-api");

const FAKE_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function createMcpClient(userDataDir) {
  const scriptPath = path.join(__dirname, "..", "mcp", "opensky-mcp.mjs");
  const child = spawn(process.execPath, [scriptPath], {
    env: {
      ...process.env,
      OPENSKY_USER_DATA_DIR: userDataDir,
    },
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pending = new Map();
  const rl = readline.createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    }
  });

  let nextId = 1;
  return {
    send(method, params) {
      const id = nextId++;
      return new Promise((resolve) => {
        pending.set(id, resolve);
        child.stdin.write(
          JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n",
        );
      });
    },
    close() {
      rl.close();
      child.kill();
    },
  };
}

test("opensky-mcp.mjs exposes tools and relays calls to local API", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-mcp-test-"));
  const shotPath = path.join(dir, "shot.png");
  const api = createLocalApi({
    userDataPath: dir,
    version: "0.9.6-mcp",
    port: 0,
    handlers: {
      status: () => ({
        busy: false,
        voice: false,
        provider: "gemini",
        model: "gemini-4-live",
        paused: false,
        apiRunActive: false,
        lastRequest: "",
      }),
      run: async (instruction) => {
        setTimeout(() => api.notifyEnd("done", `Ran: ${instruction}`), 15);
      },
      focus: async (app) => `focused:${app}`,
      resume: async () => false,
      stop: async () => {},
      screenshot: async () => FAKE_PNG,
    },
  });

  await api.start();
  const mcp = createMcpClient(dir);

  try {
    const init = await mcp.send("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "test", version: "1.0.0" },
    });
    assert.equal(init.result.serverInfo.name, "opensky-mcp");

    const list = await mcp.send("tools/list", {});
    const names = list.result.tools.map((t) => t.name);
    assert.deepEqual(names, [
      "opensky_status",
      "opensky_run",
      "opensky_focus",
      "opensky_resume",
      "opensky_stop",
      "opensky_screenshot",
    ]);

    const statusRes = await mcp.send("tools/call", {
      name: "opensky_status",
      arguments: {},
    });
    const statusJson = JSON.parse(statusRes.result.content[0].text);
    assert.equal(statusJson.provider, "gemini");

    const runRes = await mcp.send("tools/call", {
      name: "opensky_run",
      arguments: { instruction: "label MCP Test" },
    });
    const runJson = JSON.parse(runRes.result.content[0].text);
    assert.equal(runJson.status, "done");
    assert.equal(runJson.text, "Ran: label MCP Test");

    const focusRes = await mcp.send("tools/call", {
      name: "opensky_focus",
      arguments: { app: "Kindle" },
    });
    assert.equal(
      JSON.parse(focusRes.result.content[0].text).app,
      "focused:Kindle",
    );

    const stopRes = await mcp.send("tools/call", {
      name: "opensky_stop",
      arguments: {},
    });
    assert.equal(JSON.parse(stopRes.result.content[0].text).stopped, true);

    const shotRes = await mcp.send("tools/call", {
      name: "opensky_screenshot",
      arguments: { savePath: shotPath },
    });
    const shotJson = JSON.parse(shotRes.result.content[0].text);
    assert.equal(shotJson.screenshotPath, shotPath);
    assert.deepEqual(fs.readFileSync(shotPath), FAKE_PNG);
  } finally {
    mcp.close();
    await api.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
