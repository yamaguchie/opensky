const { spawn, execFile } = require("node:child_process");
const { once } = require("node:events");
const { statSync, realpathSync, readdirSync } = require("node:fs");
const { win32: path } = require("node:path");
const { promisify } = require("node:util");

const execFileAsync = promisify(execFile);

const office = (exe) => [
  "Microsoft Office/root/Office16/" + exe,
  "Microsoft Office/Office16/" + exe,
];
const chrome = "Google/Chrome/Application/chrome.exe";
const apps = {
  chrome: { label: "Google Chrome", paths: [chrome], user: chrome },
  edge: {
    label: "Microsoft Edge",
    paths: ["Microsoft/Edge/Application/msedge.exe"],
  },
  word: { label: "Word", paths: office("WINWORD.EXE") },
  excel: { label: "Excel", paths: office("EXCEL.EXE") },
  vscode: {
    label: "VS Code",
    paths: ["Microsoft VS Code/Code.exe"],
    user: "Programs/Microsoft VS Code/Code.exe",
  },
  whatsapp: {
    label: "WhatsApp",
    id: "5319275A.WhatsAppDesktop_cv1g1gvanyjgm!App",
  },
  teams: { label: "Teams", id: "MSTeams_8wekyb3d8bbwe!MSTeams" },
};
const windowsApps = Object.freeze(Object.keys(apps));

// Dangerous shells and admin utilities must never be launched dynamically.
const BLOCKED_DYNAMIC_APPS = new Set([
  "cmd",
  "cmd.exe",
  "command prompt",
  "powershell",
  "powershell.exe",
  "windows powershell",
  "powershell_ise",
  "pwsh",
  "pwsh.exe",
  "terminal",
  "windows terminal",
  "wt",
  "wt.exe",
  "regedit",
  "regedit.exe",
  "registry editor",
  "wscript",
  "cscript",
  "mshta",
  "rundll32",
  "bash",
  "wsl",
  "msiexec",
  "taskmgr",
  "task manager",
  "mmc",
  "control",
  "control panel",
]);

const DYNAMIC_SAFE_NAME = /^[\p{L}\p{N} ._-]{1,80}$/u;
let shortcutCache = { at: 0, entries: [] };

function normalizeDynamicName(raw) {
  if (typeof raw !== "string") return "";
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, " ");
  if (!cleaned || !DYNAMIC_SAFE_NAME.test(cleaned)) return "";
  if (cleaned === "__proto__" || cleaned === "constructor" || cleaned === "prototype")
    return "";
  if (cleaned.includes("..") || cleaned.endsWith(".exe")) return "";
  if (BLOCKED_DYNAMIC_APPS.has(cleaned)) return "";
  return cleaned;
}

function scanStartMenuShortcuts(env = process.env, force = false) {
  const now = Date.now();
  if (!force && now - shortcutCache.at < 60_000 && shortcutCache.entries.length)
    return shortcutCache.entries;

  const roots = [
    env.APPDATA && path.join(env.APPDATA, "Microsoft\\Windows\\Start Menu\\Programs"),
    env.ProgramData && path.join(env.ProgramData, "Microsoft\\Windows\\Start Menu\\Programs"),
  ].filter(Boolean);

  const entries = [];
  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let items;
    try {
      items = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const item of items) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) {
        walk(full, depth + 1);
      } else if (item.isFile() && item.name.toLowerCase().endsWith(".lnk")) {
        const base = item.name.slice(0, -4).trim().toLowerCase();
        if (!base || BLOCKED_DYNAMIC_APPS.has(base)) continue;
        if (/\buninstall\b|アンインストール/.test(base)) continue;
        entries.push({ name: base, path: full });
      }
    }
  };
  for (const root of roots) walk(root);
  shortcutCache = { at: now, entries };
  return entries;
}

function findStartMenuShortcut(name, env = process.env, scanner = scanStartMenuShortcuts) {
  const key = normalizeDynamicName(name);
  if (!key) return null;
  const entries = scanner(env);
  const exact = entries.find((e) => e.name === key);
  if (exact) return exact;
  const prefix = entries.find((e) => e.name.startsWith(key));
  if (prefix) return prefix;
  return entries.find((e) => e.name.includes(key)) || null;
}

function isSupportedDynamicApp(name, env = process.env, scanner = scanStartMenuShortcuts) {
  if (process.platform !== "win32") return false;
  const key = normalizeDynamicName(name);
  if (!key) return false;
  return findStartMenuShortcut(key, env, scanner) !== null;
}

async function focusRunningWindow(name) {
  const key = normalizeDynamicName(name);
  if (!key) return false;
  const psScript = `
$target = ($env:OPENSKY_FOCUS_TARGET).ToLower()
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class WinFocus {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, IntPtr lpdwProcessId);
  [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
  [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
}
"@
$procs = Get-Process -ErrorAction SilentlyContinue | Where-Object {
  $_.MainWindowHandle -ne [IntPtr]::Zero -and (
    $_.ProcessName.ToLower() -eq $target -or
    $_.ProcessName.ToLower().Contains($target) -or
    $_.MainWindowTitle.ToLower().Contains($target)
  )
} | Sort-Object @{ Expression = { [WinFocus]::IsWindowVisible($_.MainWindowHandle) }; Descending = $true }, @{ Expression = { $_.ProcessName.ToLower() -eq $target }; Descending = $true } | Select-Object -First 1
if ($procs) {
  $h = $procs.MainWindowHandle
  if ([WinFocus]::IsIconic($h)) { [void][WinFocus]::ShowWindow($h, 9) } else { [void][WinFocus]::ShowWindow($h, 5) }
  $fg = [WinFocus]::GetForegroundWindow()
  $curThread = [WinFocus]::GetCurrentThreadId()
  $fgThread = if ($fg -ne [IntPtr]::Zero) { [WinFocus]::GetWindowThreadProcessId($fg, [IntPtr]::Zero) } else { 0 }
  $attached = $false
  try {
    if ($fgThread -ne 0 -and $fgThread -ne $curThread) {
      $attached = [WinFocus]::AttachThreadInput($curThread, $fgThread, $true)
    }
    [void][WinFocus]::BringWindowToTop($h)
    [void][WinFocus]::SetForegroundWindow($h)
  } finally {
    if ($attached) { [void][WinFocus]::AttachThreadInput($curThread, $fgThread, $false) }
  }
  $swpFlags = 0x0043 # SWP_NOMOVE | SWP_NOSIZE | SWP_SHOWWINDOW
  [void][WinFocus]::SetWindowPos($h, [IntPtr](-1), 0, 0, 0, 0, $swpFlags)
  [void][WinFocus]::SetWindowPos($h, [IntPtr](-2), 0, 0, 0, 0, $swpFlags)
  [void][WinFocus]::SetForegroundWindow($h)
  Write-Output ("FOCUSED:" + $procs.ProcessName)
  exit 0
}
exit 1
`;
  try {
    const { stdout } = await execFileAsync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", psScript],
      {
        timeout: 5000,
        windowsHide: true,
        env: { ...process.env, OPENSKY_FOCUS_TARGET: key },
      },
    );
    const line = stdout.trim();
    if (line.startsWith("FOCUSED:")) return line.slice(8);
    return false;
  } catch {
    return false;
  }
}

async function openOrFocusWindowsApp(
  name,
  {
    env = process.env,
    exists = isFile,
    installed = registered,
    run = spawn,
    focus = focusRunningWindow,
    scanner = scanStartMenuShortcuts,
  } = {},
) {
  const key = normalizeDynamicName(name);
  if (!key) throw Error("Unsupported app");

  const focused = await focus(key);
  if (focused) return focused;

  if (windowsApps.includes(key)) {
    return openWindowsApp(key, { env, exists, installed, run });
  }

  const shortcut = findStartMenuShortcut(key, env, scanner);
  if (!shortcut) throw Error("Unsupported app");

  const explorer = path.join(env.SystemRoot || "C:\\Windows", "explorer.exe");
  try {
    const child = run(explorer, [shortcut.path], {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    await once(child, "spawn");
    child.unref();
    return shortcut.name;
  } catch {
    throw Error("Could not open " + key + ".");
  }
}

function isFile(file) {
  try {
    // Do not follow an install directory or executable redirected elsewhere.
    return (
      statSync(file).isFile() &&
      realpathSync.native(file).toLowerCase() === file.toLowerCase()
    );
  } catch {
    return false;
  }
}

let getPackages;
function registered(family) {
  // A size query checks registration for this user without listing their apps.
  getPackages ??= require("koffi")
    .load("kernel32.dll")
    .func(
      "int GetPackagesByPackageFamily(const char16_t *, void *, void *, void *, void *)",
    );
  const count = Buffer.alloc(4);
  const result = getPackages(family, count, null, Buffer.alloc(4), null);
  return result === 122 && count.readUInt32LE() > 0; // ERROR_INSUFFICIENT_BUFFER
}

// No PATH search. Only fixed locations or an exact packaged app ID can launch.
async function openWindowsApp(
  name,
  {
    env = process.env,
    exists = isFile,
    installed = registered,
    run = spawn,
  } = {},
) {
  if (!windowsApps.includes(name)) throw Error("Unsupported app");
  const app = apps[name];
  const candidates = [];
  const add = (root, relative) => {
    if (/^[a-z]:[\\/]/i.test(root) && !root.split(/[\\/]/).includes(".."))
      candidates.push(path.join(root, relative));
  };
  const args = [];
  if (app.id) {
    try {
      if (installed(app.id.split("!")[0])) add(env.SystemRoot, "explorer.exe");
    } catch {
      throw Error("Could not check whether " + app.label + " is installed.");
    }
    args.push("shell:AppsFolder\\" + app.id);
  } else {
    for (const root of new Set([
      env.ProgramFiles,
      env.ProgramW6432,
      env["ProgramFiles(x86)"],
    ]))
      for (const relative of app.paths) add(root, relative);
    if (app.user) add(env.LOCALAPPDATA, app.user);
  }
  const file = candidates.find(exists);
  if (!file)
    throw Error(
      app.label + " was not found in a standard Windows installation.",
    );
  try {
    const child = run(file, args, {
      detached: true,
      stdio: "ignore",
      shell: false,
    });
    await once(child, "spawn");
    child.unref();
    // Store apps use Explorer to launch. It isn't the app that should get input.
    if (!app.id) return path.basename(file);
  } catch {
    // A spawn error can contain the user's full installation path.
    throw Error("Could not open " + app.label + ".");
  }
}

module.exports = {
  windowsApps,
  openWindowsApp,
  openOrFocusWindowsApp,
  isSupportedDynamicApp,
  findStartMenuShortcut,
};
