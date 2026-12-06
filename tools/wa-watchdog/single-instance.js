// Single-instance lock for bridge.js. Imported as the FIRST import of bridge.js
// (the installer adds `import "./single-instance.js";`). It holds a TCP port on
// localhost for as long as the process lives; a second copy cannot get the port
// and exits right away, before bridge.js connects to WhatsApp, so two copies can
// never fight over the same WhatsApp login (the cause of the connect/close loops).
//
// Exit code 3 = "another bridge is already running". The scheduled task retries
// failed runs every minute, so if the other copy dies this one takes over.
// The watchdog finds the bridge by this port, so it also finds copies whose
// command line Windows hides.
import net from "node:net";
import { writeFileSync } from "node:fs";

export const LOCK_PORT = 47831;

const srv = net.createServer((s) => s.destroy());
await new Promise((resolve) => {
  srv.once("error", (e) => {
    if (e.code === "EADDRINUSE") {
      console.log(`[single-instance] another bridge is already running (port ${LOCK_PORT}), exiting`);
      process.exit(3);
    }
    // Any other problem with the lock must not stop the bridge from working.
    console.log("[single-instance] lock unavailable:", e.message);
    resolve();
  });
  srv.listen(LOCK_PORT, "127.0.0.1", () => {
    try { writeFileSync(new URL("./bridge.pid", import.meta.url), String(process.pid)); } catch {}
    resolve();
  });
});
