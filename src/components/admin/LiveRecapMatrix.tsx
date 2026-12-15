import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Bell,
  Calendar,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Clock,
  Download,
  FileSpreadsheet,
  FileText,
  Layers,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  UserMinus,
  XCircle,
} from 'lucide-react';
import {
  EXAM_SESSION_NUMBERS,
  Group,
  NblMethod,
  ParticipantNotification,
  ProdiConfig,
  ProdiId,
  ScoreRecord,
  Student,
} from '../../types/osce';
import {
  compareGroupsChronologically,
  computeAllStationsNbl,
  computeTotalNbl,
  evaluateStudentGraduation,
  formatIndonesianDate,
  formatMultiExamDatesFilenamePart,
  formatMultiExamDatesLabel,
  formatMultiSessionsFilenamePart,
  formatMultiSessionsLabel,
  formatNblSourceNote,
  getAttendanceShortLabel,
  getItemExamDate,
  getItemSessionNumber,
  getNblMethodLabel,
  getStandardChecklistScore,
  isValidIsoDate,
  matchesMultiExamSchedule,
  normalizeExamDatesList,
  normalizeNblMethod,
  normalizeSessionsList,
  sortGroupsChronologically,
} from '../../utils/osceHelpers';
import { exportRecapPdfByGroup } from '../../utils/exportRecapPdf';
import { exportOsceBackupExcel } from '../../utils/exportBackupExcel';
import {
  clearScoreFeedbackInPocketBase,
  fetchFilteredScoresOnceFromPocketBase,
  hardDeleteScoresInPocketBase,
} from '../../services/pocketbaseSync';
import { ScoreSummaryDashboard } from './ScoreSummaryDashboard';
import { HardDeleteConfirmModal } from './HardDeleteConfirmModal';

interface LiveRecapMatrixProps {
  configs: Record<ProdiId, ProdiConfig>;
  students: Student[];
  groups: Group[];
  scores: ScoreRecord[];
  notifications: ParticipantNotification[];
  prodiId: ProdiId;
  token: string;
  controlledExamDate?: string;
  controlledSession?: number;
  isScheduleControlled?: boolean;
  onRefreshState?: () => Promise<void>;
  onOpenEvaluationReport?: () => void;
}

export const LiveRecapMatrix: React.FC<LiveRecapMatrixProps> = ({
  configs,
  students,
  groups,
  scores,
  notifications,
  prodiId,
  token,
  controlledExamDate,
  controlledSession,
  isScheduleControlled = false,
  onRefreshState,
  onOpenEvaluationReport,
}) => {
  const [selectedExamDates, setSelectedExamDates] = useState<string[]>([]);
  const [customExamDates, setCustomExamDates] = useState<string[]>([]);
  const [customDateInput, setCustomDateInput] = useState('');
  const [selectedSessions, setSelectedSessions] = useState<number[]>([]); // [] = Semua Sesi
  const [hasExplicitlyResetDates, setHasExplicitlyResetDates] = useState(false);
  const [groupId, setGroupId] = useState('ALL');
  const [search, setSearch] = useState('');
  const [downloadingFormat, setDownloadingFormat] = useState<'xlsx' | 'csv' | null>(null);
  const [exportingPdf, setExportingPdf] = useState(false);
  const [loadingRecap, setLoadingRecap] = useState(false);
  const [cloudScoresOverride, setCloudScoresOverride] = useState<ScoreRecord[] | null>(null);
  const [selectedStudentIds, setSelectedStudentIds] = useState<string[]>([]);
  const [deleting, setDeleting] = useState(false);
  const [selectedNblMethod, setSelectedNblMethod] = useState<NblMethod>(() =>
    normalizeNblMethod(configs[prodiId]?.nblMethod)
  );
  const [savingNblMethod, setSavingNblMethod] = useState(false);
  const [actionBanner, setActionBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(
    null
  );
  const [deleteDialog, setDeleteDialog] = useState<{
    kind: 'single-score' | 'student-scores' | 'selected-students' | 'session-scores' | 'feedback';
    title: string;
    description: string;
    itemLabel: string;
    targetScores: ScoreRecord[];
    targetStudents: Student[];
    scopeLabel: string;
    scopeTag?: string;
    requireBackup: boolean;
  } | null>(null);

  const config = configs[prodiId];

  // Collect all distinct recorded exam dates for multi-select checkboxes/chips
  const availableExamDates = useMemo(() => {
    const set = new Set<string>();
    if (isValidIsoDate(config.activeExamDate)) set.add(String(config.activeExamDate).trim());
    if (isValidIsoDate(config.examDate)) set.add(String(config.examDate).trim());
    for (const g of groups) {
      if (g.prodiId !== prodiId) continue;
      const d = getItemExamDate(g, '');
      if (isValidIsoDate(d)) set.add(d);
    }
    for (const s of students) {
      if (s.prodiId !== prodiId) continue;
      const d = getItemExamDate(s, '');
      if (isValidIsoDate(d)) set.add(d);
    }
    for (const sc of scores) {
      if (sc.prodiId !== prodiId) continue;
      if (isValidIsoDate(sc.examDate)) set.add(String(sc.examDate).trim());
    }
    for (const cd of customExamDates) {
      if (isValidIsoDate(cd)) set.add(cd);
    }
    return Array.from(set).sort((a, b) => (a < b ? 1 : -1));
  }, [config.activeExamDate, config.examDate, groups, students, scores, prodiId, customExamDates]);

  // Sessions that have recorded groups/students/scores on selected dates (for highlighting)
  const recordedSessionsOnSelectedDates = useMemo(() => {
    const set = new Set<number>();
    const dateSet = new Set(selectedExamDates);
    if (dateSet.size === 0) return set;
    for (const g of groups) {
      if (g.prodiId !== prodiId) continue;
      const d = getItemExamDate(g, '');
      if (dateSet.has(d)) set.add(getItemSessionNumber(g, 1));
    }
    for (const s of students) {
      if (s.prodiId !== prodiId) continue;
      const d = getItemExamDate(s, '');
      if (dateSet.has(d)) set.add(getItemSessionNumber(s, 1));
    }
    for (const sc of scores) {
      if (sc.prodiId !== prodiId) continue;
      if (isValidIsoDate(sc.examDate) && dateSet.has(String(sc.examDate).trim())) {
        if (typeof sc.sessionNumber === 'number' && sc.sessionNumber >= 1) {
          set.add(sc.sessionNumber);
        }
      }
    }
    return set;
  }, [groups, students, scores, prodiId, selectedExamDates]);

  // Sync default exam date & session when switching prodi or when controlled schedule changes
  useEffect(() => {
    const preferredDate =
      (isValidIsoDate(controlledExamDate) ? String(controlledExamDate).trim() : '') ||
      (isValidIsoDate(config.activeExamDate) ? String(config.activeExamDate).trim() : '') ||
      availableExamDates[0] ||
      '';
    setSelectedExamDates(preferredDate ? [preferredDate] : []);
    setHasExplicitlyResetDates(false);
    setSelectedSessions(
      isScheduleControlled && typeof controlledSession === 'number' && controlledSession > 0
        ? [controlledSession]
        : []
    );
    setGroupId('ALL');
    setCloudScoresOverride(null);
    setSelectedStudentIds([]);
    setDeleteDialog(null);
    setActionBanner(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prodiId, controlledExamDate, controlledSession, isScheduleControlled]);

  // Auto-populate default date if none selected yet (unless user clicked Reset)
  useEffect(() => {
    if (!hasExplicitlyResetDates && selectedExamDates.length === 0 && availableExamDates.length > 0) {
      setSelectedExamDates([availableExamDates[0]]);
    }
  }, [hasExplicitlyResetDates, selectedExamDates.length, availableExamDates]);

  const normalizedSelectedDates = useMemo(
    () => normalizeExamDatesList(selectedExamDates),
    [selectedExamDates]
  );
  const normalizedSelectedSessions = useMemo(
    () => normalizeSessionsList(selectedSessions),
    [selectedSessions]
  );
  const hasSelectedExamDate = normalizedSelectedDates.length > 0;

  const selectedDatesKey = normalizedSelectedDates.join(',');
  const selectedSessionsKey = normalizedSelectedSessions.join(',');

  useEffect(() => {
    setGroupId('ALL');
  }, [selectedDatesKey, selectedSessionsKey]);

  const toggleExamDate = (iso: string) => {
    if (!isValidIsoDate(iso)) return;
    setHasExplicitlyResetDates(false);
    setSelectedExamDates((prev) =>
      prev.includes(iso) ? prev.filter((d) => d !== iso) : normalizeExamDatesList([...prev, iso])
    );
  };

  const handleSelectAllDates = () => {
    setHasExplicitlyResetDates(false);
    setSelectedExamDates(normalizeExamDatesList(availableExamDates));
  };

  const handleResetDates = () => {
    setHasExplicitlyResetDates(true);
    setSelectedExamDates([]);
  };

  const handleAddCustomDate = () => {
    const clean = customDateInput.trim();
    if (!isValidIsoDate(clean)) return;
    setCustomExamDates((prev) => (prev.includes(clean) ? prev : [...prev, clean]));
    setHasExplicitlyResetDates(false);
    setSelectedExamDates((prev) => normalizeExamDatesList([...prev, clean]));
    setCustomDateInput('');
  };

  const toggleSessionNumber = (num: number) => {
    setSelectedSessions((prev) =>
      prev.includes(num) ? prev.filter((s) => s !== num) : normalizeSessionsList([...prev, num])
    );
  };

  const handleSelectAllSessions = () => {
    setSelectedSessions([]);
  };

  const prodiGroups = useMemo(() => {
    if (!hasSelectedExamDate) return [];
    const fallbackDate = isValidIsoDate(config.examDate) ? config.examDate! : '';
    return sortGroupsChronologically(
      groups
        .filter((g) => g.prodiId === prodiId)
        .filter((g) =>
          matchesMultiExamSchedule(g, normalizedSelectedDates, normalizedSelectedSessions)
        ),
      fallbackDate
    );
  }, [
    groups,
    prodiId,
    hasSelectedExamDate,
    normalizedSelectedDates,
    normalizedSelectedSessions,
    config.examDate,
  ]);

  const selectedDatesLabel = useMemo(
    () =>
      hasSelectedExamDate ? formatMultiExamDatesLabel(normalizedSelectedDates, 4) : 'Belum dipilih',
    [hasSelectedExamDate, normalizedSelectedDates]
  );

  const selectedSessionsLabel = useMemo(
    () => formatMultiSessionsLabel(normalizedSelectedSessions),
    [normalizedSelectedSessions]
  );

  const scheduleLabel = useMemo(() => {
    if (!hasSelectedExamDate) return 'Belum Dipilih';
    return `${selectedDatesLabel} · ${selectedSessionsLabel}`;
  }, [hasSelectedExamDate, selectedDatesLabel, selectedSessionsLabel]);

  const groupMap = useMemo(() => {
    const m = new Map<string, Group>();
    for (const g of groups) m.set(g.id, g);
    return m;
  }, [groups]);

  const studentMap = useMemo(() => {
    const m = new Map<string, Student>();
    for (const s of students) m.set(s.id, s);
    return m;
  }, [students]);

  const scheduleStudents = useMemo(() => {
    if (!hasSelectedExamDate) return [];
    return students
      .filter((s) => s.prodiId === prodiId)
      .filter((s) =>
        matchesMultiExamSchedule(s, normalizedSelectedDates, normalizedSelectedSessions)
      );
  }, [students, prodiId, hasSelectedExamDate, normalizedSelectedDates, normalizedSelectedSessions]);

  const filteredStudents = useMemo(() => {
    const q = search.trim().toLowerCase();
    const fallbackDate = isValidIsoDate(config.examDate) ? config.examDate! : '';
    return scheduleStudents
      .filter((s) => (groupId === 'ALL' ? true : s.groupId === groupId))
      .filter((s) =>
        q ? s.nim.toLowerCase().includes(q) || s.name.toLowerCase().includes(q) : true
      )
      .sort((a, b) => {
        const grpA = groupMap.get(a.groupId);
        const grpB = groupMap.get(b.groupId);
        if (grpA && grpB) {
          const gCmp = compareGroupsChronologically(grpA, grpB, fallbackDate);
          if (gCmp !== 0) return gCmp;
        } else if (grpA && !grpB) {
          return -1;
        } else if (!grpA && grpB) {
          return 1;
        }
        return (
          a.orderInGroup - b.orderInGroup || a.nim.localeCompare(b.nim, 'id', { numeric: true })
        );
      });
  }, [scheduleStudents, groupId, search, groupMap, config.examDate]);

  const effectiveScores = useMemo(() => {
    if (!cloudScoresOverride) return scores;
    const byKey = new Map<string, ScoreRecord>();
    for (const sc of scores) {
      byKey.set(`${sc.prodiId}::${sc.studentId}::${sc.stationId}`, sc);
    }
    for (const sc of cloudScoresOverride) {
      const key = `${sc.prodiId}::${sc.studentId}::${sc.stationId}`;
      const existing = byKey.get(key);
      if (
        !existing ||
        (sc.updatedAt && (!existing.updatedAt || sc.updatedAt > existing.updatedAt))
      ) {
        byKey.set(key, sc);
      }
    }
    return Array.from(byKey.values());
  }, [scores, cloudScoresOverride]);

  const scheduleStudentIdSet = useMemo(
    () => new Set(scheduleStudents.map((s) => s.id)),
    [scheduleStudents]
  );

  // Strictly match scores to checked dates & sessions so preview & exports are 100% consistent
  const scheduleFilteredScores = useMemo(() => {
    if (!hasSelectedExamDate) return [];
    const dateSet = new Set(normalizedSelectedDates);
    const sessionSet = new Set(normalizedSelectedSessions);
    return effectiveScores.filter((sc) => {
      if (sc.prodiId !== prodiId) return false;
      const stu = studentMap.get(sc.studentId);
      const grp = groupMap.get(sc.groupId);
      const scDate =
        (isValidIsoDate(sc.examDate) ? String(sc.examDate).trim() : '') ||
        (stu ? getItemExamDate(stu, '') : '') ||
        (grp ? getItemExamDate(grp, '') : '');
      const dateMatch = scDate ? dateSet.has(scDate) : scheduleStudentIdSet.has(sc.studentId);
      if (!dateMatch) return false;
      if (sessionSet.size > 0) {
        const scSession =
          typeof sc.sessionNumber === 'number' && sc.sessionNumber >= 1
            ? sc.sessionNumber
            : stu
              ? getItemSessionNumber(stu, grp ? getItemSessionNumber(grp, 1) : 1)
              : grp
                ? getItemSessionNumber(grp, 1)
                : 1;
        if (!sessionSet.has(scSession)) return false;
      }
      return true;
    });
  }, [
    effectiveScores,
    prodiId,
    hasSelectedExamDate,
    normalizedSelectedDates,
    normalizedSelectedSessions,
    studentMap,
    groupMap,
    scheduleStudentIdSet,
  ]);

  useEffect(() => {
    setSelectedNblMethod(normalizeNblMethod(config.nblMethod));
  }, [prodiId, config.nblMethod]);

  const activeNblMethod = selectedNblMethod;

  const handleSwitchNblMethod = async (nextMethod: NblMethod) => {
    setSelectedNblMethod(nextMethod);
    setSavingNblMethod(true);
    try {
      await fetch(`/api/admin/prodi-config/${prodiId}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          ...config,
          divisor: 12,
          nblMethod: nextMethod,
        }),
      });
    } catch {
      // Keep local recalculated method active even if offline
    } finally {
      setSavingNblMethod(false);
    }
  };

  const stationNblMap = useMemo(
    () => computeAllStationsNbl(config, scheduleFilteredScores, activeNblMethod),
    [config, scheduleFilteredScores, activeNblMethod]
  );

  const totalNbl = useMemo(
    () => computeTotalNbl(config, stationNblMap),
    [config, stationNblMap]
  );

  const recaps = useMemo(() => {
    return filteredStudents.map((s) =>
      evaluateStudentGraduation(
        s,
        groupMap.get(s.groupId)?.name || '-',
        config,
        scheduleFilteredScores,
        stationNblMap
      )
    );
  }, [filteredStudents, groupMap, config, scheduleFilteredScores, stationNblMap]);

  const selectedGroupLabel = useMemo(() => {
    if (groupId !== 'ALL') {
      const g = groupMap.get(groupId);
      return g ? `${g.name} (${g.daySession})` : 'Kelompok Terpilih';
    }
    return `Semua Kelompok · ${scheduleLabel}`;
  }, [groupId, groupMap, scheduleLabel]);

  const summary = useMemo(() => {
    const total = recaps.length;
    const lulus = recaps.filter((r) => r.status === 'LULUS').length;
    const tidakLulus = recaps.filter((r) => r.status === 'TIDAK LULUS').length;
    const tidakHadir = recaps.filter((r) => r.status === 'TIDAK HADIR').length;
    const proses = recaps.filter((r) => r.status === 'PROSES').length;
    return { total, lulus, tidakLulus, tidakHadir, proses };
  }, [recaps]);

  const prodiNotifications = useMemo(
    () =>
      !hasSelectedExamDate
        ? []
        : notifications
            .filter((n) => n.prodiId === prodiId)
            .filter((n) => scheduleStudentIdSet.has(n.studentId))
            .slice(0, 20),
    [notifications, prodiId, hasSelectedExamDate, scheduleStudentIdSet]
  );

  const questionFeedbacks = useMemo(() => {
    const stationMap = new Map(config.stations.map((s) => [s.id, s]));
    return scheduleFilteredScores
      .filter((sc) => sc.prodiId === prodiId && sc.questionFeedback && sc.questionFeedback.trim())
      .filter((sc) => scheduleStudentIdSet.has(sc.studentId))
      .map((sc) => {
        const st = stationMap.get(sc.stationId);
        return {
          id: sc.id,
          stationLabel: st ? `Stase ${st.order}: ${st.name}` : sc.stationId,
          examinerName: sc.examinerName,
          feedback: sc.questionFeedback.trim(),
          updatedAt: sc.updatedAt,
        };
      })
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
      .slice(0, 20);
  }, [scheduleFilteredScores, prodiId, config.stations, scheduleStudentIdSet]);

  const filenamePreview = useMemo(() => {
    const datePart = formatMultiExamDatesFilenamePart(normalizedSelectedDates);
    const prodiPart = prodiId === 'trp' ? 'TRP' : 'Radiologi';
    const sessPart = formatMultiSessionsFilenamePart(normalizedSelectedSessions);
    return `Laporan_Nilai_OSCE_${datePart}_${prodiPart}${sessPart}`;
  }, [normalizedSelectedDates, normalizedSelectedSessions, prodiId]);

  const handleDownloadRecap = async (format: 'xlsx' | 'csv') => {
    if (!hasSelectedExamDate) {
      setActionBanner({
        type: 'err',
        text: 'Centang minimal 1 Tanggal Ujian terlebih dahulu sebelum mengunduh Laporan Nilai Mahasiswa.',
      });
      return;
    }
    setDownloadingFormat(format);
    setActionBanner(null);
    try {
      const params = new URLSearchParams({
        prodiId,
        daySession: 'ALL',
        groupId,
        examDates: normalizedSelectedDates.join(','),
        format,
        nblMethod: activeNblMethod,
      });
      if (normalizedSelectedDates.length === 1) {
        params.set('examDate', normalizedSelectedDates[0]);
      }
      if (normalizedSelectedSessions.length > 0) {
        params.set('sessions', normalizedSelectedSessions.join(','));
        if (normalizedSelectedSessions.length === 1) {
          params.set('session', String(normalizedSelectedSessions[0]));
        }
      }
      const res = await fetch(`/api/admin/export/recap?${params.toString()}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        setActionBanner({
          type: 'err',
          text: `Gagal mengunduh Laporan Nilai Mahasiswa (.${format}).`,
        });
        return;
      }
      const blob = await res.blob();
      const cd = res.headers.get('Content-Disposition') || '';
      const matchedName = cd.match(/filename="?([^";]+)"?/i)?.[1];
      const fallbackName = `${filenamePreview}.${format}`;
      const downloadName = matchedName || fallbackName;
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = downloadName;
      a.click();
      URL.revokeObjectURL(url);
      setActionBanner({
        type: 'ok',
        text: `Berhasil mengunduh ${downloadName} (${selectedDatesLabel} · ${selectedSessionsLabel} · Semua ${config.stations.length} Stase).`,
      });
    } finally {
      setDownloadingFormat(null);
    }
  };

  const handleExportPdf = () => {
    if (!hasSelectedExamDate) {
      setActionBanner({
        type: 'err',
        text: 'Centang minimal 1 Tanggal Ujian terlebih dahulu sebelum mengunduh Laporan Nilai Mahasiswa (PDF).',
      });
      return;
    }
    if (recaps.length === 0) return;
    setExportingPdf(true);
    setActionBanner(null);
    try {
      const fileName = exportRecapPdfByGroup({
        config,
        recaps,
        groups: prodiGroups,
        selectedGroupId: groupId,
        daySessionLabel: scheduleLabel,
        examDateFilter:
          normalizedSelectedDates.length === 1 ? normalizedSelectedDates[0] : undefined,
        examDatesFilter: normalizedSelectedDates,
        sessionFilter:
          normalizedSelectedSessions.length === 1 ? normalizedSelectedSessions[0] : 0,
        sessionsFilter: normalizedSelectedSessions,
        stationNblMap,
        nblMethod: activeNblMethod,
      });
      setActionBanner({
        type: 'ok',
        text: `Berhasil mengunduh ${fileName} (${selectedDatesLabel} · ${selectedSessionsLabel} · Semua ${config.stations.length} Stase).`,
      });
    } finally {
      setExportingPdf(false);
    }
  };

  const handleManualRefreshRecap = async () => {
    setLoadingRecap(true);
    setActionBanner(null);
    try {
      const [cloudRes] = await Promise.all([
        fetchFilteredScoresOnceFromPocketBase({
          prodiId,
          examDate: normalizedSelectedDates.length === 1 ? normalizedSelectedDates[0] : undefined,
          sessionNumber:
            normalizedSelectedSessions.length === 1 ? normalizedSelectedSessions[0] : undefined,
          preferCache: false,
        }),
        onRefreshState ? onRefreshState().catch(() => {}) : Promise.resolve(),
      ]);
      setCloudScoresOverride(cloudRes.scores);
      setActionBanner({
        type: 'ok',
        text: `Rekap nilai berhasil dimuat (${cloudRes.scores.length} rekaman nilai dari PocketBase untuk ${config.shortName}).`,
      });
    } catch {
      setActionBanner({
        type: 'err',
        text: 'Gagal memuat rekap nilai dari PocketBase. Menampilkan data terakhir yang tersimpan.',
      });
    } finally {
      setLoadingRecap(false);
    }
  };

  const filteredStudentIdSet = useMemo(
    () => new Set(filteredStudents.map((s) => s.id)),
    [filteredStudents]
  );

  const visibleScores = useMemo(
    () =>
      scheduleFilteredScores.filter(
        (sc) => sc.prodiId === prodiId && filteredStudentIdSet.has(sc.studentId)
      ),
    [scheduleFilteredScores, prodiId, filteredStudentIdSet]
  );

  const toggleSelectStudent = (studentId: string) => {
    setSelectedStudentIds((prev) =>
      prev.includes(studentId) ? prev.filter((id) => id !== studentId) : [...prev, studentId]
    );
  };

  const toggleSelectAllVisible = () => {
    const visibleIds = filteredStudents.map((s) => s.id);
    const allSelected =
      visibleIds.length > 0 && visibleIds.every((id) => selectedStudentIds.includes(id));
    if (allSelected) {
      setSelectedStudentIds((prev) => prev.filter((id) => !visibleIds.includes(id)));
    } else {
      setSelectedStudentIds((prev) => Array.from(new Set([...prev, ...visibleIds])));
    }
  };

  const handleRequestDeleteSingleScore = (student: Student, stationName: string, sc: ScoreRecord) => {
    setDeleteDialog({
      kind: 'single-score',
      title: 'Hapus Nilai Stase Secara Permanen',
      description:
        'Rekaman nilai stase ini beserta notifikasi terkait akan dihapus permanen dari PocketBase. Anda disarankan mengunduh backup Excel terlebih dahulu.',
      itemLabel: `${student.name} (${student.nim}) — ${stationName} (Skor: ${sc.finalScore})`,
      targetScores: [sc],
      targetStudents: [student],
      scopeLabel: scheduleLabel === 'ALL' ? config.shortName : scheduleLabel,
      scopeTag: `${student.nim}_${stationName.slice(0, 12)}`,
      requireBackup: true,
    });
  };

  const handleRequestDeleteStudentScores = (student: Student) => {
    const stScores = effectiveScores.filter(
      (sc) => sc.prodiId === prodiId && sc.studentId === student.id
    );
    if (stScores.length === 0) return;
    setDeleteDialog({
      kind: 'student-scores',
      title: 'Hapus Seluruh Nilai Mahasiswa Permanen',
      description:
        'Seluruh rekaman nilai stase milik mahasiswa ini akan dihapus permanen dari PocketBase.',
      itemLabel: `${student.name} (NIM: ${student.nim}) — ${stScores.length} Rekaman Nilai`,
      targetScores: stScores,
      targetStudents: [student],
      scopeLabel: scheduleLabel === 'ALL' ? config.shortName : scheduleLabel,
      scopeTag: student.nim,
      requireBackup: true,
    });
  };

  const handleRequestDeleteSelectedStudentsScores = () => {
    const pickedStudents = filteredStudents.filter((s) => selectedStudentIds.includes(s.id));
    const pickedIdSet = new Set(pickedStudents.map((s) => s.id));
    const pickedScores = effectiveScores.filter(
      (sc) => sc.prodiId === prodiId && pickedIdSet.has(sc.studentId)
    );
    if (pickedScores.length === 0) {
      setActionBanner({
        type: 'err',
        text: 'Mahasiswa terpilih belum memiliki rekaman nilai yang tersimpan.',
      });
      return;
    }
    setDeleteDialog({
      kind: 'selected-students',
      title: 'Kosongkan Data Nilai Terpilih',
      description:
        'Seluruh rekaman nilai ujian dari peserta yang dicentang akan dihapus permanen dari PocketBase.',
      itemLabel: `${pickedStudents.length} Peserta Terpilih (${pickedScores.length} Rekaman Nilai)`,
      targetScores: pickedScores,
      targetStudents: pickedStudents,
      scopeLabel: `${config.shortName} · Pilihan KOC`,
      scopeTag: `${pickedStudents.length}Peserta`,
      requireBackup: true,
    });
  };

  const handleRequestDeleteScoresByDateSession = () => {
    if (visibleScores.length === 0) return;
    const scopeText =
      scheduleLabel === 'ALL'
        ? `${config.shortName} · ${selectedGroupLabel}`
        : `${config.shortName} · ${scheduleLabel}`;
    setDeleteDialog({
      kind: 'session-scores',
      title: 'Hapus Rekap Nilai per Tanggal / Sesi',
      description:
        'Seluruh rekaman nilai dan notifikasi pada filter Tanggal, Sesi, dan Kelompok ini akan dibersihkan secara permanen dari PocketBase.',
      itemLabel: `${scopeText} (${visibleScores.length} Rekaman Nilai)`,
      targetScores: visibleScores,
      targetStudents: filteredStudents,
      scopeLabel: scopeText,
      requireBackup: true,
    });
  };

  const handleRequestDeleteFeedback = (scoreId: string, stationLabel: string, examinerName: string) => {
    const sc = effectiveScores.find((item) => item.id === scoreId);
    if (!sc) return;
    const st = students.find((s) => s.id === sc.studentId);
    setDeleteDialog({
      kind: 'feedback',
      title: 'Hapus Umpan Balik Evaluasi Soal',
      description:
        'Catatan umpan balik evaluasi soal dari dosen penguji ini akan dihapus dari PocketBase tanpa menghapus skor ujian peserta.',
      itemLabel: `${stationLabel} · ${examinerName}`,
      targetScores: [sc],
      targetStudents: st ? [st] : [],
      scopeLabel: config.shortName,
      requireBackup: false,
    });
  };

  const handleDownloadModalBackup = (): string => {
    if (!deleteDialog) return '';
    return exportOsceBackupExcel({
      prodiId,
      config,
      students: deleteDialog.targetStudents.length > 0 ? deleteDialog.targetStudents : filteredStudents,
      groups: prodiGroups.length > 0 ? prodiGroups : groups.filter((g) => g.prodiId === prodiId),
      scores: deleteDialog.targetScores,
      examDateLabel: hasSelectedExamDate
        ? formatMultiExamDatesFilenamePart(normalizedSelectedDates)
        : 'ALL',
      sessionLabel:
        normalizedSelectedSessions.length === 1
          ? normalizedSelectedSessions[0]
          : normalizedSelectedSessions.length > 1
            ? normalizedSelectedSessions.map((s) => `S${s}`).join('-')
            : 'ALL',
      scopeTag: deleteDialog.scopeTag,
    });
  };

  const executeConfirmDelete = async ({ backupDownloaded }: { backupDownloaded: boolean }) => {
    if (!deleteDialog) return;
    setDeleting(true);
    setActionBanner(null);
    try {
      if (deleteDialog.kind === 'feedback') {
        const targetScore = deleteDialog.targetScores[0];
        if (targetScore) {
          const res = await fetch(`/api/admin/scores/${targetScore.id}?feedbackOnly=true`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          });
          if (!res.ok) throw new Error('Gagal menghapus evaluasi soal.');
          await clearScoreFeedbackInPocketBase({
            score: targetScore,
            student: students.find((s) => s.id === targetScore.studentId),
            group: groupMap.get(targetScore.groupId),
            prodiConfig: config,
          });
        }
      } else if (deleteDialog.kind === 'single-score') {
        const targetScore = deleteDialog.targetScores[0];
        if (targetScore) {
          const res = await fetch(`/api/admin/scores/${targetScore.id}`, {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          });
          const data = await res.json();
          if (!res.ok) throw new Error(data.error || 'Gagal menghapus nilai.');
          await hardDeleteScoresInPocketBase({
            scores: data.deletedScores?.length ? data.deletedScores : [targetScore],
            notificationIds: data.deletedNotificationIds || [],
            students,
            groups,
            prodiConfig: config,
          });
        }
      } else {
        const scoreIds = deleteDialog.targetScores.map((sc) => sc.id);
        const res = await fetch('/api/admin/scores/bulk-delete', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            prodiId,
            scoreIds,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Gagal menghapus rekaman nilai.');
        await hardDeleteScoresInPocketBase({
          scores: data.deletedScores?.length ? data.deletedScores : deleteDialog.targetScores,
          notificationIds: data.deletedNotificationIds || [],
          students,
          groups,
          prodiConfig: config,
        });
        if (deleteDialog.kind === 'selected-students') {
          setSelectedStudentIds([]);
        }
      }

      const deletedIdSet = new Set(deleteDialog.targetScores.map((sc) => sc.id));
      setCloudScoresOverride((prev) => {
        if (!prev) return prev;
        if (deleteDialog.kind === 'feedback') {
          return prev.map((sc) =>
            deletedIdSet.has(sc.id) ? { ...sc, questionFeedback: '' } : sc
          );
        }
        return prev.filter((sc) => !deletedIdSet.has(sc.id));
      });
      setDeleteDialog(null);
      setActionBanner({
        type: 'ok',
        text: backupDownloaded
          ? 'Backup Excel tersimpan & data sesi berhasil dibersihkan dari PocketBase.'
          : 'Data berhasil dihapus permanen dari PocketBase.',
      });
      if (onRefreshState) {
        await onRefreshState();
      }
    } catch (err) {
      setActionBanner({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menghapus data dari PocketBase.',
      });
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Panel Ekspor Laporan Nilai Mahasiswa */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2 py-0.5 rounded bg-teal-700 text-white text-[10px] font-bold uppercase tracking-wider">
                Menu Laporan 1
              </span>
              <h2 className="text-lg font-bold text-slate-900">Laporan Nilai Mahasiswa</h2>
              <span className="px-2.5 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-xs font-bold text-teal-800">
                {config.name}
              </span>
            </div>
            <p className="text-sm text-slate-500 mt-1">
              Rekapitulasi nilai stase, global rating, Total AM Peserta, dan status kelulusan sesuai{' '}
              <strong className="text-slate-700">tanggal ujian yang dipilih</strong>. Syarat{' '}
              <strong className="text-emerald-700">LULUS</strong>: Total Actual Mark (AM) Peserta ≥{' '}
              <strong className="font-mono-tabular text-amber-800">
                NBL Total ({totalNbl.toFixed(2)})
              </strong>
              .
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={loadingRecap}
              onClick={handleManualRefreshRecap}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 disabled:opacity-40 text-teal-800 text-xs sm:text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${loadingRecap ? 'animate-spin' : ''}`} />
              <span>{loadingRecap ? 'Memuat...' : 'Segarkan Data'}</span>
            </button>
            <button
              type="button"
              disabled={exportingPdf || !hasSelectedExamDate || recaps.length === 0}
              onClick={handleExportPdf}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 disabled:opacity-40 text-rose-800 text-xs sm:text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
              title="Unduh Laporan Nilai Mahasiswa (PDF) khusus tanggal ujian terpilih"
            >
              <FileText className="w-4 h-4" />
              <span>{exportingPdf ? 'Menyiapkan PDF...' : 'Unduh PDF'}</span>
            </button>
            <button
              type="button"
              disabled={downloadingFormat !== null || !hasSelectedExamDate || recaps.length === 0}
              onClick={() => void handleDownloadRecap('xlsx')}
              className="min-h-10 px-3.5 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-40 text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
              title="Unduh Laporan Nilai Mahasiswa (Excel .xlsx) khusus tanggal ujian terpilih"
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>{downloadingFormat === 'xlsx' ? 'Menyiapkan...' : 'Unduh Excel (.xlsx)'}</span>
            </button>
            <button
              type="button"
              disabled={downloadingFormat !== null || !hasSelectedExamDate || recaps.length === 0}
              onClick={() => void handleDownloadRecap('csv')}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 text-slate-800 text-xs sm:text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
              title="Unduh Laporan Nilai Mahasiswa (CSV) khusus tanggal ujian terpilih"
            >
              <Download className="w-4 h-4 text-teal-700" />
              <span>{downloadingFormat === 'csv' ? 'Menyiapkan...' : 'Unduh CSV'}</span>
            </button>
            {selectedStudentIds.length > 0 && (
              <button
                type="button"
                disabled={deleting}
                onClick={handleRequestDeleteSelectedStudentsScores}
                className="min-h-10 px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-40 text-white text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Kosongkan Nilai Terpilih ({selectedStudentIds.length})</span>
              </button>
            )}
            {visibleScores.length > 0 && (
              <button
                type="button"
                disabled={deleting}
                onClick={handleRequestDeleteScoresByDateSession}
                className="min-h-10 px-3.5 py-2 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 disabled:opacity-40 text-rose-700 text-xs font-bold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Hapus Data Tanggal/Sesi ({visibleScores.length})</span>
              </button>
            )}
          </div>
        </div>

        {/* Multi-Select Exam Dates & Multi-Select Sessions Filter Panel */}
        <div
          className={`rounded-xl border p-4 space-y-4 ${
            hasSelectedExamDate
              ? 'bg-teal-50/70 border-teal-200'
              : 'bg-amber-50 border-amber-300'
          }`}
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs sm:text-sm font-bold text-slate-800">
              <Calendar className="w-4 h-4 text-teal-700 shrink-0" />
              <span>Filter Tanggal &amp; Sesi Laporan Nilai (Multi-Select)</span>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-teal-200 text-[11px] font-semibold text-teal-800">
                <Layers className="w-3 h-3" />
                Otomatis Semua Stase Aktif ({config.stations.length} Stase)
              </span>
            </div>
            {hasSelectedExamDate ? (
              <span className="text-xs font-semibold text-teal-900">
                File:{' '}
                <code className="font-mono text-[11px] bg-white px-1.5 py-0.5 rounded border border-teal-200">
                  {filenamePreview}.pdf / .xlsx / .csv
                </code>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-xs font-bold text-amber-800">
                <AlertCircle className="w-3.5 h-3.5" />
                Centang minimal 1 tanggal ujian untuk menampilkan data &amp; mengaktifkan tombol unduh
              </span>
            )}
          </div>

          {/* 1. Multi-Select Tanggal Ujian */}
          <div className="bg-white/90 border border-slate-200 rounded-lg p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-slate-800">
                1. Tanggal Ujian ({normalizedSelectedDates.length} dipilih):{' '}
                <span className="font-semibold text-teal-800">{selectedDatesLabel}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={availableExamDates.length === 0}
                  onClick={handleSelectAllDates}
                  className="px-2.5 py-1 rounded-md text-xs font-semibold bg-teal-50 hover:bg-teal-100 text-teal-800 border border-teal-200 disabled:opacity-40 cursor-pointer"
                >
                  Pilih Semua Tanggal ({availableExamDates.length})
                </button>
                <button
                  type="button"
                  disabled={normalizedSelectedDates.length === 0}
                  onClick={handleResetDates}
                  className="px-2.5 py-1 rounded-md text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 disabled:opacity-40 inline-flex items-center gap-1 cursor-pointer"
                >
                  <RotateCcw className="w-3 h-3" />
                  <span>Reset</span>
                </button>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {availableExamDates.length === 0 ? (
                <span className="text-xs text-slate-500">
                  Belum ada tanggal ujian tercatat. Tambahkan tanggal secara manual di bawah.
                </span>
              ) : (
                availableExamDates.map((iso) => {
                  const checked = normalizedSelectedDates.includes(iso);
                  return (
                    <label
                      key={iso}
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer select-none ${
                        checked
                          ? 'bg-teal-700 text-white border-teal-700 shadow-xs'
                          : 'bg-white text-slate-700 border-slate-300 hover:border-teal-500'
                      }`}
                    >
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleExamDate(iso)}
                        className="sr-only"
                      />
                      <span
                        className={`w-3.5 h-3.5 rounded flex items-center justify-center border ${
                          checked
                            ? 'bg-white text-teal-700 border-white'
                            : 'bg-white border-slate-400'
                        }`}
                      >
                        {checked && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                      </span>
                      <span>{formatIndonesianDate(iso)}</span>
                    </label>
                  );
                })
              )}

              <div className="inline-flex items-center gap-1 ml-auto">
                <input
                  type="date"
                  value={customDateInput}
                  onChange={(e) => setCustomDateInput(e.target.value)}
                  aria-label="Tambah tanggal ujian lain"
                  className="h-8 px-2 rounded-md border border-slate-300 bg-white text-xs font-mono-tabular text-slate-800 focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
                <button
                  type="button"
                  disabled={!isValidIsoDate(customDateInput)}
                  onClick={handleAddCustomDate}
                  className="h-8 px-2.5 rounded-md bg-slate-800 hover:bg-slate-900 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1 cursor-pointer"
                >
                  <Plus className="w-3 h-3" />
                  <span>Tambah</span>
                </button>
              </div>
            </div>
          </div>

          {/* 2. Multi-Select Sesi Ujian */}
          <div className="bg-white/90 border border-slate-200 rounded-lg p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-slate-800">
                2. Sesi Ujian:{' '}
                <span className="font-semibold text-teal-800">{selectedSessionsLabel}</span>
              </div>
              {normalizedSelectedSessions.length > 0 && (
                <button
                  type="button"
                  onClick={handleSelectAllSessions}
                  className="px-2.5 py-1 rounded-md text-xs font-semibold bg-slate-100 hover:bg-slate-200 text-slate-700 border border-slate-300 cursor-pointer"
                >
                  Tampilkan Semua Sesi
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={handleSelectAllSessions}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer ${
                  normalizedSelectedSessions.length === 0
                    ? 'bg-teal-700 text-white border-teal-700 shadow-xs'
                    : 'bg-white text-slate-700 border-slate-300 hover:border-teal-500'
                }`}
              >
                {normalizedSelectedSessions.length === 0 && (
                  <Check className="w-3 h-3 stroke-[3]" />
                )}
                <span>Semua Sesi</span>
              </button>

              {EXAM_SESSION_NUMBERS.map((num) => {
                const checked = normalizedSelectedSessions.includes(num);
                const hasData = recordedSessionsOnSelectedDates.has(num);
                return (
                  <label
                    key={num}
                    className={`inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg text-xs font-semibold border transition-colors cursor-pointer select-none ${
                      checked
                        ? 'bg-teal-700 text-white border-teal-700 shadow-xs'
                        : hasData
                          ? 'bg-teal-50/70 text-teal-900 border-teal-300 hover:border-teal-500'
                          : 'bg-white text-slate-600 border-slate-300 hover:border-teal-500'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleSessionNumber(num)}
                      className="sr-only"
                    />
                    <span
                      className={`w-3.5 h-3.5 rounded flex items-center justify-center border ${
                        checked
                          ? 'bg-white text-teal-700 border-white'
                          : 'bg-white border-slate-400'
                      }`}
                    >
                      {checked && <Check className="w-2.5 h-2.5 stroke-[3]" />}
                    </span>
                    <span>Sesi {num}</span>
                  </label>
                );
              })}
            </div>
          </div>

          {/* 3. Kelompok & Pencarian Peserta (Tanpa Dropdown Stase — Otomatis Semua Stase) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <select
              value={groupId}
              onChange={(e) => setGroupId(e.target.value)}
              className="min-h-10 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm"
            >
              <option value="ALL">Semua Kelompok ({prodiGroups.length})</option>
              {prodiGroups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name} ({g.daySession})
                </option>
              ))}
            </select>

            <div className="relative">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Cari NIM atau nama mahasiswa..."
                className="w-full min-h-10 pl-9 pr-3 py-2 rounded-lg border border-slate-300 bg-white text-sm"
              />
            </div>
          </div>
        </div>

        {actionBanner && (
          <div
            className={`px-4 py-2.5 rounded-xl border text-xs sm:text-sm font-medium flex items-center justify-between gap-2 ${
              actionBanner.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            <span>{actionBanner.text}</span>
            <button
              type="button"
              onClick={() => setActionBanner(null)}
              className="text-xs font-bold opacity-70 hover:opacity-100 cursor-pointer"
            >
              Tutup
            </button>
          </div>
        )}
      </div>

      {/* Pemilih Metode Cut-off Score (NBL) Langsung (Pasca-Ujian) */}
      <div className="bg-white border border-teal-200 rounded-xl p-4 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
          <div className="space-y-0.5">
            <div className="text-xs sm:text-sm font-bold text-slate-900">
              Metode Penentuan Nilai Batas Lulus (Cut-off Score / NBL) — Pasca-Ujian
            </div>
            <div className="text-xs text-slate-600">
              Ganti metode langsung di sini untuk menghitung ulang NBL per Stase, NBL Total, Status
              Kelulusan, dan hasil unduhan PDF/Excel/CSV secara instan.
            </div>
          </div>
          <div className="inline-flex items-center gap-2 px-3 py-1.5 rounded-lg bg-amber-50 border border-amber-300 shrink-0 self-start lg:self-auto">
            <span className="text-[11px] font-semibold text-amber-900">
              NBL Total ({config.stations.length} Stase):
            </span>
            <span className="text-sm font-bold font-mono-tabular text-amber-950">
              {totalNbl.toFixed(2)}
            </span>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-1 bg-slate-100 rounded-lg">
          <button
            type="button"
            disabled={savingNblMethod}
            onClick={() => void handleSwitchNblMethod('borderline_group')}
            className={`px-3 py-2 rounded-md text-left transition-colors cursor-pointer ${
              activeNblMethod === 'borderline_group'
                ? 'bg-white text-slate-900 shadow-sm ring-1 ring-teal-600/40'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <div className="text-xs font-bold">Borderline Group Method</div>
            <div className="text-[11px] text-slate-500">
              Rata-rata nilai checklist (Y) peserta dengan Global Rating = 2 (Borderline)
            </div>
          </button>
          <button
            type="button"
            disabled={savingNblMethod}
            onClick={() => void handleSwitchNblMethod('borderline_regression')}
            className={`px-3 py-2 rounded-md text-left transition-colors cursor-pointer ${
              activeNblMethod === 'borderline_regression'
                ? 'bg-white text-teal-900 shadow-sm ring-1 ring-teal-600/40'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            <div className="text-xs font-bold flex items-center gap-1.5 flex-wrap">
              <span>Borderline Regression Method</span>
              <span className="px-1.5 py-0.2 rounded bg-teal-50 text-teal-700 border border-teal-200 text-[10px] font-bold">
                Standar Nasional OSCE
              </span>
            </div>
            <div className="text-[11px] text-slate-500">
              Regresi linear Y = a + bX pada titik X = 2 (Cut-off = a + 2b)
            </div>
          </button>
        </div>
      </div>

      {/* 4-Column Summary KPI Bar */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-slate-500">Total Peserta</div>
          <div className="text-2xl font-bold font-mono-tabular text-slate-900 mt-1">
            {summary.total}
          </div>
          {summary.tidakHadir > 0 && (
            <div className="text-[11px] font-semibold text-rose-700 mt-0.5">
              Tidak Hadir: {summary.tidakHadir}
            </div>
          )}
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-emerald-700">Lulus (AM ≥ NBL Total)</div>
          <div className="text-2xl font-bold font-mono-tabular text-emerald-700 mt-1">
            {summary.lulus}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-red-700">Tidak Lulus (AM &lt; NBL Total)</div>
          <div className="text-2xl font-bold font-mono-tabular text-red-700 mt-1">
            {summary.tidakLulus}
          </div>
        </div>
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-amber-700">Dalam Proses</div>
          <div className="text-2xl font-bold font-mono-tabular text-amber-700 mt-1">
            {summary.proses}
          </div>
        </div>
      </div>

      {/* Dashboard Ringkasan Nilai (Grafik Distribusi Skor Tervalidasi Per Stase) */}
      <ScoreSummaryDashboard
        config={config}
        scores={scheduleFilteredScores}
        filteredStudents={filteredStudents}
        selectedGroupLabel={selectedGroupLabel}
        stationNblMap={stationNblMap}
        nblMethod={activeNblMethod}
      />

      {/* Info Metode Cut-off Score (NBL) Aktif */}
      <div className="bg-teal-50/70 border border-teal-200 rounded-xl px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
        <div className="text-slate-700">
          <span className="font-bold text-teal-900">Metode Aktif:</span>{' '}
          <span className="font-semibold text-slate-900">
            {getNblMethodLabel(activeNblMethod)}
          </span>
        </div>
        <div className="text-slate-700 font-mono-tabular font-semibold">
          Aturan Akhir: Total AM Peserta ≥ NBL Total ({totalNbl.toFixed(2)}) → LULUS
        </div>
      </div>

      {/* Live Matrix Table */}
      <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
        {recaps.length === 0 ? (
          <div className="py-12 text-center text-sm text-slate-500">
            {hasSelectedExamDate
              ? `Belum ada data peserta untuk filter ${selectedDatesLabel} (${selectedSessionsLabel}).`
              : 'Silakan centang minimal satu Tanggal Ujian di atas untuk menampilkan rekap nilai mahasiswa.'}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm text-left border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-600">
                <tr>
                  <th className="px-2.5 py-3 w-10 text-center">
                    <input
                      type="checkbox"
                      aria-label="Pilih semua mahasiswa"
                      checked={
                        filteredStudents.length > 0 &&
                        filteredStudents.every((s) => selectedStudentIds.includes(s.id))
                      }
                      onChange={toggleSelectAllVisible}
                      className="h-4 w-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500 cursor-pointer"
                    />
                  </th>
                  <th className="px-3 py-3 text-center w-12">No</th>
                  <th className="px-3 py-3">NIM</th>
                  <th className="px-3 py-3 min-w-44">Nama Mahasiswa</th>
                  <th className="px-3 py-3">Kelas</th>
                  <th className="px-3 py-3">Kelompok</th>
                  {config.stations.map((st) => {
                    const nblInfo = stationNblMap[st.id];
                    const cutoff = nblInfo?.cutoffScore ?? config.passingGrade;
                    return (
                      <th
                        key={st.id}
                        className="px-3 py-2.5 text-center min-w-32"
                        title={`${st.name} — ${formatNblSourceNote(nblInfo)}`}
                      >
                        <div className="font-mono-tabular text-slate-800">Stase {st.order}</div>
                        <div className="font-normal text-slate-500 truncate max-w-32 mx-auto">
                          {st.name}
                        </div>
                        <div className="mt-1 inline-block px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-[10px] font-bold font-mono-tabular text-amber-800">
                          NBL: {cutoff.toFixed(2)}
                        </div>
                      </th>
                    );
                  })}
                  <th
                    className="px-3 py-2.5 text-center min-w-36 bg-amber-50/50"
                    title={`Jumlah seluruh nilai AM peserta dibandingkan dengan NBL Total (${totalNbl.toFixed(2)})`}
                  >
                    <div className="text-slate-900 font-bold">Total AM Peserta</div>
                    <div className="mt-1 inline-block px-1.5 py-0.5 rounded bg-amber-100 border border-amber-300 text-[10px] font-bold font-mono-tabular text-amber-950">
                      NBL Total: {totalNbl.toFixed(2)}
                    </div>
                  </th>
                  <th className="px-3 py-3 text-center min-w-28">Total Stase Lulus</th>
                  <th className="px-3 py-3 text-center">Rata-Rata</th>
                  <th className="px-3 py-3 text-center">Rata Global</th>
                  <th className="px-3 py-3 text-center min-w-36">Status Kelulusan</th>
                  <th className="px-2.5 py-3 text-center w-12">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {recaps.map((rec, idx) => {
                  const isRowSelected = selectedStudentIds.includes(rec.student.id);
                  return (
                    <tr
                      key={rec.student.id}
                      className={isRowSelected ? 'bg-rose-50/40' : 'hover:bg-slate-50/80'}
                    >
                      <td className="px-2.5 py-3 text-center">
                        <input
                          type="checkbox"
                          aria-label={`Pilih ${rec.student.name}`}
                          checked={isRowSelected}
                          onChange={() => toggleSelectStudent(rec.student.id)}
                          className="h-4 w-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500 cursor-pointer"
                        />
                      </td>
                      <td className="px-3 py-3 text-center font-mono-tabular text-slate-500">
                        {idx + 1}
                      </td>
                      <td className="px-3 py-3 font-mono-tabular font-semibold text-slate-700">
                        {rec.student.nim}
                      </td>
                      <td className="px-3 py-3 font-medium text-slate-900">{rec.student.name}</td>
                      <td className="px-3 py-3 text-xs font-medium text-teal-800 whitespace-nowrap">
                        {rec.student.kelas || '-'}
                      </td>
                      <td className="px-3 py-3 text-slate-600 whitespace-nowrap">
                        {rec.groupName}
                      </td>
                      {config.stations.map((st) => {
                        const sc = rec.stationScores[st.id];
                        if (!sc) {
                          return (
                            <td
                              key={st.id}
                              className="px-3 py-3 text-center font-mono-tabular text-slate-300"
                            >
                              -
                            </td>
                          );
                        }
                        const scoreValue =
                          rec.stationScoreValues?.[st.id] ?? getStandardChecklistScore(sc, st);
                        const cutoff = stationNblMap[st.id]?.cutoffScore ?? config.passingGrade;
                        const passedByNbl =
                          rec.stationPassedMap?.[st.id] ?? scoreValue >= cutoff;
                        return (
                          <td
                            key={st.id}
                            className="px-3 py-3 text-center font-mono-tabular group relative"
                            title={`Nilai: ${scoreValue.toFixed(2)} | NBL Stase ${st.order}: ${cutoff.toFixed(2)} (${passedByNbl ? 'Lulus' : 'Tidak Lulus'})`}
                          >
                            <div className="inline-flex items-center justify-center gap-1">
                              <span
                                className={`font-semibold ${
                                  passedByNbl ? 'text-emerald-700' : 'text-red-700'
                                }`}
                              >
                                {scoreValue.toFixed(2)}
                              </span>
                              <button
                                type="button"
                                disabled={deleting}
                                onClick={() =>
                                  handleRequestDeleteSingleScore(
                                    rec.student,
                                    `Stase ${st.order} (${st.name})`,
                                    sc
                                  )
                                }
                                title={`Hapus nilai Stase ${st.order} milik ${rec.student.name}`}
                                className="opacity-40 group-hover:opacity-100 p-0.5 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 transition-opacity cursor-pointer"
                              >
                                <Trash2 className="w-3 h-3" />
                              </button>
                            </div>
                            <div
                              className={`text-[10px] font-bold ${
                                passedByNbl ? 'text-emerald-700' : 'text-red-600'
                              }`}
                            >
                              {passedByNbl ? 'Lulus' : 'Tidak Lulus'}
                            </div>
                            {sc.globalRating && (
                              <div className="text-[11px] font-semibold text-slate-500">
                                {sc.globalRating} ({sc.globalScore})
                              </div>
                            )}
                          </td>
                        );
                      })}
                      <td
                        className={`px-3 py-3 text-center font-mono-tabular font-bold whitespace-nowrap bg-amber-50/30 ${
                          rec.validatedCount === rec.totalActiveStations &&
                          rec.totalActiveStations > 0
                            ? rec.totalActualMark >= rec.totalNbl
                              ? 'text-emerald-700'
                              : 'text-red-700'
                            : 'text-slate-700'
                        }`}
                        title={`Total AM Peserta: ${rec.totalActualMark.toFixed(2)} vs NBL Total: ${rec.totalNbl.toFixed(2)}`}
                      >
                        {rec.validatedCount > 0 ? rec.totalActualMark.toFixed(2) : '-'}
                      </td>
                      <td className="px-3 py-3 text-center font-mono-tabular font-semibold text-slate-800 whitespace-nowrap">
                        {rec.passedStationsCount} / {rec.totalActiveStations} Stase
                      </td>
                      <td className="px-3 py-3 text-center font-mono-tabular font-bold text-slate-900">
                        {rec.validatedCount > 0 ? rec.averageScore : '-'}
                      </td>
                      <td className="px-3 py-3 text-center font-mono-tabular font-semibold text-teal-800">
                        {rec.averageGlobalScore !== null ? rec.averageGlobalScore : '-'}
                      </td>
                      <td className="px-3 py-3 text-center">
                        <span
                          className={`inline-flex items-center gap-1.5 text-xs font-bold ${
                            rec.status === 'LULUS'
                              ? 'text-emerald-700'
                              : rec.status === 'TIDAK LULUS'
                              ? 'text-red-700'
                              : rec.status === 'TIDAK HADIR'
                              ? 'text-rose-700'
                              : 'text-amber-700'
                          }`}
                          title={
                            rec.status === 'TIDAK HADIR'
                              ? `${rec.student.attendanceStatus || 'Tidak Hadir'}${
                                  rec.student.attendanceNote ? ` — ${rec.student.attendanceNote}` : ''
                                }`
                              : `Total AM: ${rec.totalActualMark.toFixed(2)} | NBL Total: ${rec.totalNbl.toFixed(2)}`
                          }
                        >
                          {rec.status === 'LULUS' && <CheckCircle2 className="w-4 h-4" />}
                          {rec.status === 'TIDAK LULUS' && <XCircle className="w-4 h-4" />}
                          {rec.status === 'TIDAK HADIR' && <UserMinus className="w-4 h-4" />}
                          {rec.status === 'PROSES' && <Clock className="w-4 h-4" />}
                          <span>{rec.status}</span>
                        </span>
                        {rec.status === 'TIDAK HADIR' && (
                          <div className="text-[10px] text-rose-700 mt-0.5">
                            {getAttendanceShortLabel(rec.student.attendanceStatus)}
                          </div>
                        )}
                      </td>
                      <td className="px-2.5 py-3 text-center">
                        {rec.validatedCount > 0 ? (
                          <button
                            type="button"
                            disabled={deleting}
                            onClick={() => handleRequestDeleteStudentScores(rec.student)}
                            title={`Hapus semua nilai ${rec.student.name} dari PocketBase`}
                            className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        ) : (
                          <span className="text-xs text-slate-300">-</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
              <tfoot className="bg-amber-50/80 border-t-2 border-amber-200 text-xs font-bold text-amber-950">
                <tr>
                  <td colSpan={6} className="px-3 py-2.5 text-right">
                    Ringkasan Cut-off Score (NBL per Stase &amp; NBL Total):
                  </td>
                  {config.stations.map((st) => {
                    const cutoff = stationNblMap[st.id]?.cutoffScore ?? config.passingGrade;
                    return (
                      <td
                        key={st.id}
                        className="px-3 py-2.5 text-center font-mono-tabular text-amber-900"
                      >
                        {cutoff.toFixed(2)}
                      </td>
                    );
                  })}
                  <td className="px-3 py-2.5 text-center font-mono-tabular text-amber-950 bg-amber-100/80">
                    {totalNbl.toFixed(2)}
                  </td>
                  <td colSpan={5} className="px-3 py-2.5 text-left text-[11px] font-semibold text-amber-900">
                    LULUS jika Total AM Peserta ≥ {totalNbl.toFixed(2)}
                  </td>
                </tr>
              </tfoot>
            </table>
          </div>
        )}
      </div>

      {/* Live Participant Notification Dispatch Log */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-3">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Bell className="w-4 h-4 text-teal-700" />
            <h3 className="text-base font-bold text-slate-900">
              Log Notifikasi Otomatis Peserta ({prodiNotifications.length})
            </h3>
          </div>
          <span className="text-xs text-slate-500">
            Dikirim otomatis saat penguji memvalidasi nilai
          </span>
        </div>

        {prodiNotifications.length === 0 ? (
          <p className="text-sm text-slate-500">
            Belum ada notifikasi validasi yang terkirim untuk {config.name}.
          </p>
        ) : (
          <div className="divide-y divide-slate-100 border border-slate-200 rounded-xl overflow-hidden max-h-72 overflow-y-auto">
            {prodiNotifications.map((n) => (
              <div key={n.id} className="px-4 py-3 flex items-start justify-between gap-4 text-sm">
                <div className="space-y-0.5">
                  <div className="font-semibold text-slate-900">
                    {n.studentName} ({n.nim}) · {n.stationName}
                  </div>
                  <div className="text-xs text-slate-600">{n.message}</div>
                </div>
                <span className="text-xs font-mono-tabular text-slate-400 whitespace-nowrap">
                  {new Date(n.createdAt).toLocaleTimeString('id-ID', {
                    hour: '2-digit',
                    minute: '2-digit',
                    second: '2-digit',
                  })}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
      {/* Dedicated Separation Callout to Question Evaluation Report Menu */}
      {onOpenEvaluationReport && (
        <div className="bg-amber-50/70 border border-amber-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <ClipboardCheck className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <div className="text-sm font-bold text-slate-900">
                Ingin Mengunduh Laporan Hasil Evaluasi Soal?
              </div>
              <p className="text-xs text-slate-600">
                Laporan Hasil Evaluasi Soal (khusus soal yang diujikan pada tanggal terpilih, lengkap
                dengan statistik kelulusan &amp; seluruh catatan/saran dosen penguji) tersedia pada
                menu terpisah.
                {questionFeedbacks.length > 0
                  ? ` Terdeteksi ${questionFeedbacks.length} catatan penguji pada periode ini.`
                  : ''}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenEvaluationReport}
            className="min-h-10 px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <span>Buka Laporan Evaluasi Soal</span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      )}

      <HardDeleteConfirmModal
        open={Boolean(deleteDialog)}
        title={deleteDialog?.title || 'Hapus Data Nilai Permanen'}
        description={deleteDialog?.description || ''}
        itemLabel={deleteDialog?.itemLabel}
        requireBackup={Boolean(deleteDialog?.requireBackup)}
        summary={
          deleteDialog
            ? {
                scopeLabel: deleteDialog.scopeLabel,
                studentsCount:
                  deleteDialog.kind === 'feedback'
                    ? undefined
                    : deleteDialog.targetStudents.length,
                scoresCount:
                  deleteDialog.kind === 'feedback'
                    ? undefined
                    : deleteDialog.targetScores.length,
                feedbackCount: deleteDialog.kind === 'feedback' ? 1 : undefined,
              }
            : undefined
        }
        onDownloadBackup={handleDownloadModalBackup}
        busy={deleting}
        onCancel={() => !deleting && setDeleteDialog(null)}
        onConfirm={executeConfirmDelete}
      />
    </div>
  );
};
