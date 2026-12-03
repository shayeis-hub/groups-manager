// WhatsApp bridge watchdog. Runs on the host PC next to bridge.js (same folder,
// so it reuses the bridge's node_modules and service-account file), as its own
// scheduled task. The bridge can't restart itself when it is the thing that is
// stuck, so this tiny separate process:
//   1. writes a heartbeat + "is bridge.js running" to bridgeControl/{uid} every 30s
//   2. restarts the bridge when the app's red/blue button writes restartRequestedAt
//
// Env overrides: WA_SERVICE_ACCOUNT (path to the service-account json),
//                WA_TASK_NAME (default WA-Bridge-Service).

import { readdirSync, readFileSync, appendFileSync, statSync, writeFileSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const DIR = path.dirname(fileURLToPath(import.meta.url));
const TASK = process.env.WA_TASK_NAME || "WA-Bridge-Service";
const LOG = path.join(DIR, "watchdog.log");
const HEARTBEAT_MS = 30_000;
const STALE_REQUEST_MS = 10 * 60_000;

try { if (statSync(LOG).size > 1_000_000) writeFileSync(LOG, ""); } catch {}
function log(...a) {
  const line = `${new Date().toISOString()} ${a.join(" ")}`;
  try { appendFileSync(LOG, line + "\n"); } catch {}
  console.log(line);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function run(file, args) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: 30_000 }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stdout, stderr }));
      else resolve(stdout);
    });
  });
}

function findServiceAccount() {
  if (process.env.WA_SERVICE_ACCOUNT) return process.env.WA_SERVICE_ACCOUNT;
  for (const dir of [DIR, path.join(DIR, ".secrets"), path.join(DIR, "secrets"), path.join(DIR, "..")]) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.toLowerCase().endsWith(".json") || /^(package|package-lock|tsconfig)/i.test(n)) continue;
      try {
        const j = JSON.parse(readFileSync(path.join(dir, n), "utf8"));
        if (j.type === "service_account" && j.private_key) return path.join(dir, n);
      } catch {}
    }
  }
  return null;
}

async function listBridgePids() {
  const cmd =
    "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Where-Object { $_.CommandLine -match 'bridge\\.js' } | ForEach-Object { $_.ProcessId }";
  const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd]);
  return out.split(/\r?\n/).map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n));
}

async function killPid(pid) {
  try { await run("taskkill.exe", ["/F", "/T", "/PID", String(pid)]); } catch {}
}

// Returns "ok-task" | "ok-direct" | "failed"
async function restartBridge() {
  log("restart: ending task and killing old bridge processes");
  await run("schtasks.exe", ["/End", "/TN", TASK]).catch(() => {});
  for (const pid of await listBridgePids()) { log("restart: killing", pid); await killPid(pid); }
  await sleep(3000);

  let how;
  try {
    await run("schtasks.exe", ["/Run", "/TN", TASK]);
    how = "ok-task";
  } catch {
    log("restart: scheduled task unavailable, starting node directly");
    spawn(process.execPath, ["bridge.js"], { cwd: DIR, detached: true, stdio: "ignore", windowsHide: true }).unref();
    how = "ok-direct";
  }
  await sleep(10_000);

  const pids = await listBridgePids();
  if (pids.length === 0) { log("restart: FAILED, no bridge process after start"); return "failed"; }
  if (pids.length > 1) {
    pids.sort((a, b) => a - b);
    for (const pid of pids.slice(0, -1)) { log("restart: extra bridge process, killing", pid); await killPid(pid); }
  }
  log("restart: done", how);
  return how;
}

const saPath = findServiceAccount();
if (!saPath) {
  log("FATAL: no service-account json found next to the watchdog. Set WA_SERVICE_ACCOUNT to its path.");
  process.exit(1);
}
log("starting; service account:", saPath, "| task:", TASK, "| dir:", DIR);
const app = initializeApp({ credential: cert(JSON.parse(readFileSync(saPath, "utf8"))) });
const db = getFirestore(app);

async function heartbeat() {
  try {
    const running = (await listBridgePids()).length > 0;
    const uids = (await db.collection("whatsappSessions").get()).docs.map((d) => d.id);
    await Promise.all(
      uids.map((uid) =>
        db.collection("bridgeControl").doc(uid).set(
          { watchdogSeenAt: FieldValue.serverTimestamp(), bridgeRunning: running },
          { merge: true }
        )
      )
    );
  } catch (e) {
    log("heartbeat error:", e.message);
  }
}

let busy = Promise.resolve();
function handle(docSnap) {
  const d = docSnap.data();
  const req = d.restartRequestedAt;
  if (!req) return;
  const handled = d.restartHandledAt;
  if (handled && handled.toMillis() >= req.toMillis()) return;
  busy = busy.then(async () => {
    let result;
    if (Date.now() - req.toMillis() > STALE_REQUEST_MS) {
      log("ignoring stale restart request from", req.toDate().toISOString());
      result = "stale";
    } else {
      log("restart requested by app", req.toDate().toISOString());
      try { result = await restartBridge(); } catch (e) { log("restart error:", e.message); result = "failed"; }
    }
    await docSnap.ref.set(
      { restartHandledAt: req, lastRestartAt: FieldValue.serverTimestamp(), lastRestartResult: result },
      { merge: true }
    );
    await heartbeat();
  });
}

function subscribe() {
  db.collection("bridgeControl").onSnapshot(
    (snap) => snap.docChanges().forEach((c) => { if (c.type !== "removed") handle(c.doc); }),
    (err) => { log("listener error:", err.message, "- retrying in 15s"); setTimeout(subscribe, 15_000); }
  );
}

subscribe();
await heartbeat();
setInterval(heartbeat, HEARTBEAT_MS);
process.on("uncaughtException", (e) => log("uncaught:", e.stack || e.message));
process.on("unhandledRejection", (e) => log("unhandled:", e?.stack || e));
