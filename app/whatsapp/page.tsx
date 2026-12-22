"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { collection, doc, getDocs, onSnapshot, query, where } from "firebase/firestore";
import { db } from "@/lib/firebase";
import { useAuth } from "@/context/AuthContext";
import { Group, getCurrentWeek, PROGRAM_WEEKS, isGroupActive, isGroupFinished, daysSinceProgramEnded } from "@/lib/groups";
import ScheduledMessagesModal from "@/components/ScheduledMessagesModal";
import { WhatsappCommand, WhatsappSession, WhatsappAttachment, prependLineToScheduledMessages, requestWhatsappConnection, queueWhatsappCommand, uploadWhatsappAttachment, previewStorageFile } from "@/lib/whatsapp";
import WhatsappConnectCard from "@/components/WhatsappConnectCard";
import LibraryAttachmentModal from "@/components/LibraryAttachmentModal";
import BroadcastAllModal from "@/components/BroadcastAllModal";
import BridgeRestartCard from "@/components/BridgeRestartCard";

const OPEN_STATE_LABEL: Record<string, string> = {
  open: "כל הקבוצות הפעילות פתוחות לכתיבה",
  closed: "כל הקבוצות הפעילות סגורות (רק אדמינים)",
  mixed: "חלק פתוחות, חלק סגורות",
  none: "אין כרגע קבוצות פעילות מקושרות",
};

export default function WhatsappManagementPage() {
  const { user, loading } = useAuth();
  const [session, setSession] = useState<WhatsappSession | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [fetchingGroups, setFetchingGroups] = useState(true);
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [libraryAttachment, setLibraryAttachment] = useState<WhatsappAttachment | null>(null);
  const [showLibrary, setShowLibrary] = useState(false);
  const [scheduled, setScheduled] = useState<WhatsappCommand[]>([]);
  const [showScheduled, setShowScheduled] = useState(false);
  const [showBroadcast, setShowBroadcast] = useState(false);
  const [scheduledAt, setScheduledAt] = useState("");
  const [sending, setSending] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [bulkBusy, setBulkBusy] = useState<"open" | "close" | null>(null);
  const [closeGroupId, setCloseGroupId] = useState("");
  const [closeText, setCloseText] = useState("");
  const [closing, setClosing] = useState(false);
  const [closeFeedback, setCloseFeedback] = useState("");
  const [tagBusy, setTagBusy] = useState(false);
  const [tagFeedback, setTagFeedback] = useState("");

  const addAllTag = async () => {
    const upcoming = scheduled.filter((m) => m.scheduledFor!.toMillis() > Date.now()).length;
    if (!confirm(`להוסיף שורת @all בתחילת כל ההודעות המתוזמנות הבאות (${upcoming} הודעות)?`)) return;
    setTagBusy(true);
    setTagFeedback("");
    try {
      const { updated, skipped, failed } = await prependLineToScheduledMessages(scheduled, "@all");
      setTagFeedback(
        `עודכנו ${updated} הודעות` +
          (skipped ? `, ${skipped} דולגו (כבר עם @all, ללא טקסט או שעברו)` : "") +
          (failed ? `, ${failed} נכשלו (כנראה כבר נשלחו)` : "")
      );
    } finally {
      setTagBusy(false);
    }
  };

  useEffect(() => {
    if (!user) return;
    return onSnapshot(doc(db, "whatsappSessions", user.uid), (snap) => setSession(snap.data() ?? {}));
  }, [user]);

  // Every send still waiting its turn that has a scheduled time. Kept live so
  // the count on the button and the list stay current as the bridge sends
  // them or as cancellations land.
  useEffect(() => {
    if (!user) return;
    const q = query(
      collection(db, "whatsappCommands"),
      where("uid", "==", user.uid),
      where("type", "==", "send"),
      where("status", "==", "pending")
    );
    return onSnapshot(
      q,
      (snap) =>
        setScheduled(
          snap.docs
            .map((d) => ({ id: d.id, ...d.data() } as WhatsappCommand))
            .filter((m) => m.scheduledFor)
            .sort((a, b) => a.scheduledFor!.toMillis() - b.scheduledFor!.toMillis())
        ),
      (err) => console.error("scheduled messages subscription error:", err)
    );
  }, [user]);

  const fetchGroups = async () => {
    if (!user) return;
    setFetchingGroups(true);
    try {
      const snap = await getDocs(query(collection(db, "groups"), where("userId", "==", user.uid)));
      setGroups(
        snap.docs
          .map((d) => ({ id: d.id, ...d.data() } as Group))
          .filter((g) => g.whatsappGroups && g.whatsappGroups.length > 0 && !g.whatsappArchived)
          .sort((a, b) => a.name.localeCompare(b.name, "he"))
      );
    } finally {
      setFetchingGroups(false);
    }
  };

  useEffect(() => {
    fetchGroups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  // Bulk open/close, sending, and the "current status" summary all only
  // make sense for groups still in their active week range — a finished
  // cycle shouldn't be touched or counted by any of them.
  const activeGroups = groups.filter((g) => isGroupActive(g.startDate, g.program));

  const openState = useMemo(() => {
    if (activeGroups.length === 0) return "none";
    const states = activeGroups.map((g) => g.whatsappOpen);
    if (states.every((s) => s === true)) return "open";
    if (states.every((s) => s === false)) return "closed";
    return "mixed";
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups]);

  const runBulk = async (type: "open" | "close") => {
    if (!user || activeGroups.length === 0) return;
    setBulkBusy(type);
    try {
      await Promise.all(
        activeGroups.flatMap((g) =>
          (g.whatsappGroups ?? []).map((link) =>
            queueWhatsappCommand({ uid: user.uid, waGroupId: link.id, appGroupId: g.id, type })
          )
        )
      );
    } finally {
      setBulkBusy(null);
    }
  };

  // Closing is the inverse: only cycles that already ran their full week
  // range are candidates, longest-finished first (closure normally happens
  // a week after the cycle ends, so the oldest ones are the most overdue).
  const finishedGroups = [...groups]
    .filter((g) => isGroupFinished(g.startDate, g.program))
    .sort((a, b) => (daysSinceProgramEnded(b.startDate, b.program) ?? 0) - (daysSinceProgramEnded(a.startDate, a.program) ?? 0));

  // Newest cycle (lowest current week) first.
  const composerGroups = [...activeGroups].sort(
    (a, b) =>
      (getCurrentWeek(a.startDate, a.program) ?? Infinity) - (getCurrentWeek(b.startDate, b.program) ?? Infinity)
  );

  const selectedGroups = composerGroups.filter((g) => selectedGroupIds.includes(g.id));
  const allSelected = composerGroups.length > 0 && selectedGroupIds.length === composerGroups.length;

  const toggleGroup = (id: string) => {
    setSelectedGroupIds((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [...ids, id]));
  };

  const toggleSelectAll = () => {
    setSelectedGroupIds(allSelected ? [] : composerGroups.map((g) => g.id));
  };

  const sendMessage = async () => {
    if (!user || selectedGroups.length === 0 || (!text.trim() && !file && !libraryAttachment)) return;
    setSending(true);
    setFeedback("");
    try {
      const attachment = file
        ? await uploadWhatsappAttachment(user.uid, file)
        : libraryAttachment ?? undefined;
      await Promise.all(
        selectedGroups.flatMap((g) =>
          (g.whatsappGroups ?? []).map((link) =>
            queueWhatsappCommand({
              uid: user.uid,
              waGroupId: link.id,
              appGroupId: g.id,
              type: "send",
              text: text.trim() || undefined,
              attachment,
              scheduledFor: scheduledAt ? new Date(scheduledAt) : undefined,
            })
          )
        )
      );
      setFeedback(
        scheduledAt
          ? `ההודעה תוזמנה ל-${selectedGroups.length} קבוצות.`
          : `ההודעה נשלחה לתור עבור ${selectedGroups.length} קבוצות.`
      );
      setText("");
      setFile(null);
      setLibraryAttachment(null);
      setScheduledAt("");
      setSelectedGroupIds([]);
    } catch (err) {
      setFeedback(err instanceof Error ? err.message : "שגיאה בשליחה, נסה שוב");
    } finally {
      setSending(false);
    }
  };

  const closeTargetGroup = groups.find((g) => g.id === closeGroupId);

  const runCloseGroup = async () => {
    if (!user || !closeTargetGroup) return;
    const links = closeTargetGroup.whatsappGroups ?? [];
    const sendStep = closeText.trim() ? "לשלוח את הודעת הסגירה, " : "";
    const groupsNote = links.length > 1 ? ` (${links.length} קבוצות וואטסאפ מקושרות)` : "";
    if (
      !confirm(
        `לנעול את "${closeTargetGroup.name}"${groupsNote} לכתיבת אדמינים בלבד, ${sendStep}ולהעביר לארכיון?\n\nזו פעולה שאי אפשר לבטל אוטומטית מתוך האפליקציה.`
      )
    ) {
      return;
    }
    setClosing(true);
    setCloseFeedback("");
    try {
      await Promise.all(
        (closeTargetGroup.whatsappGroups ?? []).map((link) =>
          queueWhatsappCommand({
            uid: user.uid,
            waGroupId: link.id,
            appGroupId: closeTargetGroup.id,
            type: "closeGroup",
            text: closeText.trim() || undefined,
          })
        )
      );
      setCloseFeedback("נוהל הסגירה נשלח לביצוע.");
      setCloseText("");
      setCloseGroupId("");
    } catch (err) {
      setCloseFeedback(err instanceof Error ? err.message : "שגיאה, נסה שוב");
    } finally {
      setClosing(false);
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50">
        <div className="w-8 h-8 border-4 border-indigo-600 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  if (!user) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-gray-50" dir="rtl">
        <Link href="/" className="text-indigo-600 font-semibold">יש להתחבר תחילה</Link>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50" dir="rtl">
      <header className="bg-white border-b border-gray-100 sticky top-0 z-10">
        <div className="max-w-3xl mx-auto px-4 sm:px-6 py-4 flex items-center gap-3">
          <Link href="/" className="text-gray-300 hover:text-gray-600 transition text-2xl leading-none shrink-0">
            ›
          </Link>
          <h1 className="text-xl sm:text-2xl font-black text-gray-800">ניהול וואטסאפ</h1>
        </div>
      </header>

      <main className="max-w-3xl mx-auto px-4 sm:px-6 py-6 sm:py-8 flex flex-col gap-6">
        <WhatsappConnectCard session={session} onConnect={() => requestWhatsappConnection(user.uid)} />

        <BridgeRestartCard uid={user.uid} />

        <div className="flex gap-3">
          <Link
            href="/whatsapp/templates"
            className="flex-1 block text-center bg-white border border-gray-200 hover:border-indigo-300 hover:bg-indigo-50 text-gray-700 hover:text-indigo-700 font-semibold px-6 py-3 rounded-xl transition shadow-sm"
          >
            ספריית הודעות
          </Link>
          <button
            onClick={() => setShowScheduled(true)}
            className="flex-1 flex items-center justify-center gap-2 bg-white border border-gray-200 hover:border-indigo-300 hover:bg-indigo-50 text-gray-700 hover:text-indigo-700 font-semibold px-6 py-3 rounded-xl transition shadow-sm"
          >
            הודעות מתוזמנות
            {scheduled.length > 0 && (
              <span className="bg-indigo-600 text-white text-xs font-bold rounded-full min-w-[20px] h-5 px-1.5 flex items-center justify-center">
                {scheduled.length}
              </span>
            )}
          </button>
        </div>

        {scheduled.length > 0 && (
          <div className="flex flex-col gap-1">
            <button
              onClick={addAllTag}
              disabled={tagBusy}
              className="bg-white border border-gray-200 hover:border-indigo-300 hover:bg-indigo-50 text-gray-700 hover:text-indigo-700 font-semibold px-6 py-3 rounded-xl transition shadow-sm disabled:opacity-50"
            >
              {tagBusy ? "מעדכן..." : "הוסף @all בתחילת כל ההודעות המתוזמנות"}
            </button>
            {tagFeedback && <p className="text-sm text-gray-500 px-1">{tagFeedback}</p>}
          </div>
        )}

        {session?.status === "connected" && (
          <>
            <button
              onClick={() => setShowBroadcast(true)}
              className="flex items-center justify-center gap-2 bg-white border border-red-200 hover:bg-red-50 text-red-700 font-semibold px-6 py-3 rounded-xl transition shadow-sm"
            >
              <span className="bg-red-600 text-white rounded-full w-5 h-5 flex items-center justify-center text-xs font-black">!</span>
              הודעה לכל הקבוצות (כולל ארכיון)
            </button>

            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 px-5 py-4 sm:px-8 sm:py-5 flex flex-col gap-3" dir="rtl">
              <h2 className="text-lg font-bold text-gray-800">כל הקבוצות הפעילות</h2>
              <p className="text-sm text-gray-400">{OPEN_STATE_LABEL[openState]}</p>
              <div className="flex gap-3">
                <button
                  onClick={() => runBulk("open")}
                  disabled={bulkBusy !== null || activeGroups.length === 0}
                  className="flex-1 bg-green-50 hover:bg-green-100 text-green-700 font-semibold rounded-xl py-2.5 text-sm transition disabled:opacity-50"
                >
                  {bulkBusy === "open" ? "פותח..." : "פתח את כל הקבוצות"}
                </button>
                <button
                  onClick={() => runBulk("close")}
                  disabled={bulkBusy !== null || activeGroups.length === 0}
                  className="flex-1 bg-red-50 hover:bg-red-100 text-red-700 font-semibold rounded-xl py-2.5 text-sm transition disabled:opacity-50"
                >
                  {bulkBusy === "close" ? "סוגר..." : "סגור את כל הקבוצות"}
                </button>
              </div>
            </div>

            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 px-5 py-4 sm:px-8 sm:py-5 flex flex-col gap-4" dir="rtl">
              <h2 className="text-lg font-bold text-gray-800">שליחת הודעה</h2>

              {fetchingGroups ? (
                <p className="text-sm text-gray-400">טוען קבוצות...</p>
              ) : activeGroups.length === 0 ? (
                <p className="text-sm text-gray-400">
                  {groups.length === 0
                    ? "אין עדיין קבוצות מקושרות לוואטסאפ. ניתן לקשר קבוצה דרך עריכת קבוצה בעמוד הראשי."
                    : "אין קבוצות פעילות כרגע לשליחת הודעות אליהן."}
                </p>
              ) : (
                <>
                  <div className="flex flex-col gap-1.5">
                    <div className="flex items-center justify-between">
                      <label className="text-sm font-medium text-gray-600">קבוצות ({selectedGroupIds.length} נבחרו)</label>
                      <button type="button" onClick={toggleSelectAll} className="text-xs font-semibold text-indigo-600 hover:underline">
                        {allSelected ? "בטל הכל" : "בחר הכל"}
                      </button>
                    </div>
                    <div className="border border-gray-200 rounded-xl max-h-32 overflow-y-auto">
                      {composerGroups.map((g) => {
                        const week = getCurrentWeek(g.startDate, g.program);
                        const total = PROGRAM_WEEKS[g.program];
                        const checked = selectedGroupIds.includes(g.id);
                        return (
                          <label
                            key={g.id}
                            className={`flex items-center gap-2 px-4 py-2.5 text-sm border-b last:border-b-0 border-gray-100 cursor-pointer transition ${
                              checked ? "bg-indigo-50" : "hover:bg-gray-50"
                            }`}
                          >
                            <input type="checkbox" checked={checked} onChange={() => toggleGroup(g.id)} className="shrink-0" />
                            <span className={checked ? "text-indigo-800 font-medium" : "text-gray-700"}>
                              {g.program} · {g.name} · {week ? `שבוע ${week}/${total}` : "לא פעיל"}
                              {(g.whatsappGroups?.length ?? 0) > 1 ? ` (${g.whatsappGroups!.length} קבוצות)` : ""}
                            </span>
                          </label>
                        );
                      })}
                    </div>
                  </div>

                  <textarea
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="טקסט ההודעה..."
                    rows={4}
                    className="border border-gray-200 rounded-xl px-4 py-3 text-gray-800 bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition placeholder:text-gray-300 resize-none"
                  />

                  <div className="flex flex-wrap items-center gap-3">
                    <label className="text-sm font-semibold text-indigo-600 hover:underline cursor-pointer">
                      {file ? "החלף קובץ" : "צרף קובץ"}
                      <input
                        type="file"
                        onChange={(e) => {
                          setFile(e.target.files?.[0] ?? null);
                          setLibraryAttachment(null);
                        }}
                        className="hidden"
                      />
                    </label>
                    <button
                      type="button"
                      onClick={() => setShowLibrary(true)}
                      className="text-sm font-semibold text-indigo-600 hover:underline"
                    >
                      צירוף קובץ מספרייה
                    </button>
                    {(file || libraryAttachment) && (
                      <span className="text-sm text-gray-500 flex items-center gap-2 min-w-0">
                        <span className="truncate">{file ? file.name : libraryAttachment!.name}</span>
                        <button
                          type="button"
                          onClick={() => {
                            if (file) window.open(URL.createObjectURL(file), "_blank");
                            else if (libraryAttachment) previewStorageFile(libraryAttachment.path);
                          }}
                          className="text-indigo-500 hover:text-indigo-700 shrink-0 font-semibold"
                        >
                          תצוגה מקדימה
                        </button>
                        <button
                          type="button"
                          onClick={() => { setFile(null); setLibraryAttachment(null); }}
                          className="text-gray-400 hover:text-gray-600 shrink-0"
                        >
                          ✕
                        </button>
                      </span>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-3">
                    <label className="text-sm text-gray-500 flex items-center gap-2">
                      תזמון (אופציונלי):
                      <input
                        type="datetime-local"
                        value={scheduledAt}
                        onChange={(e) => setScheduledAt(e.target.value)}
                        className="border border-gray-200 rounded-lg px-2 py-1.5 text-sm text-gray-700 bg-gray-50"
                      />
                    </label>
                    <button
                      onClick={sendMessage}
                      disabled={sending || selectedGroupIds.length === 0 || (!text.trim() && !file && !libraryAttachment)}
                      className="mr-auto bg-indigo-600 hover:bg-indigo-700 text-white font-semibold rounded-xl px-5 py-2 text-sm transition disabled:opacity-50"
                    >
                      {sending ? "שולח..." : scheduledAt ? "תזמן שליחה" : "שלח עכשיו"}
                    </button>
                  </div>

                  {feedback && <p className="text-sm text-gray-500">{feedback}</p>}
                </>
              )}
            </div>

            <div className="bg-white rounded-2xl shadow-sm border border-gray-100 px-5 py-4 sm:px-8 sm:py-5 flex flex-col gap-4" dir="rtl">
              <div>
                <h2 className="text-lg font-bold text-gray-800">סגירת קבוצה</h2>
                <p className="text-sm text-gray-400 mt-1">
                  נוהל סיום מחזור: נועל את הקבוצה לכתיבת אדמינים בלבד ומעביר לארכיון (עם הודעת סגירה אופציונלית).
                </p>
              </div>

              {finishedGroups.length === 0 ? (
                <p className="text-sm text-gray-400">אין קבוצות שסיימו ומחכות לסגירה.</p>
              ) : (
                <>
                  <div className="flex flex-col gap-1.5">
                    <label className="text-sm font-medium text-gray-600">קבוצה לסגירה</label>
                    <select
                      value={closeGroupId}
                      onChange={(e) => setCloseGroupId(e.target.value)}
                      className="border border-gray-200 rounded-xl px-4 py-3 text-gray-800 bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition"
                    >
                      <option value="">בחר קבוצה...</option>
                      {finishedGroups.map((g) => {
                        const days = daysSinceProgramEnded(g.startDate, g.program);
                        return (
                          <option key={g.id} value={g.id}>
                            {g.program} · {g.name} · הסתיימה לפני {days} ימים
                            {(g.whatsappGroups?.length ?? 0) > 1 ? ` (${g.whatsappGroups!.length} קבוצות)` : ""}
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <textarea
                    value={closeText}
                    onChange={(e) => setCloseText(e.target.value)}
                    placeholder="טקסט הודעת הסגירה... (אופציונלי)"
                    rows={4}
                    className="border border-gray-200 rounded-xl px-4 py-3 text-gray-800 bg-gray-50 focus:outline-none focus:ring-2 focus:ring-indigo-400 focus:border-transparent transition placeholder:text-gray-300 resize-none"
                  />

                  <button
                    onClick={runCloseGroup}
                    disabled={closing || !closeGroupId}
                    className="bg-red-600 hover:bg-red-700 text-white font-semibold rounded-xl px-5 py-2.5 text-sm transition disabled:opacity-50 self-start"
                  >
                    {closing ? "מבצע..." : "בצע נוהל סגירה"}
                  </button>

                  {closeFeedback && <p className="text-sm text-gray-500">{closeFeedback}</p>}
                </>
              )}
            </div>
          </>
        )}
      </main>

      {showScheduled && (
        <ScheduledMessagesModal
          messages={scheduled}
          groups={groups}
          waNames={Object.fromEntries((session?.groups ?? []).map((g) => [g.id, g.name]))}
          onClose={() => setShowScheduled(false)}
        />
      )}

      {showBroadcast && (
        <BroadcastAllModal uid={user.uid} onClose={() => setShowBroadcast(false)} />
      )}

      {showLibrary && (
        <LibraryAttachmentModal
          onClose={() => setShowLibrary(false)}
          onSelect={(attachment) => {
            setLibraryAttachment(attachment);
            setFile(null);
          }}
        />
      )}
    </div>
  );
}
