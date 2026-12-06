import { doc, setDoc, serverTimestamp, Timestamp } from "firebase/firestore";
import { db } from "@/lib/firebase";

// One doc per coach in `bridgeControl`, shared between the app and the small
// "watchdog" process that runs next to the WhatsApp bridge on the host PC.
// The bridge itself can't be asked to restart itself when it is the thing
// that's stuck, so this is a separate process:
//   - the app writes restartRequestedAt (the only field clients may write);
//   - the watchdog (Admin SDK) writes everything else: a heartbeat, whether
//     the bridge process is running, and the outcome of each restart.
export interface BridgeControl {
  restartRequestedAt?: Timestamp;
  watchdogSeenAt?: Timestamp; // heartbeat, every ~30s
  bridgeRunning?: boolean; // a node process running bridge.js exists on the host
  restartHandledAt?: Timestamp; // copy of the restartRequestedAt it last handled
  lastRestartAt?: Timestamp;
  lastRestartResult?: "ok-task" | "ok-direct" | "failed" | "stale";
  lastRestartReason?: "manual" | "auto-overdue"; // auto = the watchdog saw due sends stuck and restarted by itself
}

export async function requestBridgeRestart(uid: string) {
  await setDoc(doc(db, "bridgeControl", uid), { restartRequestedAt: serverTimestamp() }, { merge: true });
}
