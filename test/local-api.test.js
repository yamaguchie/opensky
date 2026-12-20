const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLocalApi } = require("../app/local-api");
const { openOrFocusWindowsApp } = require("../app/windows-apps");

const FAKE_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "opensky-local-api-"));
}

test("local API enforces Bearer token auth and handles core routes", async () => {
  const dir = makeTempDir();
  let busy = false;
  let lastInstruction = "";
  let stoppedCount = 0;
  let pendingTimer = null;
  let lastOptions = null;

  const api = createLocalApi({
    userDataPath: dir,
    version: "0.9.6-test",
    port: 0,
    handlers: {
      status: () => ({
        busy,
        voice: false,
        provider: "gemini",
        model: "gemini-4-live",
        paused: false,
        apiRunActive: busy,
        lastRequest: lastInstruction,
      }),
      run: async (instruction, options) => {
        lastInstruction = instruction;
        lastOptions = options;
        busy = true;
        clearTimeout(pendingTimer);
        pendingTimer = setTimeout(() => {
          busy = false;
          api.notifyEnd("done", `Completed: ${instruction}`);
        }, 20);
      },
      focus: async (app) => `focused:${app}`,
      resume: async () => {
        if (!lastInstruction) return false;
        busy = true;
        clearTimeout(pendingTimer);
        pendingTimer = setTimeout(() => {
          busy = false;
          api.notifyEnd("done", `Resumed: ${lastInstruction}`);
        }, 20);
        return true;
      },
      stop: async () => {
        clearTimeout(pendingTimer);
        busy = false;
        stoppedCount++;
      },
      screenshot: async () => FAKE_PNG,
    },
  });

  const { port, tokenPath, infoPath } = await api.start();
  const baseUrl = `http://127.0.0.1:${port}`;
  const token = fs.readFileSync(tokenPath, "utf8").trim();
  const auth = { Authorization: `Bearer ${token}` };

  try {
    // Health endpoint requires no auth.
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.version, "0.9.6-test");
    assert.equal(health.port, port);
    assert.equal(fs.existsSync(infoPath), true);

    // Missing and invalid tokens are rejected.
    assert.equal((await fetch(`${baseUrl}/status`)).status, 401);
    assert.equal(
      (
        await fetch(`${baseUrl}/status`, {
          headers: { Authorization: "Bearer wrong-token" },
        })
      ).status,
      401,
    );

    // Authenticated status succeeds.
    const statusRes = await fetch(`${baseUrl}/status`, { headers: auth });
    assert.equal(statusRes.status, 200);
    const status = await statusRes.json();
    assert.equal(status.provider, "gemini");
    assert.equal(status.model, "gemini-4-live");

    // Empty instruction rejected.
    const badRun = await fetch(`${baseUrl}/run`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "   " }),
    });
    assert.equal(badRun.status, 400);

    // Run (wait: true) waits for notifyEnd and forwards automation options.
    const runRes = await fetch(`${baseUrl}/run`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({
        instruction: "label Hello",
        wait: true,
        autoMode: true,
        autoApprove: true,
        targetApp: "Teams",
      }),
    });
    assert.equal(runRes.status, 200);
    const runJson = await runRes.json();
    assert.equal(runJson.ok, true);
    assert.equal(runJson.status, "done");
    assert.equal(runJson.text, "Completed: label Hello");
    assert.equal(lastOptions.autoMode, true);
    assert.equal(lastOptions.autoApprove, true);
    assert.equal(lastOptions.targetApp, "Teams");

    // Focus route delegates to handlers.focus.
    const focusRes = await fetch(`${baseUrl}/focus`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ app: "Kindle" }),
    });
    assert.equal(focusRes.status, 200);
    assert.equal((await focusRes.json()).app, "focused:Kindle");

    // Run (wait: false) returns 202 and concurrent /run returns 409.
    const asyncRes = await fetch(`${baseUrl}/run`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "task 1", wait: false }),
    });
    assert.equal(asyncRes.status, 202);
    const conflictRes = await fetch(`${baseUrl}/run`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "task 2", wait: false }),
    });
    assert.equal(conflictRes.status, 409);

    // Stop resolves pending runs and increments stop counter.
    const stopRes = await fetch(`${baseUrl}/stop`, {
      method: "POST",
      headers: auth,
    });
    assert.equal(stopRes.status, 200);
    assert.equal(stoppedCount, 1);

    // Resume replays last instruction.
    const resumeRes = await fetch(`${baseUrl}/resume`, {
      method: "POST",
      headers: { ...auth, "Content-Type": "application/json" },
      body: JSON.stringify({ wait: true }),
    });
    assert.equal(resumeRes.status, 200);
    const resumeJson = await resumeRes.json();
    assert.equal(resumeJson.status, "done");
    assert.equal(resumeJson.text, "Resumed: task 1");

    // Screenshot returns raw PNG bytes and base64 JSON.
    const pngRes = await fetch(`${baseUrl}/screenshot`, { headers: auth });
    assert.equal(pngRes.status, 200);
    assert.equal(pngRes.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await pngRes.arrayBuffer()), FAKE_PNG);

    const b64Res = await fetch(`${baseUrl}/screenshot?format=base64`, {
      headers: auth,
    });
    assert.equal(b64Res.status, 200);
    const b64Json = await b64Res.json();
    assert.equal(b64Json.base64, FAKE_PNG.toString("base64"));
  } finally {
    await api.close();
    assert.equal(fs.existsSync(infoPath), false);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("openOrFocusWindowsApp blocks shells and supports safe Start Menu discovery", async () => {
  for (const blocked of ["powershell", "cmd", "wt", "regedit", "bash", "wsl"]) {
    await assert.rejects(
      openOrFocusWindowsApp(blocked, {
        focus: async () => false,
        scanner: () => [{ name: blocked, path: "C:\\bad.lnk" }],
        run: assert.fail,
      }),
      /Unsupported app/,
    );
  }

  let launched = null;
  const result = await openOrFocusWindowsApp("Kindle", {
    env: { SystemRoot: "C:\\Windows" },
    focus: async () => false,
    scanner: () => [
      {
        name: "kindle",
        path: "C:\\Users\\demo\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs\\Amazon\\Kindle.lnk",
      },
    ],
    run: (file, args, opts) => {
      launched = { file, args, opts };
      const { EventEmitter } = require("node:events");
      const child = new EventEmitter();
      child.unref = () => {};
      queueMicrotask(() => child.emit("spawn"));
      return child;
    },
  });
  assert.equal(result, "kindle");
  assert.equal(launched.file, "C:\\Windows\\explorer.exe");
  assert.equal(launched.opts.shell, false);
});
