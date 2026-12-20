const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_PORT = 47890;
const DEFAULT_TIMEOUT_MS = 60000;
const MAX_BODY_BYTES = 1024 * 1024;

function loadOrCreateToken(userDataPath) {
  fs.mkdirSync(userDataPath, { recursive: true });
  const tokenPath = path.join(userDataPath, "api-token");
  try {
    const existing = fs.readFileSync(tokenPath, "utf8").trim();
    if (existing.length >= 32) return { token: existing, tokenPath };
  } catch {
    // Generate a new token below.
  }
  const token = crypto.randomBytes(32).toString("hex");
  fs.writeFileSync(tokenPath, token + "\n", { mode: 0o600 });
  return { token, tokenPath };
}

function constantTimeEquals(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        const err = new Error("Request body too large.");
        err.statusCode = 413;
        return reject(err);
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (chunks.length === 0) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        const err = new Error("Invalid JSON body.");
        err.statusCode = 400;
        reject(err);
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function formatEndText(kind, data) {
  if (kind === "notice" && data && typeof data === "object") {
    return String(data.title || data.body || data.message || JSON.stringify(data));
  }
  return data == null ? "" : String(data);
}

/**
 * Create a localhost-only HTTP API server for driving Opensky from Orca/MCP.
 */
function createLocalApi({
  userDataPath,
  version = "0.0.0",
  port = Number(process.env.OPENSKY_API_PORT || DEFAULT_PORT),
  handlers,
}) {
  if (!userDataPath) throw new Error("userDataPath is required.");
  if (!handlers) throw new Error("handlers is required.");

  const { token, tokenPath } = loadOrCreateToken(userDataPath);
  const infoPath = path.join(userDataPath, "api-server.json");

  let boundPort = port;
  let lastResult = null;
  let waiters = [];
  let closed = false;

  function resolveWaiters(result) {
    const pending = waiters;
    waiters = [];
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.resolve(result);
    }
  }

  function waitForEnd(timeoutMs) {
    return new Promise((resolve) => {
      const waiter = {
        resolve,
        timer: setTimeout(() => {
          waiters = waiters.filter((w) => w !== waiter);
          resolve({ status: "timeout", text: "", timedOut: true });
        }, timeoutMs),
      };
      waiter.timer.unref?.();
      waiters.push(waiter);
    });
  }

  function notifyEnd(kind, data) {
    const result = {
      status: String(kind || "done"),
      text: formatEndText(kind, data),
      at: new Date().toISOString(),
    };
    lastResult = result;
    resolveWaiters(result);
  }

  function notifyStop() {
    if (waiters.length === 0) return;
    const result = {
      status: "stopped",
      text: "Stopped.",
      at: new Date().toISOString(),
    };
    lastResult = result;
    resolveWaiters(result);
  }

  function isAuthorized(req) {
    const header = req.headers.authorization || "";
    const match = /^Bearer\s+(.+)$/i.exec(header);
    if (!match) return false;
    return constantTimeEquals(match[1].trim(), token);
  }

  async function handleRequest(req, res) {
    const url = new URL(req.url || "/", `http://127.0.0.1:${boundPort}`);
    const pathname = url.pathname;

    if (req.method === "GET" && pathname === "/health") {
      return sendJson(res, 200, { ok: true, version, port: boundPort });
    }

    if (!isAuthorized(req)) {
      return sendJson(res, 401, { ok: false, error: "Unauthorized." });
    }

    try {
      if (req.method === "GET" && pathname === "/status") {
        const status = await handlers.status();
        return sendJson(res, 200, {
          ok: true,
          ...status,
          lastResult,
        });
      }

      if (req.method === "POST" && pathname === "/run") {
        const body = await readJsonBody(req);
        const instruction =
          typeof body.instruction === "string" ? body.instruction.trim() : "";
        if (!instruction) {
          return sendJson(res, 400, {
            ok: false,
            error: "instruction is required.",
          });
        }
        const status = await handlers.status();
        if (status.busy) {
          return sendJson(res, 409, {
            ok: false,
            error: "Opensky is currently busy.",
          });
        }

        const wait = body.wait !== false;
        const timeoutMs =
          Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
            ? Math.min(Number(body.timeoutMs), 300000)
            : DEFAULT_TIMEOUT_MS;
        const suppressBarFocusGuard = body.suppressBarFocusGuard !== false;
        const autoMode = body.autoMode !== false;
        const autoApprove = body.autoApprove === true;
        const targetApp =
          typeof body.targetApp === "string" ? body.targetApp.trim() : "";
        const startedAt = Date.now();
        const waiterPromise = wait ? waitForEnd(timeoutMs) : null;

        try {
          await Promise.resolve(
            handlers.run(instruction, {
              suppressBarFocusGuard,
              autoMode,
              autoApprove,
              targetApp,
            }),
          );
        } catch (err) {
          if (waiterPromise) {
            resolveWaiters({
              status: "error",
              text: err?.message || String(err),
              at: new Date().toISOString(),
            });
          }
          return sendJson(res, 500, {
            ok: false,
            error: err?.message || String(err),
          });
        }

        if (!wait) {
          return sendJson(res, 202, {
            ok: true,
            accepted: true,
            instruction,
          });
        }

        const result = await waiterPromise;
        return sendJson(res, 200, {
          ok: true,
          status: result.status,
          text: result.text,
          timedOut: Boolean(result.timedOut),
          durationMs: Date.now() - startedAt,
        });
      }

      if (req.method === "POST" && pathname === "/resume") {
        const body = await readJsonBody(req);
        const status = await handlers.status();
        if (status.busy) {
          return sendJson(res, 409, {
            ok: false,
            error: "Opensky is currently busy.",
          });
        }
        const wait = body.wait !== false;
        const timeoutMs =
          Number.isFinite(body.timeoutMs) && body.timeoutMs > 0
            ? Math.min(Number(body.timeoutMs), 300000)
            : DEFAULT_TIMEOUT_MS;
        const startedAt = Date.now();
        const waiterPromise = wait ? waitForEnd(timeoutMs) : null;

        const accepted = await Promise.resolve(handlers.resume());
        if (!accepted) {
          if (waiterPromise) resolveWaiters({ status: "idle", text: "" });
          return sendJson(res, 400, {
            ok: false,
            error: "No previous request to resume.",
          });
        }

        if (!wait) {
          return sendJson(res, 202, { ok: true, accepted: true });
        }

        const result = await waiterPromise;
        return sendJson(res, 200, {
          ok: true,
          status: result.status,
          text: result.text,
          timedOut: Boolean(result.timedOut),
          durationMs: Date.now() - startedAt,
        });
      }

      if (req.method === "POST" && pathname === "/focus") {
        const body = await readJsonBody(req);
        const appName = typeof body.app === "string" ? body.app.trim() : "";
        if (!appName) {
          return sendJson(res, 400, { ok: false, error: "app is required." });
        }
        if (typeof handlers.focus !== "function") {
          return sendJson(res, 501, {
            ok: false,
            error: "App focus is not supported on this platform.",
          });
        }
        const focused = await Promise.resolve(handlers.focus(appName));
        return sendJson(res, 200, { ok: true, app: focused });
      }

      if (req.method === "POST" && pathname === "/stop") {
        await Promise.resolve(handlers.stop());
        notifyStop();
        return sendJson(res, 200, { ok: true, stopped: true });
      }

      if (req.method === "GET" && pathname === "/screenshot") {
        const png = await handlers.screenshot();
        if (!png || png.length === 0) {
          return sendJson(res, 500, {
            ok: false,
            error: "Failed to capture screenshot.",
          });
        }
        if (url.searchParams.get("format") === "base64") {
          return sendJson(res, 200, {
            ok: true,
            mimeType: "image/png",
            base64: png.toString("base64"),
          });
        }
        res.writeHead(200, {
          "Content-Type": "image/png",
          "Content-Length": png.length,
          "Cache-Control": "no-store",
        });
        return res.end(png);
      }

      return sendJson(res, 404, { ok: false, error: "Not found." });
    } catch (err) {
      return sendJson(res, err?.statusCode || 500, {
        ok: false,
        error: err?.message || String(err),
      });
    }
  }

  const server = http.createServer((req, res) => {
    handleRequest(req, res).catch((err) => {
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err?.message || String(err) });
      }
    });
  });

  function start() {
    return new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => {
        server.off("error", reject);
        const addr = server.address();
        boundPort = typeof addr === "object" && addr ? addr.port : port;
        try {
          fs.writeFileSync(
            infoPath,
            JSON.stringify(
              {
                host: "127.0.0.1",
                port: boundPort,
                pid: process.pid,
                version,
                startedAt: new Date().toISOString(),
              },
              null,
              2,
            ) + "\n",
            { mode: 0o600 },
          );
        } catch {
          // Best-effort metadata file.
        }
        resolve({ port: boundPort, tokenPath, infoPath });
      });
    });
  }

  function close() {
    if (closed) return Promise.resolve();
    closed = true;
    resolveWaiters({ status: "stopped", text: "Server closed." });
    try {
      fs.unlinkSync(infoPath);
    } catch {
      // Ignore if missing.
    }
    return new Promise((resolve) => server.close(() => resolve()));
  }

  return { start, close, notifyEnd, notifyStop, tokenPath, infoPath, token };
}

module.exports = { createLocalApi, DEFAULT_PORT };
