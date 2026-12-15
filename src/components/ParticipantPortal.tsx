import React, { useEffect, useRef, useState } from 'react';
import { Bell, CheckCircle2, Clock, Search, UserMinus, XCircle } from 'lucide-react';
import {
  ParticipantNotification,
  ProdiConfig,
  ProdiId,
  StudentRecapSummary,
} from '../types/osce';
import { playNotificationChime, unlockAudio } from '../utils/audioBell';
import { getAttendanceShortLabel, isStudentAbsent } from '../utils/osceHelpers';

interface PortalRecord {
  prodiId: ProdiId;
  prodiName: string;
  config: ProdiConfig;
  recap: StudentRecapSummary;
}

interface PortalPayload {
  found: boolean;
  records: PortalRecord[];
  notifications: ParticipantNotification[];
}

export const ParticipantPortal: React.FC = () => {
  const [nimInput, setNimInput] = useState('');
  const [activeNim, setActiveNim] = useState<string | null>(null);
  const [data, setData] = useState<PortalPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [liveToast, setLiveToast] = useState<ParticipantNotification | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const connectAndSubscribe = (nim: string) => {
    if (wsRef.current) {
      wsRef.current.close();
    }
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
    ws.onopen = () => {
      ws.send(JSON.stringify({ type: 'subscribe_student', nim }));
    };
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === 'student:portal_data') {
          setData(msg.payload);
        } else if (msg.type === 'notification:created') {
          setLiveToast(msg.notification);
          playNotificationChime(false);
        }
      } catch {
        // ignore
      }
    };
    wsRef.current = ws;
  };

  useEffect(() => {
    return () => {
      wsRef.current?.close();
    };
  }, []);

  const handleLookup = async (e: React.FormEvent) => {
    e.preventDefault();
    const clean = nimInput.trim();
    if (!clean) return;
    unlockAudio();
    setLoading(true);
    setActiveNim(clean);
    try {
      const res = await fetch(`/api/participant/${encodeURIComponent(clean)}`);
      const json = (await res.json()) as PortalPayload;
      setData(json);
      connectAndSubscribe(clean);
      if (json.found && json.notifications.some((n) => !n.readByStudent)) {
        await fetch(`/api/participant/${encodeURIComponent(clean)}/mark-read`, {
          method: 'POST',
        });
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 space-y-6">
      <div className="space-y-1">
        <h2 className="text-xl font-bold text-slate-900">Portal Hasil &amp; Notifikasi Peserta OSCE</h2>
        <p className="text-sm text-slate-500">
          Masukkan NIM Anda untuk memantau hasil stase dan menerima notifikasi otomatis secara
          real-time begitu penguji memvalidasi nilai.
        </p>
      </div>

      <form onSubmit={handleLookup} className="flex flex-col sm:flex-row gap-3">
        <input
          type="text"
          value={nimInput}
          onChange={(e) => setNimInput(e.target.value)}
          placeholder="Masukkan NIM peserta..."
          className="flex-1 min-h-11 px-4 py-2.5 rounded-xl border border-slate-300 bg-white text-sm font-mono-tabular focus:outline-none focus:ring-2 focus:ring-teal-600"
        />
        <button
          type="submit"
          disabled={loading}
          className="min-h-11 px-5 py-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 whitespace-nowrap cursor-pointer"
        >
          <Search className="w-4 h-4" />
          <span>{loading ? 'Mencari...' : 'Pantau Nilai & Notifikasi'}</span>
        </button>
      </form>

      {liveToast && (
        <div
          role="status"
          className="p-4 rounded-xl bg-teal-50 border border-teal-300 flex items-start justify-between gap-4"
        >
          <div className="flex items-start gap-3">
            <Bell className="w-5 h-5 text-teal-700 mt-0.5 shrink-0" />
            <div>
              <p className="text-sm font-bold text-teal-950">Notifikasi Nilai Baru Divalidasi</p>
              <p className="text-sm text-teal-900 mt-0.5">{liveToast.message}</p>
            </div>
          </div>
          <button
            type="button"
            onClick={() => setLiveToast(null)}
            className="text-xs font-semibold text-teal-800 hover:underline shrink-0"
          >
            Tutup
          </button>
        </div>
      )}

      {data && !data.found && (
        <div className="p-6 rounded-xl bg-slate-50 border border-slate-200 text-center text-sm text-slate-600">
          Data peserta dengan NIM <span className="font-mono-tabular font-semibold">{activeNim}</span> belum
          terdaftar di sistem. Hubungi Admin / KOC jika terjadi kesalahan penulisan NIM.
        </div>
      )}

      {data && data.found && (
        <div className="space-y-6">
          {data.records.map((rec) => (
            <div
              key={`${rec.prodiId}-${rec.recap.student.id}`}
              className="border border-slate-200 rounded-xl p-5 space-y-4"
            >
              <div className="flex flex-wrap items-start justify-between gap-3 pb-4 border-b border-slate-200">
                <div>
                  <h3 className="text-lg font-bold text-slate-900">{rec.recap.student.name}</h3>
                  <div className="text-sm text-slate-500 flex flex-wrap items-center gap-x-2 mt-0.5">
                    <span className="font-mono-tabular">{rec.recap.student.nim}</span>
                    <span aria-hidden="true">·</span>
                    <span>{rec.prodiName}</span>
                    <span aria-hidden="true">·</span>
                    <span>{rec.recap.groupName}</span>
                    <span aria-hidden="true">·</span>
                    <span>{rec.recap.student.daySession}</span>
                  </div>
                </div>

                <div className="text-right">
                  <div className="text-xs text-slate-500">Status Kelulusan</div>
                  <div
                    className={`mt-0.5 text-sm font-bold inline-flex items-center gap-1.5 ${
                      rec.recap.status === 'LULUS'
                        ? 'text-emerald-700'
                        : rec.recap.status === 'TIDAK LULUS'
                        ? 'text-red-700'
                        : rec.recap.status === 'TIDAK HADIR'
                        ? 'text-rose-700'
                        : 'text-amber-700'
                    }`}
                  >
                    {rec.recap.status === 'LULUS' && <CheckCircle2 className="w-4 h-4" />}
                    {rec.recap.status === 'TIDAK LULUS' && <XCircle className="w-4 h-4" />}
                    {rec.recap.status === 'TIDAK HADIR' && <UserMinus className="w-4 h-4" />}
                    {rec.recap.status === 'PROSES' && <Clock className="w-4 h-4" />}
                    <span>{rec.recap.status}</span>
                  </div>
                  {rec.recap.status === 'TIDAK HADIR' && (
                    <div className="text-xs text-rose-700 mt-0.5">
                      {getAttendanceShortLabel(rec.recap.student.attendanceStatus)}
                      {rec.recap.student.attendanceNote
                        ? ` — ${rec.recap.student.attendanceNote}`
                        : ''}
                    </div>
                  )}
                  <div className="text-xs font-mono-tabular text-slate-600 mt-0.5">
                    Total AM: {rec.recap.validatedCount > 0 ? rec.recap.totalActualMark.toFixed(2) : '-'} / NBL Total: {rec.recap.totalNbl.toFixed(2)} · Lulus{' '}
                    {rec.recap.passedStationsCount}/{rec.recap.totalActiveStations} Stase
                  </div>
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
                {rec.config.stations.map((st) => {
                  const sc = rec.recap.stationScores[st.id];
                  return (
                    <div
                      key={st.id}
                      className="p-3.5 rounded-lg border border-slate-200 bg-slate-50/70 space-y-1"
                    >
                      <div className="text-xs font-semibold text-slate-500">Stase {st.order}</div>
                      <div className="text-sm font-semibold text-slate-900 truncate" title={st.name}>
                        {st.name}
                      </div>
                      {sc ? (
                        <div className="pt-1 flex items-center justify-between text-xs gap-2">
                          <span className="font-mono-tabular font-bold text-base text-slate-900">
                            {sc.finalScore}
                            {sc.globalRating ? (
                              <span className="ml-1.5 text-xs font-semibold text-teal-800">
                                · {sc.globalRating} ({sc.globalScore})
                              </span>
                            ) : null}
                          </span>
                          <span
                            className={`font-semibold ${
                              sc.passedStation ? 'text-emerald-700' : 'text-red-700'
                            }`}
                          >
                            {sc.passedStation ? 'LULUS STASE' : 'TIDAK LULUS'}
                          </span>
                        </div>
                      ) : (
                        <div className="pt-1 text-xs text-slate-400">
                          {isStudentAbsent(rec.recap.student)
                            ? 'Peserta tidak hadir'
                            : 'Menunggu validasi penguji'}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          ))}

          {/* Notification History */}
          <div className="space-y-3">
            <h3 className="text-sm font-bold text-slate-800">
              Riwayat Notifikasi Validasi ({data.notifications.length})
            </h3>
            {data.notifications.length === 0 ? (
              <p className="text-sm text-slate-500">
                Belum ada notifikasi validasi nilai. Halaman ini akan otomatis menerima notifikasi
                ketika penguji memvalidasi stase Anda.
              </p>
            ) : (
              <div className="divide-y divide-slate-200 border border-slate-200 rounded-xl overflow-hidden">
                {data.notifications.map((notif) => (
                  <div key={notif.id} className="p-4 bg-white flex items-start justify-between gap-4">
                    <div className="space-y-1">
                      <div className="text-sm font-semibold text-slate-900">
                        {notif.stationName} · Nilai {notif.finalScore}
                      </div>
                      <p className="text-sm text-slate-600">{notif.message}</p>
                    </div>
                    <span className="text-xs font-mono-tabular text-slate-400 whitespace-nowrap">
                      {new Date(notif.createdAt).toLocaleTimeString('id-ID', {
                        hour: '2-digit',
                        minute: '2-digit',
                      })}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
