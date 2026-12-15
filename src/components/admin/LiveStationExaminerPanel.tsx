import React, { useMemo, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  RotateCcw,
  UserCheck,
  UserCog,
  X,
} from 'lucide-react';
import {
  ExaminerPublic,
  Group,
  PlottingAssignment,
  ProdiConfig,
  StationConfig,
} from '../../types/osce';
import { matchesExamSchedule } from '../../utils/osceHelpers';
import { saveStationLiveExaminerToPocketBase } from '../../services/pocketbaseSync';

interface LiveStationExaminerPanelProps {
  config: ProdiConfig;
  examiners: ExaminerPublic[];
  groups: Group[];
  plotting: PlottingAssignment[];
  activeGroupId?: string | null;
  activeQuestionIds?: Record<string, string>;
  token: string;
  onRefreshState: () => Promise<void>;
  title?: string;
  subtitle?: string;
}

export const LiveStationExaminerPanel: React.FC<LiveStationExaminerPanelProps> = ({
  config,
  examiners,
  groups,
  plotting,
  activeGroupId,
  activeQuestionIds = {},
  token,
  onRefreshState,
  title = 'Manajemen Penguji Stase Aktif (Penggantian Live)',
  subtitle = 'Ganti dosen penguji per stase saat hari-H tanpa memutus sesi tablet penguji, tanpa me-reset timer, dan tanpa mengubah nama penguji pada nilai yang sudah masuk.',
}) => {
  const [editingStation, setEditingStation] = useState<StationConfig | null>(null);
  const [inputMode, setInputMode] = useState<'select' | 'manual'>('select');
  const [selectedExaminerId, setSelectedExaminerId] = useState<string>('');
  const [manualName, setManualName] = useState<string>('');
  const [reason, setReason] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  const examinerById = useMemo(
    () => new Map(examiners.map((e) => [e.id, e])),
    [examiners]
  );

  const activeScheduleGroups = useMemo(() => {
    const prodiGroups = groups.filter((g) => g.prodiId === config.prodiId);
    if (activeGroupId) {
      const active = prodiGroups.find((g) => g.id === activeGroupId);
      if (active) return [active];
    }
    const kocDate = config.activeExamDate ?? '';
    const kocSession = typeof config.activeSession === 'number' ? config.activeSession : 0;
    const filtered = prodiGroups.filter((g) => matchesExamSchedule(g, kocDate, kocSession));
    return filtered.length > 0 ? filtered : prodiGroups;
  }, [groups, config.prodiId, config.activeExamDate, config.activeSession, activeGroupId]);

  const activeGroupIdSet = useMemo(
    () => new Set(activeScheduleGroups.map((g) => g.id)),
    [activeScheduleGroups]
  );

  const sortedStations = useMemo(
    () => [...config.stations].sort((a, b) => a.order - b.order),
    [config.stations]
  );

  const getPlottedExaminerSummary = (stationId: string): string => {
    const relevant = plotting.filter(
      (p) =>
        p.prodiId === config.prodiId &&
        p.stationId === stationId &&
        (activeGroupIdSet.size === 0 || activeGroupIdSet.has(p.groupId))
    );
    const names = new Set<string>();
    for (const p of relevant) {
      if (p.examinerId === 'exm-shared-dosen') {
        names.add('Dosen Penguji (Akun Bersama)');
      } else {
        const ex = examinerById.get(p.examinerId);
        if (ex?.name) names.add(ex.name);
      }
    }
    return names.size > 0 ? Array.from(names).join(', ') : 'Belum diplot';
  };

  const openModal = (station: StationConfig) => {
    setBanner(null);
    const currentId = (station.liveExaminerId || '').trim();
    const currentName = (station.liveExaminerName || '').trim();
    const matchesRegistered =
      Boolean(currentId) && (currentId === 'exm-shared-dosen' || examinerById.has(currentId));

    if (currentName && !matchesRegistered) {
      setInputMode('manual');
      setSelectedExaminerId('');
      setManualName(currentName);
    } else if (matchesRegistered) {
      setInputMode('select');
      setSelectedExaminerId(currentId);
      setManualName('');
    } else {
      setInputMode(examiners.length > 0 ? 'select' : 'manual');
      setSelectedExaminerId(examiners[0]?.id || '');
      setManualName('');
    }
    setReason(station.liveExaminerReason || '');
    setEditingStation(station);
  };

  const submitLiveExaminer = async (reset = false) => {
    if (!editingStation) return;
    setSaving(true);
    setBanner(null);

    try {
      const payload = reset
        ? { reset: true }
        : inputMode === 'select'
          ? {
              examinerId: selectedExaminerId,
              examinerName:
                selectedExaminerId === 'exm-shared-dosen'
                  ? 'Dosen Penguji'
                  : examinerById.get(selectedExaminerId)?.name || '',
              reason: reason.trim(),
            }
          : {
              examinerId: 'manual',
              examinerName: manualName.trim(),
              reason: reason.trim(),
            };

      if (!reset) {
        if (inputMode === 'select' && !selectedExaminerId) {
          setBanner({ type: 'err', text: 'Pilih dosen penguji pengganti dari daftar.' });
          setSaving(false);
          return;
        }
        if (inputMode === 'manual' && !manualName.trim()) {
          setBanner({
            type: 'err',
            text: 'Nama lengkap & gelar penguji pengganti wajib diisi.',
          });
          setSaving(false);
          return;
        }
      }

      const res = await fetch(
        `/api/admin/stations/${config.prodiId}/${encodeURIComponent(editingStation.id)}/live-examiner`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(payload),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        setBanner({ type: 'err', text: data.error || 'Gagal mengganti penguji stase.' });
        return;
      }

      const updatedStation = data.station as StationConfig;
      try {
        await saveStationLiveExaminerToPocketBase(
          config.prodiId,
          updatedStation,
          activeQuestionIds[editingStation.id] || null
        );
      } catch {
        // Non-fatal: server & WS broadcast already updated tablets immediately; auto-sync retries later
      }

      setEditingStation(null);
      setBanner({
        type: 'ok',
        text: reset
          ? `Penguji Stase ${updatedStation.order} dikembalikan ke penguji plotting awal.`
          : `Penguji Stase ${updatedStation.order} diganti live menjadi ${updatedStation.liveExaminerName}. Tablet stase otomatis diperbarui.`,
      });
      await onRefreshState();
    } catch {
      setBanner({ type: 'err', text: 'Gagal terhubung ke server saat memperbarui penguji.' });
    } finally {
      setSaving(false);
    }
  };

  const handleQuickReset = async (station: StationConfig) => {
    setSaving(true);
    setBanner(null);
    try {
      const res = await fetch(
        `/api/admin/stations/${config.prodiId}/${encodeURIComponent(station.id)}/live-examiner`,
        {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ reset: true }),
        }
      );
      const data = await res.json();
      if (!res.ok) {
        setBanner({ type: 'err', text: data.error || 'Gagal mengembalikan penguji stase.' });
        return;
      }
      const updatedStation = data.station as StationConfig;
      try {
        await saveStationLiveExaminerToPocketBase(
          config.prodiId,
          updatedStation,
          activeQuestionIds[station.id] || null
        );
      } catch {
        // Ignore offline/cooldown error; WS already synced
      }
      setBanner({
        type: 'ok',
        text: `Penguji Stase ${updatedStation.order} dikembalikan ke penguji awal.`,
      });
      await onRefreshState();
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <div className="flex items-center gap-2 text-sm font-bold text-slate-900">
            <UserCog className="w-4 h-4 text-teal-700 shrink-0" />
            <span>{title}</span>
          </div>
          <p className="text-xs text-slate-500 mt-0.5">{subtitle}</p>
        </div>
        <span className="text-xs font-semibold text-teal-800 bg-teal-50 border border-teal-200 rounded-lg px-2.5 py-1 self-start sm:self-auto whitespace-nowrap">
          {sortedStations.length} Stase Aktif
        </span>
      </div>

      {banner && (
        <div
          className={`px-3.5 py-2.5 rounded-xl border text-xs sm:text-sm flex items-center justify-between gap-2 ${
            banner.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <div className="flex items-center gap-2">
            {banner.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{banner.text}</span>
          </div>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="text-xs font-bold opacity-70 hover:opacity-100 cursor-pointer"
          >
            Tutup
          </button>
        </div>
      )}

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-3">
        {sortedStations.map((st) => {
          const plottedLabel = getPlottedExaminerSummary(st.id);
          const hasSubstitute = Boolean(st.liveExaminerName && st.liveExaminerName.trim());

          return (
            <div
              key={st.id}
              className={`rounded-xl border p-3.5 flex flex-col justify-between gap-3 ${
                hasSubstitute
                  ? 'border-amber-300 bg-amber-50/40'
                  : 'border-slate-200 bg-slate-50/50'
              }`}
            >
              <div className="space-y-1.5 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-mono-tabular text-xs font-bold text-teal-800">
                    STASE {st.order}
                  </span>
                  {hasSubstitute ? (
                    <span className="px-2 py-0.5 rounded bg-amber-100 border border-amber-300 text-[10px] font-bold text-amber-900">
                      Pengganti Live
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-[10px] font-semibold text-slate-600">
                      Plotting Utama
                    </span>
                  )}
                </div>
                <div className="text-sm font-bold text-slate-900 truncate" title={st.name}>
                  {st.name}
                </div>
                <div className="text-xs text-slate-600">
                  <span className="text-slate-500">Penguji Awal: </span>
                  <span className="font-medium text-slate-800">{plottedLabel}</span>
                </div>
                {hasSubstitute && (
                  <div className="pt-1 border-t border-amber-200/70 space-y-0.5">
                    <div className="text-xs font-bold text-amber-950 flex items-center gap-1.5">
                      <UserCheck className="w-3.5 h-3.5 text-amber-700 shrink-0" />
                      <span className="truncate">{st.liveExaminerName}</span>
                    </div>
                    {st.liveExaminerReason && (
                      <div className="text-[11px] text-amber-800 truncate">
                        Alasan: {st.liveExaminerReason}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-2 pt-1">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => openModal(st)}
                  className="flex-1 min-h-9 px-3 py-1.5 rounded-lg border border-teal-700 bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Ganti Penguji</span>
                </button>
                {hasSubstitute && (
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleQuickReset(st)}
                    title="Kembalikan ke penguji plotting awal"
                    className="min-h-9 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-xs font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-50"
                  >
                    <RotateCcw className="w-3.5 h-3.5" />
                    <span>Awal</span>
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Modal Ganti Penguji Stase Live */}
      {editingStation && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-live-examiner-title"
        >
          <div className="bg-white border border-slate-200 rounded-2xl max-w-lg w-full p-5 space-y-4 shadow-xl">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 id="modal-live-examiner-title" className="text-base font-bold text-slate-900">
                  Ganti Penguji Stase {editingStation.order}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">{editingStation.name}</p>
              </div>
              <button
                type="button"
                disabled={saving}
                onClick={() => setEditingStation(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                aria-label="Tutup modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 rounded-xl bg-teal-50/70 border border-teal-200 text-xs text-teal-950 space-y-1">
              <div className="font-semibold">Integritas Data &amp; Sesi Tablet Terjaga</div>
              <p className="text-teal-900">
                Nilai yang sudah masuk sebelum pergantian tetap tercatat atas nama penguji asal.
                Tablet stase yang sedang aktif langsung memperbarui nama penguji secara real-time
                tanpa logout dan tanpa me-reset timer.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-2 p-1 bg-slate-100 rounded-xl border border-slate-200">
              <button
                type="button"
                onClick={() => setInputMode('select')}
                className={`min-h-9 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  inputMode === 'select'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Pilih dari Daftar Dosen
              </button>
              <button
                type="button"
                onClick={() => setInputMode('manual')}
                className={`min-h-9 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  inputMode === 'manual'
                    ? 'bg-white text-slate-900 shadow-xs'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Input Nama &amp; Gelar Manual
              </button>
            </div>

            {inputMode === 'select' ? (
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Pilih Dosen Penguji Pengganti
                </label>
                <select
                  value={selectedExaminerId}
                  onChange={(e) => setSelectedExaminerId(e.target.value)}
                  className="w-full min-h-11 px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm"
                >
                  <option value="">-- Pilih Dosen Penguji --</option>
                  {examiners.map((ex) => (
                    <option key={ex.id} value={ex.id}>
                      {ex.name} (@{ex.username})
                    </option>
                  ))}
                  <option value="exm-shared-dosen">Dosen Penguji (Akun Bersama: dosen)</option>
                </select>
              </div>
            ) : (
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Lengkap &amp; Gelar Penguji Pengganti
                </label>
                <input
                  type="text"
                  value={manualName}
                  onChange={(e) => setManualName(e.target.value)}
                  placeholder="mis. dr. Ratna Dewi, Sp.Rad(K)"
                  maxLength={140}
                  className="w-full min-h-11 px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm"
                />
              </div>
            )}

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1">
                Alasan Pergantian (Opsional)
              </label>
              <input
                type="text"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder="mis. Pengganti Sesi Siang / Dosen Utama Berhalangan"
                maxLength={200}
                className="w-full min-h-10 px-3 py-2 rounded-xl border border-slate-300 bg-white text-sm"
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-100">
              {editingStation.liveExaminerName ? (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void submitLiveExaminer(true)}
                  className="min-h-10 px-3.5 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <RotateCcw className="w-3.5 h-3.5" />
                  <span>Kembalikan Penguji Awal</span>
                </button>
              ) : (
                <span />
              )}

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setEditingStation(null)}
                  className="min-h-10 px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => void submitLiveExaminer(false)}
                  className="min-h-10 px-4 py-2 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
                >
                  {saving ? 'Menyimpan...' : 'Simpan Pengganti'}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
