import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  MessageSquare,
  Play,
  Send,
  X,
} from 'lucide-react';
import { PauseIncidentLog, ProdiId, TimerState } from '../../types/osce';

interface KocPauseAlertPanelProps {
  pauseLogs: PauseIncidentLog[];
  timers: Record<ProdiId, TimerState>;
  onReply: (logId: string, message: string) => Promise<void>;
  onResumeProdi: (prodiId: ProdiId) => Promise<void>;
  onResolveLog: (logId: string) => Promise<void>;
}

const KOC_REPLY_PRESETS = [
  'Silakan lanjutkan ujian.',
  'Tim teknis sedang menuju stase Anda.',
  'Mohon tunggu sebentar, sedang dicek KOC.',
  'Gunakan perangkat cadangan di bilik.',
];

export const KocPauseAlertPanel: React.FC<KocPauseAlertPanelProps> = ({
  pauseLogs,
  timers,
  onReply,
  onResumeProdi,
  onResolveLog,
}) => {
  const [draftReplies, setDraftReplies] = useState<Record<string, string>>({});
  const [sendingId, setSendingId] = useState<string | null>(null);
  const [resumingId, setResumingId] = useState<string | null>(null);
  const [errorById, setErrorById] = useState<Record<string, string>>({});

  const activeLogs = useMemo(() => {
    return (pauseLogs || [])
      .filter((log) => log.status === 'ACTIVE')
      .sort((a, b) => {
        const tb = new Date(b.pausedAt || b.updatedAt).getTime() || 0;
        const ta = new Date(a.pausedAt || a.updatedAt).getTime() || 0;
        return tb - ta;
      });
  }, [pauseLogs]);

  if (activeLogs.length === 0) {
    return null;
  }

  const handleSendReply = async (e: React.FormEvent, logId: string) => {
    e.preventDefault();
    const message = (draftReplies[logId] || '').trim();
    if (!message || sendingId) return;
    setSendingId(logId);
    setErrorById((prev) => ({ ...prev, [logId]: '' }));
    try {
      await onReply(logId, message);
      setDraftReplies((prev) => ({ ...prev, [logId]: '' }));
    } catch (err) {
      setErrorById((prev) => ({
        ...prev,
        [logId]: err instanceof Error ? err.message : 'Gagal mengirim balasan KOC.',
      }));
    } finally {
      setSendingId(null);
    }
  };

  const handleResume = async (log: PauseIncidentLog) => {
    if (resumingId) return;
    setResumingId(log.id);
    setErrorById((prev) => ({ ...prev, [log.id]: '' }));
    try {
      const targetTimer = timers[log.prodiId];
      if (targetTimer && targetTimer.phase === 'PAUSED') {
        await onResumeProdi(log.prodiId);
      } else {
        await onResolveLog(log.id);
      }
    } catch (err) {
      setErrorById((prev) => ({
        ...prev,
        [log.id]: err instanceof Error ? err.message : 'Gagal melanjutkan timer ujian.',
      }));
    } finally {
      setResumingId(null);
    }
  };

  return (
    <section
      aria-label="Notifikasi Darurat Pause Penguji"
      className="space-y-3"
    >
      {activeLogs.map((log) => {
        const draft = draftReplies[log.id] || '';
        const isSending = sendingId === log.id;
        const isResuming = resumingId === log.id;
        const errorMsg = errorById[log.id];
        const replies = Array.isArray(log.replies) ? log.replies : [];
        const targetTimerPaused = timers[log.prodiId]?.phase === 'PAUSED';

        return (
          <div
            key={log.id}
            role="alert"
            className="rounded-2xl border-2 border-red-400 bg-red-50 shadow-sm overflow-hidden"
          >
            {/* Header Bar */}
            <div className="px-4 sm:px-5 py-3.5 bg-red-600 text-white flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-center gap-2.5">
                <AlertTriangle className="w-5 h-5 text-amber-200 shrink-0 animate-pulse" />
                <div>
                  <div className="text-xs font-bold uppercase tracking-wider text-red-100">
                    Notifikasi Darurat Pause Penguji · {log.prodiName}
                  </div>
                  <div className="text-sm sm:text-base font-bold">
                    {log.stationName}
                    {log.groupName && log.groupName !== '-' ? ` · ${log.groupName}` : ''}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isResuming}
                  onClick={() => handleResume(log)}
                  className="min-h-10 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs sm:text-sm font-bold inline-flex items-center gap-2 shadow-xs cursor-pointer"
                >
                  <Play className="w-4 h-4" />
                  <span>
                    {isResuming
                      ? 'Melanjutkan...'
                      : targetTimerPaused
                        ? 'Lanjutkan / Resume Ujian'
                        : 'Tandai Selesai'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={isResuming}
                  onClick={() => onResolveLog(log.id)}
                  className="p-2 rounded-lg text-red-100 hover:bg-red-700 cursor-pointer"
                  title="Tutup kartu notifikasi ini"
                  aria-label="Tutup notifikasi pause"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            {/* Body: Incident Details + Real-Time Quick Reply */}
            <div className="p-4 sm:p-5 space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-xs sm:text-sm">
                <div className="rounded-xl bg-white border border-red-200 px-3.5 py-2.5">
                  <div className="text-[11px] font-semibold text-slate-500 uppercase">
                    Dosen Penguji
                  </div>
                  <div className="font-bold text-slate-900 mt-0.5">{log.examinerName}</div>
                </div>
                <div className="rounded-xl bg-white border border-red-200 px-3.5 py-2.5">
                  <div className="text-[11px] font-semibold text-slate-500 uppercase">
                    Lokasi Stase &amp; Prodi
                  </div>
                  <div className="font-bold text-slate-900 mt-0.5">
                    {log.stationName} ({log.prodiId === 'radiologi' ? 'Radiologi' : 'TRP'})
                  </div>
                </div>
                <div className="rounded-xl bg-white border border-red-200 px-3.5 py-2.5">
                  <div className="text-[11px] font-semibold text-slate-500 uppercase flex items-center gap-1">
                    <Clock className="w-3 h-3" />
                    <span>Waktu Kejadian</span>
                  </div>
                  <div className="font-bold font-mono-tabular text-slate-900 mt-0.5">
                    {new Date(log.pausedAt).toLocaleTimeString('id-ID', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}{' '}
                    WIB
                  </div>
                </div>
              </div>

              <div className="rounded-xl bg-white border border-red-200 px-4 py-3">
                <div className="text-xs font-bold text-red-900 uppercase tracking-wide">
                  Alasan Pause dari Penguji:
                </div>
                <p className="text-sm font-semibold text-slate-900 mt-1">
                  &ldquo;{log.reason}&rdquo;
                </p>
              </div>

              {/* Sent Replies History */}
              {(replies.length > 0 || log.kocReply) && (
                <div className="rounded-xl bg-teal-50/90 border border-teal-200 p-3.5 space-y-2">
                  <div className="flex items-center gap-1.5 text-xs font-bold text-teal-900">
                    <CheckCircle2 className="w-3.5 h-3.5 text-teal-700" />
                    <span>Balasan Terkirim ke Tablet Penguji:</span>
                  </div>
                  {replies.length > 0 ? (
                    <div className="space-y-1.5">
                      {replies.map((rep) => (
                        <div
                          key={rep.id}
                          className="rounded-lg bg-white border border-teal-200 px-3 py-2 text-xs sm:text-sm text-slate-900 flex items-start justify-between gap-3"
                        >
                          <div>
                            <span className="font-bold text-teal-900">{rep.senderName}: </span>
                            <span>{rep.message}</span>
                          </div>
                          <span className="font-mono-tabular text-[11px] text-slate-500 shrink-0">
                            {new Date(rep.createdAt).toLocaleTimeString('id-ID', {
                              hour: '2-digit',
                              minute: '2-digit',
                              second: '2-digit',
                            })}
                          </span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="rounded-lg bg-white border border-teal-200 px-3 py-2 text-xs sm:text-sm text-slate-900">
                      <span className="font-bold text-teal-900">
                        {log.kocReplyBy || 'Admin / KOC'}:{' '}
                      </span>
                      <span>{log.kocReply}</span>
                    </div>
                  )}
                </div>
              )}

              {/* Quick Reply Form */}
              <form
                onSubmit={(e) => handleSendReply(e, log.id)}
                className="rounded-xl bg-white border border-red-200 p-3.5 space-y-2.5"
              >
                <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
                  <MessageSquare className="w-3.5 h-3.5 text-teal-700" />
                  <span>Balas Cepat Instruksi ke {log.stationName}:</span>
                </div>

                <div className="flex flex-wrap gap-1.5">
                  {KOC_REPLY_PRESETS.map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setDraftReplies((prev) => ({ ...prev, [log.id]: preset }))}
                      className="px-2.5 py-1 rounded-lg border border-slate-200 bg-slate-50 hover:bg-teal-50 hover:border-teal-300 text-xs font-medium text-slate-700 cursor-pointer transition-colors"
                    >
                      {preset}
                    </button>
                  ))}
                </div>

                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={draft}
                    onChange={(e) =>
                      setDraftReplies((prev) => ({ ...prev, [log.id]: e.target.value }))
                    }
                    maxLength={1000}
                    placeholder="Ketik balasan atau instruksi KOC untuk dosen penguji..."
                    className="flex-1 min-h-11 px-3.5 py-2 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                  <button
                    type="submit"
                    disabled={isSending || !draft.trim()}
                    className="min-h-11 px-4 py-2 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:bg-slate-300 disabled:text-slate-500 text-white text-xs sm:text-sm font-bold inline-flex items-center justify-center gap-2 shrink-0 cursor-pointer"
                  >
                    <Send className="w-4 h-4" />
                    <span>{isSending ? 'Mengirim...' : 'Kirim Balasan'}</span>
                  </button>
                </div>

                {errorMsg && (
                  <div className="text-xs font-semibold text-red-700">{errorMsg}</div>
                )}
              </form>
            </div>
          </div>
        );
      })}
    </section>
  );
};
