import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Stop a process this test started, including children it spawned.
 * On Windows, ChildProcess.kill() stops only the direct process. Edge also
 * keeps running after its original process exits, so a temp-profile marker
 * is used to stop the browser that this test actually launched.
 */
export async function stopProcessTree(child, marker = "") {
  await killPid(child?.pid);
  await killByMarker(marker);
}

function killPid(pid) {
  return new Promise((resolve) => {
    if (!pid) {
      resolve();
      return;
    }
    if (process.platform !== "win32") {
      try {
        process.kill(pid, "SIGTERM");
      } catch {
        /* already closed */
      }
      resolve();
      return;
    }
    const killer = spawn("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    const done = () => resolve();
    killer.on("exit", done);
    killer.on("error", done);
  });
}

function safeMarker(marker) {
  if (!marker || process.platform !== "win32") return "";
  const root = tmpdir().replace(/[\\/]+$/, "").toLowerCase();
  const normalized = marker.replace(/\//g, "\\");
  if (!normalized.toLowerCase().startsWith(root)) return "";
  if (!/\\miaha-(csp-audit|edge)-[A-Za-z0-9]+$/.test(normalized)) return "";
  return normalized;
}

function killByMarker(marker) {
  const safe = safeMarker(marker);
  return new Promise((resolve) => {
    if (!safe) {
      resolve();
      return;
    }
    const dir = mkdtempSync(join(tmpdir(), "miaha-kill-"));
    const file = join(dir, "stop.ps1");
    writeFileSync(file, [
      "$marker = $env:MIAHA_PROC_MARKER",
      "Get-CimInstance Win32_Process -Filter \"Name = 'msedge.exe'\" |",
      "Where-Object { $_.CommandLine -and $_.CommandLine.Contains($marker) } |",
      "ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F | Out-Null }",
      "",
    ].join("\r\n"));
    const killer = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-File", file], {
      stdio: "ignore",
      windowsHide: true,
      env: { ...process.env, MIAHA_PROC_MARKER: safe },
    });
    const done = () => {
      try { rmSync(dir, { recursive: true, force: true }); } catch { /* temp script already removed */ }
      resolve();
    };
    killer.on("exit", done);
    killer.on("error", done);
  });
}
