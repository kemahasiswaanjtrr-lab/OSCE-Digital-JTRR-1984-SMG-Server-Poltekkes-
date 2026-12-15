import React, { useEffect, useState } from 'react';
import {
  BookOpen,
  Calendar,
  Check,
  Coffee,
  Lock,
  Plus,
  RefreshCw,
  Save,
  Sparkles,
  Trash2,
  UserCheck,
  Users,
} from 'lucide-react';
import {
  ASSESSMENT_ASPECTS,
  EXAM_SESSION_NUMBERS,
  ExaminerPlottingSchedule,
  ExaminerPublic,
  Group,
  PlottingAssignment,
  ProdiConfig,
  ProdiId,
  QuestionItem,
  StationConfig,
  TRP_STANDARD_STATION_NAMES,
} from '../../types/osce';
import {
  buildRotationSequence,
  formatIndonesianDate,
  getEffectiveStationDivisor,
  getItemExamDate,
  getItemSessionNumber,
  getTodayIsoDate,
  isValidIsoDate,
  matchesExamSchedule,
  normalizeActiveAspects,
  normalizeEnabledSessions,
  normalizeNblMethod,
  normalizeProdiId,
  normalizeQuestionPackage,
  parseFlexibleExamDate,
  resolveActiveQuestionForStation,
  sortGroupsChronologically,
} from '../../utils/osceHelpers';
import { hardDeleteStationInPocketBase } from '../../services/pocketbaseSync';
import { HardDeleteConfirmModal } from './HardDeleteConfirmModal';

interface ProdiStationSettingsProps {
  configs: Record<ProdiId, ProdiConfig>;
  prodiId: ProdiId;
  activeQuestionIds: Record<string, string>;
  groups?: Group[];
  examiners?: ExaminerPublic[];
  plotting?: PlottingAssignment[];
  examinerSchedules?: ExaminerPlottingSchedule[];
  questionBank?: QuestionItem[];
  activeGroupId?: string | null;
  onSaveConfig: (prodiId: ProdiId, updated: ProdiConfig) => Promise<void>;
  onSyncFromQuestions: (prodiId: ProdiId, stationId?: string) => Promise<void>;
}

export const ProdiStationSettings: React.FC<ProdiStationSettingsProps> = ({
  configs,
  prodiId,
  activeQuestionIds,
  groups = [],
  examiners = [],
  plotting = [],
  examinerSchedules = [],
  questionBank = [],
  activeGroupId = null,
  onSaveConfig,
  onSyncFromQuestions,
}) => {
  const [draft, setDraft] = useState<ProdiConfig>(configs[prodiId]);
  const [selectedStationId, setSelectedStationId] = useState<string>(
    configs[prodiId].stations[0]?.id || ''
  );
  const [previewGroupId, setPreviewGroupId] = useState<string>('');
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [stationToDelete, setStationToDelete] = useState<StationConfig | null>(null);
  const [deletingStation, setDeletingStation] = useState(false);

  useEffect(() => {
    const cfg = configs[prodiId];
    setDraft(JSON.parse(JSON.stringify(cfg)));
    setSelectedStationId((prev) =>
      cfg.stations.some((s) => s.id === prev) ? prev : cfg.stations[0]?.id || ''
    );
    setFeedback(null);
  }, [prodiId, configs]);

  const activeStation =
    draft.stations.find((s) => s.id === selectedStationId) || draft.stations[0];

  const targetProdi = normalizeProdiId(prodiId);
  const prodiGroups = sortGroupsChronologically(
    groups.filter((g) => normalizeProdiId(g.prodiId) === targetProdi),
    draft.activeExamDate || draft.examDate || ''
  );
  const activeScheduleDate = draft.activeExamDate ?? draft.examDate ?? '';
  const activeScheduleSession =
    typeof draft.activeSession === 'number' ? draft.activeSession : 0;
  const activeScheduleGroups = prodiGroups.filter((g) =>
    matchesExamSchedule(g, activeScheduleDate, activeScheduleSession)
  );

  useEffect(() => {
    if (prodiGroups.length === 0) {
      setPreviewGroupId('');
      return;
    }
    setPreviewGroupId((prev) => {
      if (prev && prodiGroups.some((g) => g.id === prev)) return prev;
      if (activeGroupId && prodiGroups.some((g) => g.id === activeGroupId)) {
        return activeGroupId;
      }
      if (activeScheduleGroups.length > 0) {
        return activeScheduleGroups[0].id;
      }
      return prodiGroups[0].id;
    });
  }, [prodiId, activeGroupId, groups.length, activeScheduleDate, activeScheduleSession]);

  const selectedPreviewGroup =
    prodiGroups.find((g) => g.id === previewGroupId) ||
    (activeGroupId ? prodiGroups.find((g) => g.id === activeGroupId) : undefined) ||
    activeScheduleGroups[0] ||
    prodiGroups[0] ||
    null;

  const examinerById = new Map(examiners.map((ex) => [ex.id, ex]));
  const prodiGroupById = new Map(prodiGroups.map((g) => [g.id, g]));
  const prodiPlotting = plotting.filter(
    (p) => normalizeProdiId(p.prodiId) === targetProdi
  );
  const prodiExaminerSchedules = examinerSchedules.filter(
    (es) => normalizeProdiId(es.prodiId) === targetProdi
  );

  // Track which examiners already have explicit per-group plotting in a (date, session)
  // so schedule-level fallback never leaks across parallel circuits.
  const examinerExplicitScheduleKeys = new Map<string, Set<string>>();
  for (const p of prodiPlotting) {
    const grp = prodiGroupById.get(p.groupId);
    if (!grp) continue;
    const key = `${getItemExamDate(grp, '')}|${getItemSessionNumber(grp, 1)}`;
    const existing = examinerExplicitScheduleKeys.get(p.examinerId) || new Set<string>();
    existing.add(key);
    examinerExplicitScheduleKeys.set(p.examinerId, existing);
  }

  const resolveStationSyncContext = (station: StationConfig) => {
    const activeQuestion = resolveActiveQuestionForStation({
      prodiId: targetProdi,
      station,
      questionBank,
      activeQuestionIds,
      activePackage: draft.activeQuestionPackage,
    });

    const plottedNames: string[] = [];
    const seenNames = new Set<string>();
    const addExaminerName = (name?: string | null) => {
      const clean = String(name || '').trim();
      if (!clean) return;
      const key = clean.toLowerCase();
      if (!seenNames.has(key)) {
        seenNames.add(key);
        plottedNames.push(clean);
      }
    };

    if (selectedPreviewGroup) {
      const directPlots = prodiPlotting.filter(
        (p) => p.groupId === selectedPreviewGroup.id && p.stationId === station.id
      );
      for (const p of directPlots) {
        addExaminerName(examinerById.get(p.examinerId)?.name);
      }

      if (plottedNames.length === 0) {
        const gDate = getItemExamDate(selectedPreviewGroup, '');
        const gSes = getItemSessionNumber(selectedPreviewGroup, 1);
        for (const es of prodiExaminerSchedules) {
          const explicitKeys = examinerExplicitScheduleKeys.get(es.examinerId);
          if (explicitKeys && explicitKeys.has(`${gDate}|${gSes}`)) continue;

          const keys = Array.isArray(es.scheduleKeys) ? es.scheduleKeys : [];
          const matchedKey = keys.find((rk) => {
            const [dRaw = '', sRaw = '', stRaw = ''] = String(rk || '').split('|');
            const dNorm = parseFlexibleExamDate(dRaw);
            const sNorm = Number(sRaw) || 0;
            const dateOk = !dNorm || dNorm === gDate;
            const sesOk = sNorm === 0 || sNorm === gSes;
            const stationOk = stRaw ? stRaw === station.id : es.stationId === station.id;
            return dateOk && sesOk && stationOk;
          });
          if (matchedKey) {
            addExaminerName(es.examinerName || examinerById.get(es.examinerId)?.name);
          }
        }
      }
    } else {
      for (const p of prodiPlotting) {
        if (p.stationId !== station.id) continue;
        const grp = prodiGroupById.get(p.groupId);
        if (grp && !matchesExamSchedule(grp, activeScheduleDate, activeScheduleSession)) {
          continue;
        }
        addExaminerName(examinerById.get(p.examinerId)?.name);
      }

      if (plottedNames.length === 0) {
        for (const es of prodiExaminerSchedules) {
          const keys = Array.isArray(es.scheduleKeys) ? es.scheduleKeys : [];
          const matchedKey = keys.find((rk) => {
            const [dRaw = '', sRaw = '', stRaw = ''] = String(rk || '').split('|');
            const dNorm = parseFlexibleExamDate(dRaw);
            const sNorm = Number(sRaw) || 0;
            const dateOk = !activeScheduleDate || !dNorm || dNorm === activeScheduleDate;
            const sesOk =
              !(activeScheduleSession >= 1 && activeScheduleSession <= 10) ||
              sNorm === 0 ||
              sNorm === activeScheduleSession;
            const stationOk = stRaw ? stRaw === station.id : es.stationId === station.id;
            return dateOk && sesOk && stationOk;
          });
          if (matchedKey) {
            addExaminerName(es.examinerName || examinerById.get(es.examinerId)?.name);
          }
        }
      }
    }

    const liveSubName = String(station.liveExaminerName || '').trim();
    const effectiveExaminerLabel = liveSubName
      ? `${liveSubName}${plottedNames.length > 0 ? ` (Pengganti dari ${plottedNames[0]})` : ' (Pengganti Live)'}`
      : plottedNames.join(', ');

    return {
      activeQuestion,
      plottedNames,
      liveSubName,
      effectiveExaminerLabel,
    };
  };

  const activePackageMode = normalizeQuestionPackage(draft.activeQuestionPackage);
  const activePackageLabel =
    activePackageMode === 'pre'
      ? 'Pre Istirahat (Paket A)'
      : activePackageMode === 'post'
      ? 'Post Istirahat (Paket B)'
      : 'Paket Aktif per Stase';

  const updateStation = (stationId: string, updater: (st: StationConfig) => StationConfig) => {
    setDraft((prev) => ({
      ...prev,
      stations: prev.stations.map((s) => (s.id === stationId ? updater(s) : s)),
    }));
  };

  const toggleAspect = (stationId: string, aspectId: number) => {
    if (aspectId === 6) return; // Aspek 6 selalu aktif permanen
    updateStation(stationId, (st) => {
      const current = normalizeActiveAspects(st.activeAspects);
      const exists = current.includes(aspectId);
      const next = exists
        ? current.filter((id) => id !== aspectId)
        : [...current, aspectId];
      return {
        ...st,
        activeAspects: normalizeActiveAspects(next),
        manuallyOverridden: st.syncedFromQuestionId ? true : st.manuallyOverridden,
      };
    });
  };

  const handleAddStation = () => {
    const nextNum = draft.stations.length + 1;
    const newStation: StationConfig = {
      id: `${prodiId}-stase-${Date.now().toString(36)}`,
      order: nextNum,
      name: `Stase ${nextNum}`,
      activeAspects: [1, 3, 4, 6],
    };
    setDraft((prev) => {
      const nextStations = [...prev.stations, newStation];
      return {
        ...prev,
        stations: nextStations,
        totalRotations: nextStations.length + 1,
      };
    });
    setSelectedStationId(newStation.id);
  };

  const handleRemoveStation = (stationId: string) => {
    if (draft.stations.length <= 1) return;
    const target = draft.stations.find((s) => s.id === stationId);
    if (!target) return;
    setStationToDelete(target);
  };

  const confirmDeleteStation = async () => {
    if (!stationToDelete || draft.stations.length <= 1) return;
    setDeletingStation(true);
    setFeedback(null);
    try {
      const targetId = stationToDelete.id;
      const filtered = draft.stations
        .filter((s) => s.id !== targetId)
        .map((s, idx) => ({ ...s, order: idx + 1 }));
      const nextRot = Math.max(filtered.length + 1, draft.totalRotations - 1);
      const updatedConfig: ProdiConfig = {
        ...draft,
        stations: filtered,
        totalRotations: nextRot,
        restStationPosition: Math.min(draft.restStationPosition, nextRot),
      };
      setDraft(updatedConfig);
      if (selectedStationId === targetId) {
        setSelectedStationId(filtered[0]?.id || '');
      }
      await onSaveConfig(prodiId, updatedConfig);
      await hardDeleteStationInPocketBase(prodiId, targetId);
      setStationToDelete(null);
      setFeedback({
        type: 'ok',
        text: `Data berhasil dihapus permanen dari PocketBase (Stase ${stationToDelete.order} — ${stationToDelete.name}).`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text:
          err instanceof Error
            ? err.message
            : 'Gagal menghapus konfigurasi stase dari PocketBase.',
      });
    } finally {
      setDeletingStation(false);
    }
  };

  const handleLoadTrpTemplate = () => {
    if (prodiId !== 'trp') return;
    setDraft((prev) => {
      const stations: StationConfig[] = TRP_STANDARD_STATION_NAMES.map((name, idx) => {
        const existing = prev.stations[idx];
        return {
          id: existing?.id || `trp-stase-${idx + 1}`,
          order: idx + 1,
          name,
          activeAspects: existing?.activeAspects?.length
            ? normalizeActiveAspects(existing.activeAspects)
            : [1, 3, 4, 6],
        };
      });
      return {
        ...prev,
        totalRotations: 8,
        defaultCapacity: 8,
        stations,
      };
    });
    setFeedback({
      type: 'ok',
      text: 'Template 7 stase standar TRP dimuat. Klik "Simpan Konfigurasi" untuk menerapkan.',
    });
  };

  const handleSyncAllOrOne = async (stationId?: string) => {
    setSyncing(true);
    setFeedback(null);
    try {
      await onSyncFromQuestions(prodiId, stationId);
      setFeedback({
        type: 'ok',
        text: stationId
          ? 'Nama stase dan aspek penilaian aktif berhasil disinkronkan ulang dari Soal Aktif Bank Soal.'
          : 'Seluruh stase yang memiliki Soal Aktif berhasil disinkronkan dari Bank Soal.',
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menyinkronkan dari Bank Soal.',
      });
    } finally {
      setSyncing(false);
    }
  };

  const handleSave = async () => {
    setFeedback(null);
    const cleanExamDate = isValidIsoDate(draft.examDate)
      ? String(draft.examDate).trim()
      : getTodayIsoDate();
    const cleanEnabledSessions = normalizeEnabledSessions(draft.enabledSessions);
    const cleanActiveSession =
      typeof draft.activeSession === 'number' &&
      draft.activeSession >= 0 &&
      draft.activeSession <= 10
        ? draft.activeSession
        : cleanEnabledSessions[0] ?? 1;

    const normalizedDraft: ProdiConfig = {
      ...draft,
      divisor: 12,
      nblMethod: normalizeNblMethod(draft.nblMethod),
      examDate: cleanExamDate,
      enabledSessions: cleanEnabledSessions,
      activeExamDate: isValidIsoDate(draft.activeExamDate)
        ? draft.activeExamDate
        : cleanExamDate,
      activeSession: cleanActiveSession,
      stations: draft.stations.map((s) => ({
        ...s,
        activeAspects: normalizeActiveAspects(s.activeAspects),
      })),
    };

    setSaving(true);
    try {
      await onSaveConfig(prodiId, normalizedDraft);
      setFeedback({
        type: 'ok',
        text: `Konfigurasi ${draft.name} berhasil disimpan dan disinkronkan ke seluruh bilik.`,
      });
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menyimpan konfigurasi.',
      });
    } finally {
      setSaving(false);
    }
  };

  const rotationPreview = buildRotationSequence(draft);
  const activeQuestionsCount = Object.keys(activeQuestionIds || {}).length;
  const syncedCount = draft.stations.filter(
    (s) => s.syncedFromQuestionId && !s.manuallyOverridden
  ).length;

  return (
    <div className="space-y-6">
      {/* Header Workspace */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-bold text-slate-900">
              Pengaturan Stase &amp; Rubrik Penilaian
            </h2>
            <span className="px-2.5 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-xs font-bold text-teal-800">
              {draft.name} ({draft.stations.length}+1)
            </span>
            {syncedCount > 0 && (
              <span className="px-2.5 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800 inline-flex items-center gap-1">
                <Sparkles className="w-3.5 h-3.5" />
                <span>{syncedCount} Stase Tersinkronisasi Otomatis dari Bank Soal</span>
              </span>
            )}
          </div>
          <p className="text-sm text-slate-500 mt-0.5">
            Nama Stase &amp; Aspek Penilaian aktif otomatis terisi mengikuti soal yang diaktifkan di
            Bank Soal OSCE, dan tetap dapat disesuaikan secara manual.
          </p>
        </div>

        {activeQuestionsCount > 0 && (
          <button
            type="button"
            disabled={syncing}
            onClick={() => handleSyncAllOrOne()}
            className="min-h-10 px-3.5 py-2 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 text-xs font-semibold text-teal-900 inline-flex items-center gap-1.5 self-start sm:self-auto shrink-0 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${syncing ? 'animate-spin' : ''}`} />
            <span>Sinkronkan Semua dari Soal Aktif</span>
          </button>
        )}
      </div>

      {/* Global Prodi Parameters */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h3 className="text-base font-bold text-slate-900">Parameter Umum · {draft.name}</h3>
          {prodiId === 'trp' && (
            <button
              type="button"
              onClick={handleLoadTrpTemplate}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-teal-300 bg-teal-50 text-teal-900 hover:bg-teal-100 text-xs font-semibold inline-flex items-center gap-2 cursor-pointer"
            >
              <Sparkles className="w-4 h-4" />
              <span>Muat Template Nama Stase Standar TRP</span>
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              Total Rotasi (Aktif + Istirahat)
            </label>
            <input
              type="number"
              min={draft.stations.length + 1}
              max={16}
              value={draft.totalRotations}
              onChange={(e) => {
                const val = Math.max(draft.stations.length + 1, Number(e.target.value));
                setDraft((p) => ({
                  ...p,
                  totalRotations: val,
                  restStationPosition: Math.min(p.restStationPosition, val),
                }));
              }}
              className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 text-sm font-mono-tabular"
            />
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              Posisi Nomor Stase Istirahat
            </label>
            <select
              value={draft.restStationPosition}
              onChange={(e) =>
                setDraft((p) => ({ ...p, restStationPosition: Number(e.target.value) }))
              }
              className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono-tabular"
            >
              {Array.from({ length: draft.totalRotations }, (_, idx) => idx + 1).map((pos) => (
                <option key={pos} value={pos}>
                  Rotasi ke-{pos} (Istirahat)
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              Kapasitas Default / Kelompok
            </label>
            <input
              type="number"
              min={1}
              max={30}
              value={draft.defaultCapacity}
              onChange={(e) =>
                setDraft((p) => ({ ...p, defaultCapacity: Math.max(1, Number(e.target.value)) }))
              }
              className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 text-sm font-mono-tabular"
            />
          </div>

          <div className="sm:col-span-2 lg:col-span-2">
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              Metode Penentuan Nilai Batas Lulus (Cut-off Score / NBL)
            </label>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() =>
                  setDraft((p) => ({ ...p, divisor: 12, nblMethod: 'borderline_group' }))
                }
                title="NBL stase dihitung dari rata-rata nilai checklist (Y) mahasiswa dengan Global Rating = 2 (Borderline)"
                className={`px-2.5 py-2 rounded-md text-left transition-colors cursor-pointer ${
                  normalizeNblMethod(draft.nblMethod) === 'borderline_group'
                    ? 'bg-white text-slate-900 shadow-sm ring-1 ring-teal-600/30'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <div className="text-xs font-bold leading-tight">Borderline Group Method</div>
                <div className="text-[10px] text-slate-500 mt-0.5 leading-tight">
                  Metode Rata-Rata Kelompok Borderline
                </div>
              </button>
              <button
                type="button"
                onClick={() =>
                  setDraft((p) => ({ ...p, divisor: 12, nblMethod: 'borderline_regression' }))
                }
                title="NBL stase dihitung dari regresi linear sederhana Y = a + bX pada titik X = 2 (Standar Nasional OSCE)"
                className={`px-2.5 py-2 rounded-md text-left transition-colors cursor-pointer ${
                  normalizeNblMethod(draft.nblMethod) === 'borderline_regression'
                    ? 'bg-white text-teal-900 shadow-sm ring-1 ring-teal-600/40'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <div className="text-xs font-bold leading-tight flex items-center gap-1.5 flex-wrap">
                  <span>Borderline Regression Method</span>
                  <span className="px-1.5 py-0.2 rounded bg-teal-50 text-teal-700 border border-teal-200 text-[9px] font-bold">
                    Default
                  </span>
                </div>
                <div className="text-[10px] text-slate-500 mt-0.5 leading-tight">
                  Regresi Statistik — Standar Nasional OSCE
                </div>
              </button>
            </div>
          </div>

          <div className="sm:col-span-2 lg:col-span-3">
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              Syarat Kelulusan Akhir (Otomatis Mengikuti Metode NBL)
            </label>
            <div className="rounded-lg border border-teal-200 bg-teal-50/70 px-3.5 py-2.5 space-y-1">
              <div className="text-xs font-bold text-teal-900">
                Kelulusan Otomatis: Total Actual Mark (AM) Peserta ≥ NBL Total Seluruh Stase Aktif
              </div>
              <p className="text-[11px] text-slate-600 leading-relaxed">
                NBL tiap stase ({draft.stations.length} stase aktif) dan{' '}
                <strong className="text-slate-800">NBL Total (∑ NBL Stase)</strong> dihitung
                otomatis menggunakan{' '}
                <strong className="text-teal-800">
                  {normalizeNblMethod(draft.nblMethod) === 'borderline_group'
                    ? 'Borderline Group Method (Rata-Rata Kelompok Borderline)'
                    : 'Borderline Regression Method (Regresi Statistik — Standar Nasional OSCE)'}
                </strong>
                . Standar default ({draft.passingGrade}) hanya digunakan sebagai fallback bila data
                borderline/regresi pada suatu stase belum mencukupi.
              </p>
            </div>
          </div>
        </div>

        {/* Pengaturan Tanggal Pelaksanaan Ujian & Sesi (Sesi 1 s.d. 10) */}
        <div className="pt-4 border-t border-slate-200 grid grid-cols-1 lg:grid-cols-12 gap-4 items-start">
          <div className="lg:col-span-4">
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              Tanggal Pelaksanaan Ujian (Date Picker)
            </label>
            <div className="flex items-center gap-2">
              <div className="relative flex-1">
                <Calendar className="w-4 h-4 text-teal-700 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="date"
                  value={isValidIsoDate(draft.examDate) ? draft.examDate : getTodayIsoDate()}
                  onChange={(e) => {
                    const nextDate = e.target.value;
                    setDraft((p) => ({
                      ...p,
                      examDate: nextDate,
                      activeExamDate: nextDate,
                    }));
                  }}
                  className="w-full min-h-11 pl-9 pr-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono-tabular"
                />
              </div>
            </div>
            <div className="text-xs font-semibold text-teal-800 mt-1.5">
              Tampilan Jadwal:{' '}
              {formatIndonesianDate(
                isValidIsoDate(draft.examDate) ? draft.examDate : getTodayIsoDate()
              )}
            </div>
          </div>

          <div className="lg:col-span-5">
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              Sesi Ujian Diaktifkan (Sesi 1 s.d. Sesi 10)
            </label>
            <div className="flex flex-wrap gap-2">
              {EXAM_SESSION_NUMBERS.map((num) => {
                const enabledList = normalizeEnabledSessions(draft.enabledSessions);
                const isOn = enabledList.includes(num);
                return (
                  <button
                    key={num}
                    type="button"
                    onClick={() => {
                      const exists = enabledList.includes(num);
                      if (exists && enabledList.length <= 1) return; // Minimal 1 sesi aktif
                      const next = exists
                        ? enabledList.filter((s) => s !== num)
                        : [...enabledList, num].sort((a, b) => a - b);
                      setDraft((p) => ({
                        ...p,
                        enabledSessions: next,
                        activeSession:
                          p.activeSession && p.activeSession > 0 && !next.includes(p.activeSession)
                            ? next[0]
                            : p.activeSession,
                      }));
                    }}
                    className={`min-h-11 px-3.5 py-2 rounded-lg border text-xs font-bold transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
                      isOn
                        ? 'border-teal-700 bg-teal-50 text-teal-900'
                        : 'border-slate-200 bg-white text-slate-500 hover:bg-slate-50'
                    }`}
                  >
                    {isOn && <Check className="w-3.5 h-3.5 text-teal-700" />}
                    <span>Sesi {num}</span>
                  </button>
                );
              })}
            </div>
            <div className="text-xs text-slate-500 mt-1.5">
              Sesi aktif tersedia saat membagi kelompok peserta &amp; filter Timer KOC.
            </div>
          </div>

          <div className="lg:col-span-3">
            <label className="block text-xs font-semibold text-slate-600 mb-1.5">
              Sesi Berlangsung Default (Timer &amp; Penguji)
            </label>
            <select
              value={typeof draft.activeSession === 'number' ? draft.activeSession : 1}
              onChange={(e) => {
                const nextVal = Number(e.target.value);
                setDraft((p) => {
                  const currentEnabled = normalizeEnabledSessions(p.enabledSessions);
                  const nextEnabled =
                    nextVal >= 1 && nextVal <= 10 && !currentEnabled.includes(nextVal)
                      ? [...currentEnabled, nextVal].sort((a, b) => a - b)
                      : currentEnabled;
                  return {
                    ...p,
                    activeSession: nextVal,
                    enabledSessions: nextEnabled,
                  };
                });
              }}
              className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-medium"
            >
              <option value={0}>Semua Sesi Aktif</option>
              {EXAM_SESSION_NUMBERS.map((num) => {
                const isEnabled = normalizeEnabledSessions(draft.enabledSessions).includes(num);
                return (
                  <option key={num} value={num}>
                    Sesi {num}
                    {isEnabled ? '' : ' (Nonaktif)'}
                  </option>
                );
              })}
            </select>
          </div>
        </div>

        {/* Rotation Sequence Strip */}
        <div className="pt-3 border-t border-slate-200">
          <div className="text-xs font-semibold text-slate-500 mb-2">
            Urutan Rotasi ({draft.stations.length} Stase Aktif + 1 Stase Istirahat):
          </div>
          <div className="flex flex-wrap gap-2">
            {rotationPreview.map((slot) => (
              <div
                key={slot.rotationNumber}
                className={`px-3 py-1.5 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 ${
                  slot.type === 'REST'
                    ? 'bg-amber-50 border-amber-300 text-amber-900'
                    : 'bg-slate-50 border-slate-200 text-slate-800'
                }`}
              >
                {slot.type === 'REST' && <Coffee className="w-3.5 h-3.5 text-amber-700" />}
                <span className="font-mono-tabular font-semibold">R{slot.rotationNumber}:</span>
                <span>{slot.type === 'REST' ? 'Stase Istirahat' : slot.station?.name}</span>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Sinkronisasi Alur: Plotting Penguji + Kelompok + Soal Aktif */}
      <div className="bg-teal-50/60 border border-teal-200 rounded-xl p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="inline-flex items-center gap-1.5 text-xs font-bold text-teal-900">
            <Users className="w-3.5 h-3.5" />
            <span>Sinkronisasi Plotting Penguji, Kelompok &amp; Soal Aktif · {draft.shortName}</span>
          </div>
          <div className="text-xs text-slate-700">
            Jadwal KOC:{' '}
            <strong>
              {isValidIsoDate(activeScheduleDate)
                ? formatIndonesianDate(activeScheduleDate)
                : 'Semua Tanggal'}
            </strong>{' '}
            ·{' '}
            <strong>
              {activeScheduleSession >= 1 && activeScheduleSession <= 10
                ? `Sesi ${activeScheduleSession}`
                : 'Semua Sesi'}
            </strong>{' '}
            · Paket: <strong>{activePackageLabel}</strong>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="text-xs font-semibold text-slate-600" htmlFor="stase-preview-group">
            Sirkuit Kelompok:
          </label>
          <select
            id="stase-preview-group"
            value={selectedPreviewGroup?.id || ''}
            onChange={(e) => setPreviewGroupId(e.target.value)}
            disabled={prodiGroups.length === 0}
            className="min-h-9 px-3 py-1.5 rounded-lg border border-teal-300 bg-white text-xs font-semibold text-slate-800"
          >
            {prodiGroups.length === 0 ? (
              <option value="">Belum ada kelompok peserta</option>
            ) : (
              prodiGroups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name} · {g.daySession}
                  {g.id === activeGroupId ? ' (Aktif)' : ''}
                </option>
              ))
            )}
          </select>
        </div>
      </div>

      {/* Two-Column Station List + Aspect Selector */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
        {/* Left: Station List */}
        <div className="lg:col-span-5 bg-white border border-slate-200 rounded-xl p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="text-base font-bold text-slate-900">
              Daftar Stase Aktif ({draft.stations.length})
            </h3>
            <button
              type="button"
              onClick={handleAddStation}
              className="min-h-10 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Tambah Stase</span>
            </button>
          </div>

          <div className="space-y-2">
            {draft.stations.map((st) => {
              const isSelected = activeStation?.id === st.id;
              const normalizedStAspects = normalizeActiveAspects(st.activeAspects);
              const stDivisor = getEffectiveStationDivisor(normalizedStAspects, draft.divisor);
              const syncCtx = resolveStationSyncContext(st);
              const hasActiveQuestion = Boolean(
                syncCtx.activeQuestion || activeQuestionIds?.[st.id]
              );
              const activeCaseSnippet =
                st.detectedExamTitle ||
                (syncCtx.activeQuestion?.scenario
                  ? syncCtx.activeQuestion.scenario.split('\n')[0].slice(0, 70)
                  : '');
              return (
                <div
                  key={st.id}
                  onClick={() => setSelectedStationId(st.id)}
                  className={`p-3 rounded-xl border cursor-pointer transition-colors flex items-start justify-between gap-3 ${
                    isSelected
                      ? 'border-teal-700 bg-teal-50/70'
                      : 'border-slate-200 bg-white hover:bg-slate-50'
                  }`}
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-1.5 text-xs text-slate-500">
                      <span className="font-mono-tabular font-bold text-slate-700">
                        Stase {st.order}
                      </span>
                      <span aria-hidden="true">·</span>
                      <span className="font-medium text-teal-700">
                        {normalizedStAspects.length} aspek aktif (/{stDivisor})
                      </span>
                      {st.syncedFromQuestionId && !st.manuallyOverridden ? (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-100 text-emerald-900 text-[10px] font-bold">
                          Auto-Sync ({st.syncedQuestionLabel || 'Soal Aktif'})
                        </span>
                      ) : st.manuallyOverridden ? (
                        <span className="px-1.5 py-0.5 rounded bg-amber-100 text-amber-900 text-[10px] font-bold">
                          Override Manual
                        </span>
                      ) : hasActiveQuestion ? (
                        <span className="px-1.5 py-0.5 rounded bg-slate-100 text-slate-700 text-[10px] font-semibold">
                          {syncCtx.activeQuestion?.variantLabel || 'Soal Aktif'}
                        </span>
                      ) : null}
                    </div>
                    <div className="text-sm font-semibold text-slate-900 truncate">
                      {st.name}
                    </div>

                    {/* Plotted Examiner + Group/Schedule + Active Question */}
                    <div className="pt-1 border-t border-slate-100 space-y-0.5 text-[11px]">
                      <div className="flex items-center gap-1.5 text-slate-700 truncate">
                        <UserCheck className="w-3 h-3 text-teal-700 shrink-0" />
                        <span className="font-semibold truncate">
                          {syncCtx.effectiveExaminerLabel || (
                            <span className="text-amber-700 font-medium">
                              Penguji belum di-plotting
                            </span>
                          )}
                        </span>
                        {selectedPreviewGroup && (
                          <span className="text-slate-400 shrink-0">
                            · {selectedPreviewGroup.name} (Sesi{' '}
                            {getItemSessionNumber(selectedPreviewGroup, 1)})
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 text-slate-600 truncate">
                        <BookOpen className="w-3 h-3 text-indigo-600 shrink-0" />
                        {syncCtx.activeQuestion ? (
                          <span className="truncate">
                            <strong className="text-indigo-800">
                              {syncCtx.activeQuestion.variantLabel}
                            </strong>
                            {activeCaseSnippet ? ` — ${activeCaseSnippet}` : ''}
                          </span>
                        ) : (
                          <span className="text-slate-400 italic">
                            Belum ada soal untuk stase ini
                          </span>
                        )}
                      </div>
                    </div>
                  </div>

                  {draft.stations.length > 1 && (
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleRemoveStation(st.id);
                      }}
                      className="p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 shrink-0"
                      title="Hapus stase"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>

        {/* Right: Selected Station Editor */}
        <div className="lg:col-span-7 bg-white border border-slate-200 rounded-xl p-5 space-y-5">
          {activeStation ? (
            <>
              {/* Sync Status Banner */}
              {(activeStation.syncedFromQuestionId || activeQuestionIds?.[activeStation.id]) && (
                <div
                  className={`p-3 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-xs ${
                    activeStation.manuallyOverridden || !activeStation.syncedFromQuestionId
                      ? 'bg-amber-50 border-amber-200 text-amber-900'
                      : 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  }`}
                >
                  <div className="flex items-center gap-2 font-semibold">
                    <Sparkles className="w-4 h-4 shrink-0" />
                    <span>
                      {activeStation.syncedFromQuestionId && !activeStation.manuallyOverridden
                        ? `Tersinkronisasi otomatis dari Soal Aktif Bank Soal (${
                            activeStation.syncedQuestionLabel || 'Paket Aktif'
                          })`
                        : activeStation.manuallyOverridden
                        ? `Penyesuaian Manual (soal aktif: ${
                            activeStation.syncedQuestionLabel || 'Bank Soal'
                          })`
                        : 'Soal aktif tersedia di Bank Soal — siap disinkronkan'}
                    </span>
                  </div>

                  {activeQuestionIds?.[activeStation.id] && (
                    <button
                      type="button"
                      disabled={syncing}
                      onClick={() => handleSyncAllOrOne(activeStation.id)}
                      className="px-2.5 py-1 rounded-md bg-white border border-slate-300 hover:bg-slate-50 text-slate-800 font-semibold inline-flex items-center gap-1 cursor-pointer"
                    >
                      <RefreshCw className={`w-3 h-3 ${syncing ? 'animate-spin' : ''}`} />
                      <span>Sinkronkan dari Soal Aktif</span>
                    </button>
                  )}
                </div>
              )}

              {/* Ringkasan Plotting Penguji & Soal Aktif untuk Stase Terpilih */}
              {(() => {
                const detailSync = resolveStationSyncContext(activeStation);
                return (
                  <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-2.5">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                        <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                          <UserCheck className="w-3.5 h-3.5 text-teal-700" />
                          <span>Dosen Penguji Ter-plotting</span>
                        </div>
                        <div className="text-xs font-bold text-slate-900 mt-1">
                          {detailSync.effectiveExaminerLabel || 'Belum di-plotting pada jadwal ini'}
                        </div>
                        <div className="text-[11px] text-slate-500 mt-0.5">
                          {selectedPreviewGroup
                            ? `${selectedPreviewGroup.name} · ${selectedPreviewGroup.daySession}`
                            : 'Menunggu data kelompok'}
                        </div>
                      </div>

                      <div className="bg-white border border-slate-200 rounded-lg p-2.5">
                        <div className="text-[11px] font-semibold text-slate-500 flex items-center gap-1.5">
                          <BookOpen className="w-3.5 h-3.5 text-indigo-700" />
                          <span>Soal Aktif ({activePackageLabel})</span>
                        </div>
                        <div className="text-xs font-bold text-indigo-900 mt-1">
                          {detailSync.activeQuestion
                            ? `${detailSync.activeQuestion.variantLabel}${
                                activeStation.detectedExamTitle
                                  ? ` · ${activeStation.detectedExamTitle}`
                                  : ''
                              }`
                            : 'Belum ada soal di Bank Soal'}
                        </div>
                        {detailSync.activeQuestion?.activeAspects &&
                          detailSync.activeQuestion.activeAspects.length > 0 && (
                            <div className="text-[11px] text-slate-500 mt-0.5">
                              Aspek di Soal: {detailSync.activeQuestion.activeAspects.join(', ')}
                            </div>
                          )}
                      </div>
                    </div>

                    {detailSync.activeQuestion && (
                      <div className="bg-white border border-slate-200 rounded-lg p-3 space-y-2 text-xs">
                        <div>
                          <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
                            Skenario Klinis Aktif
                          </div>
                          <p className="text-slate-800 mt-0.5 leading-relaxed whitespace-pre-line">
                            {detailSync.activeQuestion.scenario || '-'}
                          </p>
                        </div>
                        {detailSync.activeQuestion.tasks &&
                          detailSync.activeQuestion.tasks.length > 0 && (
                            <div className="pt-1.5 border-t border-slate-100">
                              <div className="text-[11px] font-bold uppercase tracking-wide text-slate-500">
                                Tugas Mahasiswa ({detailSync.activeQuestion.tasks.length})
                              </div>
                              <ol className="list-decimal list-inside text-slate-700 mt-0.5 space-y-0.5">
                                {detailSync.activeQuestion.tasks.map((task, idx) => (
                                  <li key={idx}>{task}</li>
                                ))}
                              </ol>
                            </div>
                          )}
                      </div>
                    )}
                  </div>
                );
              })()}

              <div className="space-y-1.5">
                <label
                  htmlFor="station-name-input"
                  className="block text-sm font-bold text-slate-900"
                >
                  Nama Stase {activeStation.order}
                </label>
                <input
                  id="station-name-input"
                  type="text"
                  value={activeStation.name}
                  onChange={(e) =>
                    updateStation(activeStation.id, (st) => ({
                      ...st,
                      name: e.target.value,
                      manuallyOverridden: st.syncedFromQuestionId ? true : st.manuallyOverridden,
                    }))
                  }
                  className="w-full min-h-11 px-3.5 py-2.5 rounded-xl border border-slate-300 text-sm font-medium focus:outline-none focus:ring-2 focus:ring-teal-600"
                  placeholder="Masukkan nama stase ujian..."
                />
              </div>

              <div className="space-y-3">
                {(() => {
                  const normalizedActive = normalizeActiveAspects(activeStation.activeAspects);
                  const effectiveDivisor = getEffectiveStationDivisor(
                    normalizedActive,
                    draft.divisor
                  );
                  return (
                    <>
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <h4 className="text-sm font-bold text-slate-900">
                            Pilih Aspek Penilaian Aktif
                          </h4>
                          <p className="text-xs text-slate-500">
                            Aspek 6 wajib selalu aktif. Pembagi skor maksimal stase ini otomatis{' '}
                            <span className="font-mono-tabular font-semibold text-slate-700">
                              /{effectiveDivisor}
                            </span>{' '}
                            ({normalizedActive.length} × 3
                            {normalizedActive.length === 4 && draft.divisor === 14
                              ? ' · override /14'
                              : ''}
                            ).
                          </p>
                        </div>
                        <span className="px-2.5 py-1 rounded-md bg-emerald-100 text-emerald-800 text-xs font-mono-tabular font-bold">
                          Terpilih: {normalizedActive.length} Aspek Aktif (/{effectiveDivisor})
                        </span>
                      </div>

                      <div className="grid grid-cols-1 gap-2.5">
                        {ASSESSMENT_ASPECTS.map((aspect) => {
                          const isMandatory = aspect.id === 6;
                          const checked = isMandatory || normalizedActive.includes(aspect.id);
                          return (
                            <button
                              key={aspect.id}
                              type="button"
                              disabled={isMandatory}
                              onClick={() => {
                                if (!isMandatory) toggleAspect(activeStation.id, aspect.id);
                              }}
                              className={`min-h-12 px-4 py-3 rounded-xl border text-left flex items-center justify-between gap-3 transition-colors ${
                                isMandatory
                                  ? 'border-teal-700 bg-teal-50/90 text-teal-950 cursor-default'
                                  : checked
                                  ? 'border-teal-700 bg-teal-50 text-teal-950 cursor-pointer'
                                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer'
                              }`}
                            >
                              <div className="flex items-center gap-3">
                                <span className="font-mono-tabular text-xs font-bold w-6 h-6 rounded-md bg-white border border-slate-300 flex items-center justify-center shrink-0">
                                  {aspect.id}
                                </span>
                                <span className="text-sm font-medium">{aspect.title}</span>
                              </div>
                              {isMandatory ? (
                                <span className="px-2.5 py-1 rounded-md bg-teal-700 text-white text-xs font-bold inline-flex items-center gap-1.5 shrink-0">
                                  <Lock className="w-3.5 h-3.5" />
                                  <span>Wajib / Selalu Aktif</span>
                                </span>
                              ) : (
                                <span
                                  className={`text-xs font-semibold inline-flex items-center gap-1 shrink-0 ${
                                    checked ? 'text-teal-800' : 'text-slate-400'
                                  }`}
                                >
                                  {checked ? (
                                    <>
                                      <Check className="w-4 h-4" />
                                      <span>Aktif</span>
                                    </>
                                  ) : (
                                    <span>Terkunci</span>
                                  )}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </>
                  );
                })()}
              </div>
            </>
          ) : null}
        </div>
      </div>

      {/* Feedback + Save CTA */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 bg-white border border-slate-200 rounded-xl p-4">
        <div className="text-sm">
          {feedback ? (
            <span className={feedback.type === 'ok' ? 'text-emerald-700 font-medium' : 'text-red-700 font-medium'}>
              {feedback.text}
            </span>
          ) : (
            <span className="text-slate-500">
              Perubahan berlaku untuk formulir penguji, slot plotting, dan matriks rekap {draft.shortName}.
            </span>
          )}
        </div>

        <button
          type="button"
          disabled={saving}
          onClick={handleSave}
          className="min-h-11 px-6 py-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
        >
          <Save className="w-4 h-4" />
          <span>{saving ? 'Menyimpan...' : `Simpan Konfigurasi ${draft.shortName}`}</span>
        </button>
      </div>

      <HardDeleteConfirmModal
        open={Boolean(stationToDelete)}
        title="Hapus Konfigurasi Stase Secara Permanen"
        description="Slot stase ini akan dihapus dari pengaturan program studi dan langsung dihapus permanen dari PocketBase."
        itemLabel={
          stationToDelete
            ? `Stase ${stationToDelete.order} — ${stationToDelete.name} (${draft.shortName})`
            : undefined
        }
        busy={deletingStation}
        onCancel={() => !deletingStation && setStationToDelete(null)}
        onConfirm={confirmDeleteStation}
      />
    </div>
  );
};
