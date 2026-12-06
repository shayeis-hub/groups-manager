// WhatsApp bridge watchdog. Runs on the host PC next to bridge.js (same folder,
// so it reuses the bridge's node_modules and service-account file), as its own
// scheduled task. The bridge can't restart itself when it is the thing that is
// stuck, so this tiny separate process:
//   1. writes a heartbeat + "is the bridge running" to bridgeControl/{uid} every 30s
//   2. restarts the bridge when the app's button writes restartRequestedAt
//   3. restarts the bridge by itself when scheduled sends are overdue and nothing
//      has been sent for a while (bridge dead, or alive but not connected)
//
// The bridge is found by the localhost port held by single-instance.js (works
// even when Windows hides a process's command line), plus a command-line match.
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
const LOCK_PORT = 47831; // keep in sync with single-instance.js
const HEARTBEAT_MS = 30_000;
const CHECK_MS = 60_000;
const STALE_REQUEST_MS = 10 * 60_000;
const OVERDUE_MS = 5 * 60_000; // a due send waiting longer than this, with no progress, means stuck
const AUTO_COOLDOWN_MS = 15 * 60_000;
const AUTO_MAX = 3; // consecutive automatic restarts that did not help, then stop and only report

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

function validServiceAccount(p) {
  try {
    const j = JSON.parse(readFileSync(p, "utf8"));
    return j.type === "service_account" && !!j.private_key;
  } catch { return false; }
}

function findServiceAccount() {
  if (process.env.WA_SERVICE_ACCOUNT) return process.env.WA_SERVICE_ACCOUNT;
  if (process.env.GOOGLE_APPLICATION_CREDENTIALS && validServiceAccount(process.env.GOOGLE_APPLICATION_CREDENTIALS))
    return process.env.GOOGLE_APPLICATION_CREDENTIALS;
  // 1) the file bridge.js itself refers to (any quoted "....json" path in its source)
  try {
    const src = readFileSync(path.join(DIR, "bridge.js"), "utf8");
    for (const m of src.matchAll(/["'`]([^"'`\r\n]+\.json)["'`]/g)) {
      const p = path.resolve(DIR, m[1]);
      if (validServiceAccount(p)) return p;
    }
  } catch {}
  // 2) any service-account json near the bridge
  for (const dir of [DIR, path.join(DIR, ".secrets"), path.join(DIR, "secrets"), path.join(DIR, "..")]) {
    let names = [];
    try { names = readdirSync(dir); } catch { continue; }
    for (const n of names) {
      if (!n.toLowerCase().endsWith(".json") || /^(package|package-lock|tsconfig)/i.test(n)) continue;
      if (validServiceAccount(path.join(dir, n))) return path.join(dir, n);
    }
  }
  return null;
}

// PIDs of every running bridge: owner of the lock port + any node whose command line mentions bridge.js
async function listBridgePids() {
  const cmd =
    `$p=@(); ` +
    `$p += Get-NetTCPConnection -LocalPort ${LOCK_PORT} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $_.OwningProcess }; ` +
    `$p += Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'bridge\\.js' } | ForEach-Object { $_.ProcessId }; ` +
    `$p | Where-Object { $_ } | Sort-Object -Unique`;
  const out = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", cmd]);
  return out.split(/\r?\n/).map((s) => parseInt(s.trim(), 10)).filter((n) => Number.isInteger(n) && n > 0);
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
    // with the lock in place this should not happen; if it does, keep the newest
    pids.sort((a, b) => a - b);
    for (const pid of pids.slice(0, -1)) { log("restart: extra bridge process, killing", pid); await killPid(pid); }
  }
  log("restart: done", how);
  return how;
}

const saPath = findServiceAccount();
if (!saPath) {
  log("FATAL: no service-account json found. Set WA_SERVICE_ACCOUNT to its path.");
  process.exit(1);
}
log("starting; service account:", saPath, "| task:", TASK, "| dir:", DIR);
const app = initializeApp({ credential: cert(JSON.parse(readFileSync(saPath, "utf8"))) });
const db = getFirestore(app);

async function bridgeUids() {
  return (await db.collection("whatsappSessions").get()).docs.map((d) => d.id);
}

async function heartbeat() {
  try {
    const running = (await listBridgePids()).length > 0;
    const uids = await bridgeUids();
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

// ---- restart requests from the app's button -------------------------------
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
      { restartHandledAt: req, lastRestartAt: FieldValue.serverTimestamp(), lastRestartResult: result, lastRestartReason: "manual" },
      { merge: true }
    );
    lastProgress = Date.now();
    await heartbeat();
  });
}

function subscribeControl() {
  db.collection("bridgeControl").onSnapshot(
    (snap) => snap.docChanges().forEach((c) => { if (c.type !== "removed") handle(c.doc); }),
    (err) => { log("listener error:", err.message, "- retrying in 15s"); setTimeout(subscribeControl, 15_000); }
  );
}

// ---- automatic restart when scheduled sends are stuck ---------------------
// In memory: every command still waiting (pending/processing) and which
// accounts are connected. "Progress" = any command leaving the waiting set or
// changing status. Stuck = a command due > OVERDUE_MS ago, for a connected
// account, and no progress for OVERDUE_MS. Reads only changes after the first load.
const waiting = new Map(); // id -> {status, due, uid}
const sessionStatus = new Map(); // uid -> status
let lastProgress = Date.now();
let lastAuto = 0;
let autoCount = 0;
let gaveUpLogged = false;

function subscribeCommands() {
  db.collection("whatsappCommands").where("status", "in", ["pending", "processing"]).onSnapshot(
    (snap) => {
      for (const c of snap.docChanges()) {
        const id = c.doc.id;
        if (c.type === "removed") {
          if (waiting.delete(id)) lastProgress = Date.now();
          continue;
        }
        const d = c.doc.data();
        const prev = waiting.get(id);
        waiting.set(id, { status: d.status, due: (d.scheduledFor ?? d.createdAt)?.toMillis?.() ?? 0, uid: d.uid });
        if (c.type === "modified" && prev && prev.status !== d.status) lastProgress = Date.now();
      }
    },
    (err) => { log("commands listener error:", err.message, "- retrying in 15s"); setTimeout(subscribeCommands, 15_000); }
  );
}

function subscribeSessions() {
  db.collection("whatsappSessions").onSnapshot(
    (snap) => snap.docs.forEach((d) => sessionStatus.set(d.id, d.data().status)),
    (err) => { log("sessions listener error:", err.message, "- retrying in 15s"); setTimeout(subscribeSessions, 15_000); }
  );
}

function checkStuck() {
  const now = Date.now();
  const overdue = [...waiting.values()].filter(
    (p) => p.status === "pending" && p.due && now - p.due > OVERDUE_MS && sessionStatus.get(p.uid) === "connected"
  );
  if (overdue.length === 0) { autoCount = 0; gaveUpLogged = false; return; }
  if (now - lastProgress < OVERDUE_MS || now - lastAuto < AUTO_COOLDOWN_MS) return;
  if (autoCount >= AUTO_MAX) {
    if (!gaveUpLogged) { log(`auto-restart: ${AUTO_MAX} automatic restarts did not help, not restarting again until sends flow`); gaveUpLogged = true; }
    return;
  }
  autoCount++;
  lastAuto = now;
  const uids = [...new Set(overdue.map((p) => p.uid))];
  log(`auto-restart #${autoCount}: ${overdue.length} send(s) overdue, no progress for ${Math.round((now - lastProgress) / 60000)} min`);
  busy = busy.then(async () => {
    let result;
    try { result = await restartBridge(); } catch (e) { log("auto-restart error:", e.message); result = "failed"; }
    await Promise.all(
      uids.map((uid) =>
        db.collection("bridgeControl").doc(uid).set(
          { lastRestartAt: FieldValue.serverTimestamp(), lastRestartResult: result, lastRestartReason: "auto-overdue" },
          { merge: true }
        )
      )
    ).catch((e) => log("auto-restart report error:", e.message));
    lastProgress = Date.now();
    await heartbeat();
  });
}

subscribeControl();
subscribeSessions();
subscribeCommands();
await heartbeat();
setInterval(heartbeat, HEARTBEAT_MS);
setInterval(checkStuck, CHECK_MS);
process.on("uncaughtException", (e) => log("uncaught:", e.stack || e.message));
process.on("unhandledRejection", (e) => log("unhandled:", e?.stack || e));
