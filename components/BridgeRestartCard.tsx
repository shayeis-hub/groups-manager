"use client";

import { useEffect, useState } from "react";
import { doc, onSnapshot } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { BridgeControl, requestBridgeRestart } from "@/lib/bridgeControl";

const WATCHDOG_ALIVE_MS = 90_000; // heartbeat is every ~30s
const NO_ANSWER_MS = 90_000;

const RESULT_LABEL: Record<string, string> = {
  "ok-task": "השירות הופעל מחדש",
  "ok-direct": "השירות הופעל מחדש (ישירות, לא דרך המשימה המתוזמנת)",
  failed: "ההפעלה נכשלה, צריך לבדוק במחשב המארח",
  stale: "הבקשה הייתה ישנה מדי ולא בוצעה",
};

function clock(ms: number) {
  return new Date(ms).toLocaleTimeString("he-IL", { hour: "2-digit", minute: "2-digit" });
}

export default function BridgeRestartCard({ uid }: { uid: string }) {
  const [ctl, setCtl] = useState<BridgeControl | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    return onSnapshot(
      doc(db, "bridgeControl", uid),
      (snap) => setCtl((snap.data({ serverTimestamps: "estimate" }) as BridgeControl | undefined) ?? {}),
      (err) => console.error("bridgeControl subscription error:", err)
    );
  }, [uid]);

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 10_000);
    return () => clearInterval(t);
  }, []);

  if (ctl === null) return null;

  const seen = ctl.watchdogSeenAt?.toMillis();
  const watchdogAlive = seen !== undefined && now - seen < WATCHDOG_ALIVE_MS;
  const requested = ctl.restartRequestedAt?.toMillis();
  const handled = ctl.restartHandledAt?.toMillis();
  const pending = requested !== undefined && (handled === undefined || handled < requested);
  const noAnswer = pending && now - requested! > NO_ANSWER_MS;

  const restart = async () => {
    setBusy(true);
    setError("");
    try {
      await requestBridgeRestart(uid);
    } catch (err) {
      setError(err instanceof Error ? err.message : "שגיאה, נסה שוב");
    } finally {
      setBusy(false);
    }
  };

  let statusText: string;
  let statusColor = "text-gray-500";
  if (!watchdogAlive) {
    statusText = "השומר במחשב המארח לא מחובר כרגע, הכפתור יפעל רק כשהוא יחזור";
    statusColor = "text-amber-700";
  } else if (ctl.bridgeRunning) {
    statusText = "התהליך של שירות הווטסאפ רץ במחשב המארח";
    statusColor = "text-green-700";
  } else {
    statusText = "התהליך של שירות הווטסאפ לא רץ במחשב המארח";
    statusColor = "text-red-700";
  }

  return (
    <div className="bg-white rounded-2xl shadow-sm border border-gray-100 px-5 py-4 sm:px-8 sm:py-5 flex flex-col gap-3" dir="rtl">
      <div className="flex items-center gap-3">
        <div className="flex-1 min-w-0">
          <h2 className="text-lg font-bold text-gray-800">שירות הווטסאפ במחשב המארח</h2>
          <p className={`text-sm ${statusColor}`}>{statusText}</p>
        </div>
        <button
          onClick={restart}
          disabled={busy || (pending && !noAnswer)}
          className="shrink-0 bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-xl px-4 py-2.5 text-sm transition disabled:opacity-50"
        >
          {pending && !noAnswer ? "מפעיל..." : ctl.bridgeRunning === false && watchdogAlive ? "הפעל את השירות" : "הפעל מחדש"}
        </button>
      </div>

      {pending && !noAnswer && <p className="text-sm text-gray-500">הבקשה נשלחה, ההפעלה אורכת כחצי דקה...</p>}
      {noAnswer && (
        <p className="text-sm text-amber-700">
          אין תגובה מהמחשב המארח. ייתכן שהוא כבוי, במצב שינה או בלי אינטרנט, או שהשומר לא רץ.
        </p>
      )}
      {!pending && handled !== undefined && ctl.lastRestartResult && (
        <p className="text-sm text-gray-500">
          הפעלה אחרונה ב-{clock((ctl.lastRestartAt ?? ctl.restartHandledAt)!.toMillis())}
          {ctl.lastRestartReason === "auto-overdue" ? " (אוטומטית, כי הודעות מתוזמנות התעכבו)" : ""}: {RESULT_LABEL[ctl.lastRestartResult] ?? ctl.lastRestartResult}
        </p>
      )}
      {error && <p className="text-sm text-red-600">{error}</p>}
    </div>
  );
}
