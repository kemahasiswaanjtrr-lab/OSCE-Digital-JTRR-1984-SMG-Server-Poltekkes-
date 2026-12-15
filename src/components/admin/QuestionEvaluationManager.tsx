import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  BarChart3,
  BookOpen,
  Calendar,
  Check,
  CheckCircle2,
  ClipboardCheck,
  Download,
  FileSpreadsheet,
  FileText,
  Layers,
  MessageSquare,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Trash2,
  UserCheck,
} from 'lucide-react';
import {
  EXAM_SESSION_NUMBERS,
  ExaminerPlottingSchedule,
  ExaminerPublic,
  Group,
  NblMethod,
  PlottingAssignment,
  ProdiConfig,
  ProdiId,
  QuestionEvaluationNote,
  QuestionItem,
  ScoreRecord,
  Student,
} from '../../types/osce';
import {
  computeAllStationsNbl,
  computeTotalNbl,
  extractExamTitleFromQuestion,
  formatIndonesianDate,
  formatMultiExamDatesFilenamePart,
  formatMultiExamDatesLabel,
  formatMultiSessionsFilenamePart,
  formatMultiSessionsLabel,
  formatNblSourceNote,
  getItemExamDate,
  getItemSessionNumber,
  getNblMethodShortLabel,
  getStandardChecklistScore,
  isValidIsoDate,
  normalizeExamDatesList,
  normalizeNblMethod,
  normalizeSessionsList,
  resolveActiveQuestionForStation,
} from '../../utils/osceHelpers';
import {
  exportQuestionEvaluationCsv,
  exportQuestionEvaluationExcel,
  formatDifficultyLabel,
  QuestionDifficultyCategory,
  QuestionEvaluationRow,
  QuestionFeedbackEntry,
} from '../../utils/exportQuestionEvaluationExcel';
import { exportQuestionEvaluationPdf } from '../../utils/exportQuestionEvaluationPdf';
import {
  clearScoreFeedbackInPocketBase,
  deleteQuestionEvaluationFromPocketBase,
  fetchFilteredScoresOnceFromPocketBase,
  fetchQuestionEvaluationsFromPocketBase,
} from '../../services/pocketbaseSync';

interface QuestionEvaluationManagerProps {
  configs: Record<ProdiId, ProdiConfig>;
  prodiId: ProdiId;
  questionBank: QuestionItem[];
  activeQuestionIds: Record<ProdiId, Record<string, string>>;
  scores: ScoreRecord[];
  students: Student[];
  groups: Group[];
  examiners?: ExaminerPublic[];
  plotting?: PlottingAssignment[];
  examinerSchedules?: ExaminerPlottingSchedule[];
  questionEvaluations?: QuestionEvaluationNote[];
  token: string;
  onRefreshState?: () => Promise<void>;
  onOpenScoreReport?: () => void;
}

function classifyDifficulty(avg: number | null): QuestionDifficultyCategory {
  if (avg === null) return 'BELUM_ADA_NILAI';
  if (avg >= 80) return 'MUDAH';
  if (avg >= 65) return 'SEDANG';
  return 'SUKAR';
}

function scheduleKeyMatchesMultiDateSession(
  key: string,
  targetDates: Set<string>,
  targetSessions: Set<number>
): { matched: boolean; date: string; session?: number } {
  const clean = String(key || '').trim();
  if (!clean || targetDates.size === 0) return { matched: false, date: '' };
  const dateMatch = clean.match(/^(\d{4}-\d{2}-\d{2})/);
  if (!dateMatch || !targetDates.has(dateMatch[1])) return { matched: false, date: '' };
  const sessMatch = clean.match(/S(\d+)$/i);
  const sessNum = sessMatch ? Number(sessMatch[1]) : undefined;
  if (targetSessions.size > 0 && sessNum !== undefined && !targetSessions.has(sessNum)) {
    return { matched: false, date: dateMatch[1], session: sessNum };
  }
  return { matched: true, date: dateMatch[1], session: sessNum };
}

function extractDateFromScheduleKey(key: string): string {
  const m = String(key || '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
  return m && isValidIsoDate(m[1]) ? m[1] : '';
}

function extractSessionFromScheduleKey(key: string): number | null {
  const m = String(key || '').trim().match(/S(\d+)$/i);
  const n = m ? Number(m[1]) : NaN;
  return Number.isFinite(n) && n >= 1 && n <= 10 ? n : null;
}

export const QuestionEvaluationManager: React.FC<QuestionEvaluationManagerProps> = ({
  configs,
  prodiId,
  questionBank,
  activeQuestionIds,
  scores,
  students,
  groups,
  examiners = [],
  plotting = [],
  examinerSchedules = [],
  questionEvaluations = [],
  token,
  onRefreshState,
  onOpenScoreReport,
}) => {
  const config = configs[prodiId];

  const [selectedExamDates, setSelectedExamDates] = useState<string[]>([]);
  const [customExamDates, setCustomExamDates] = useState<string[]>([]);
  const [customDateInput, setCustomDateInput] = useState<string>('');
  const [selectedSessions, setSelectedSessions] = useState<number[]>([]); // [] = Semua Sesi
  const [hasExplicitlyResetDates, setHasExplicitlyResetDates] = useState<boolean>(false);
  const [search, setSearch] = useState<string>('');
  const [loadingCloud, setLoadingCloud] = useState<boolean>(false);
  const [cloudScoresOverride, setCloudScoresOverride] = useState<ScoreRecord[] | null>(null);
  const [cloudEvalsOverride, setCloudEvalsOverride] = useState<QuestionEvaluationNote[] | null>(
    null
  );
  const [actionMsg, setActionMsg] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [deletingFeedbackId, setDeletingFeedbackId] = useState<string | null>(null);
  const [selectedNblMethod, setSelectedNblMethod] = useState<NblMethod>(() =>
    normalizeNblMethod(configs[prodiId]?.nblMethod)
  );
  const [savingNblMethod, setSavingNblMethod] = useState<boolean>(false);

  // Maps for lookups
  const studentMap = useMemo(() => new Map(students.map((s) => [s.id, s])), [students]);
  const groupMap = useMemo(() => new Map(groups.map((g) => [g.id, g])), [groups]);
  const examinerMap = useMemo(() => new Map(examiners.map((e) => [e.id, e])), [examiners]);

  // Merge server scores + on-demand PocketBase scores
  const effectiveScores = useMemo(() => {
    const map = new Map<string, ScoreRecord>();
    for (const sc of scores) {
      if (sc.prodiId !== prodiId) continue;
      map.set(`${sc.prodiId}::${sc.studentId}::${sc.stationId}`, sc);
    }
    if (cloudScoresOverride) {
      for (const sc of cloudScoresOverride) {
        if (sc.prodiId !== prodiId) continue;
        const key = `${sc.prodiId}::${sc.studentId}::${sc.stationId}`;
        const prev = map.get(key);
        if (!prev || (sc.updatedAt && (!prev.updatedAt || sc.updatedAt > prev.updatedAt))) {
          map.set(key, sc);
        }
      }
    }
    return Array.from(map.values());
  }, [scores, cloudScoresOverride, prodiId]);

  // Merge server questionEvaluations + on-demand PocketBase questionEvaluations
  const effectiveQuestionEvals = useMemo(() => {
    const map = new Map<string, QuestionEvaluationNote>();
    for (const qe of questionEvaluations) {
      if (qe.prodiId !== prodiId) continue;
      if (!qe.feedback?.trim()) continue;
      map.set(qe.id, qe);
    }
    if (cloudEvalsOverride) {
      for (const qe of cloudEvalsOverride) {
        if (qe.prodiId !== prodiId) continue;
        if (!qe.feedback?.trim()) continue;
        const prev = map.get(qe.id);
        if (!prev || (qe.updatedAt && (!prev.updatedAt || qe.updatedAt > prev.updatedAt))) {
          map.set(qe.id, qe);
        }
      }
    }
    return Array.from(map.values());
  }, [questionEvaluations, cloudEvalsOverride, prodiId]);

  // Available exam dates for this Prodi across scores, evaluations, groups, schedules, config
  const availableExamDates = useMemo(() => {
    const set = new Set<string>();
    if (isValidIsoDate(config.activeExamDate)) set.add(String(config.activeExamDate).trim());
    if (isValidIsoDate(config.examDate)) set.add(String(config.examDate).trim());
    for (const g of groups) {
      if (g.prodiId !== prodiId) continue;
      const d = getItemExamDate(g, '');
      if (isValidIsoDate(d)) set.add(d);
    }
    for (const sc of effectiveScores) {
      const stu = studentMap.get(sc.studentId);
      const grp = groupMap.get(sc.groupId);
      const d =
        (isValidIsoDate(sc.examDate) ? String(sc.examDate).trim() : '') ||
        (stu ? getItemExamDate(stu, '') : '') ||
        (grp ? getItemExamDate(grp, '') : '');
      if (isValidIsoDate(d)) set.add(d);
    }
    for (const qe of effectiveQuestionEvals) {
      if (isValidIsoDate(qe.examDate)) set.add(String(qe.examDate).trim());
    }
    for (const es of examinerSchedules) {
      if (es.prodiId !== prodiId) continue;
      for (const k of es.scheduleKeys || []) {
        const d = extractDateFromScheduleKey(k);
        if (d) set.add(d);
      }
    }
    for (const cd of customExamDates) {
      if (isValidIsoDate(cd)) set.add(cd);
    }
    return Array.from(set).sort((a, b) => (a < b ? 1 : -1));
  }, [
    config.activeExamDate,
    config.examDate,
    groups,
    effectiveScores,
    effectiveQuestionEvals,
    examinerSchedules,
    prodiId,
    studentMap,
    groupMap,
    customExamDates,
  ]);

  // Reset & pick default date when switching prodi
  useEffect(() => {
    const defaultDate =
      (isValidIsoDate(config.activeExamDate) ? String(config.activeExamDate).trim() : '') ||
      availableExamDates[0] ||
      '';
    setSelectedExamDates(defaultDate ? [defaultDate] : []);
    setHasExplicitlyResetDates(false);
    setSelectedSessions([]);
    setSearch('');
    setCloudScoresOverride(null);
    setCloudEvalsOverride(null);
    setActionMsg(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [prodiId]);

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

  const selectedDatesLabel = useMemo(
    () =>
      hasSelectedExamDate ? formatMultiExamDatesLabel(normalizedSelectedDates, 4) : 'Belum dipilih',
    [hasSelectedExamDate, normalizedSelectedDates]
  );

  const selectedSessionsLabel = useMemo(
    () => formatMultiSessionsLabel(normalizedSelectedSessions),
    [normalizedSelectedSessions]
  );

  const filenamePreview = useMemo(() => {
    const datePart = formatMultiExamDatesFilenamePart(normalizedSelectedDates);
    const prodiPart = prodiId === 'trp' ? 'TRP' : 'Radiologi';
    const sessPart = formatMultiSessionsFilenamePart(normalizedSelectedSessions);
    return `Laporan_Evaluasi_Soal_OSCE_${datePart}_${prodiPart}${sessPart}`;
  }, [normalizedSelectedDates, normalizedSelectedSessions, prodiId]);

  // Sessions recorded on selected dates (for visual highlighting)
  const recordedSessionsOnSelectedDates = useMemo(() => {
    const set = new Set<number>();
    const dateSet = new Set(normalizedSelectedDates);
    if (dateSet.size === 0) return set;
    for (const g of groups) {
      if (g.prodiId !== prodiId) continue;
      if (dateSet.has(getItemExamDate(g, ''))) set.add(getItemSessionNumber(g, 1));
    }
    for (const sc of effectiveScores) {
      const stu = studentMap.get(sc.studentId);
      const grp = groupMap.get(sc.groupId);
      const d =
        (isValidIsoDate(sc.examDate) ? String(sc.examDate).trim() : '') ||
        (stu ? getItemExamDate(stu, '') : '') ||
        (grp ? getItemExamDate(grp, '') : '');
      if (dateSet.has(d)) {
        const s =
          sc.sessionNumber ??
          (stu
            ? getItemSessionNumber(stu, grp ? getItemSessionNumber(grp, 1) : 1)
            : grp
              ? getItemSessionNumber(grp, 1)
              : 1);
        set.add(s);
      }
    }
    for (const qe of effectiveQuestionEvals) {
      if (dateSet.has(qe.examDate)) set.add(qe.sessionNumber || 1);
    }
    for (const es of examinerSchedules) {
      if (es.prodiId !== prodiId) continue;
      for (const k of es.scheduleKeys || []) {
        const d = extractDateFromScheduleKey(k);
        const s = extractSessionFromScheduleKey(k);
        if (d && dateSet.has(d) && s) set.add(s);
      }
    }
    return set;
  }, [
    normalizedSelectedDates,
    groups,
    prodiId,
    effectiveScores,
    effectiveQuestionEvals,
    examinerSchedules,
    studentMap,
    groupMap,
  ]);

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

  const prodiQuestions = useMemo(
    () => questionBank.filter((q) => q.prodiId === prodiId),
    [questionBank, prodiId]
  );

  // Build evaluation rows ONLY for questions actually used/tested on selected dates & sessions (ALL active stations)
  const evaluationRows = useMemo<QuestionEvaluationRow[]>(() => {
    if (!hasSelectedExamDate) return [];

    const selectedDateSet = new Set(normalizedSelectedDates);
    const selectedSessionSet = new Set(normalizedSelectedSessions);
    const activeMap = activeQuestionIds[prodiId] || {};
    const stationMap = new Map(config.stations.map((st) => [st.id, st]));
    const questionById = new Map(prodiQuestions.map((q) => [q.id, q]));

    // Helper: resolve fallback active question for a station
    const getStationActiveQuestion = (stationId: string): QuestionItem | null => {
      const station = stationMap.get(stationId);
      if (!station) return null;
      return (
        resolveActiveQuestionForStation({
          prodiId,
          station,
          questionBank: prodiQuestions,
          activeQuestionIds: activeMap,
          activePackage: config.activeQuestionPackage,
        }) ||
        (station.syncedFromQuestionId ? questionById.get(station.syncedFromQuestionId) || null : null) ||
        prodiQuestions.find((q) => q.stationId === station.id) ||
        null
      );
    };

    // Groups scheduled on selected dates & sessions
    const groupsOnScope = groups.filter((g) => {
      if (g.prodiId !== prodiId) return false;
      const gDate = getItemExamDate(g, '');
      if (!selectedDateSet.has(gDate)) return false;
      if (selectedSessionSet.size > 0 && !selectedSessionSet.has(getItemSessionNumber(g, 1))) {
        return false;
      }
      return true;
    });
    const groupOnScopeIdSet = new Set(groupsOnScope.map((g) => g.id));

    // Plotted examiners & dates per station on selected dates & sessions
    const plottedExaminersByStation = new Map<string, Set<string>>();
    const activePlottedStationDates = new Map<string, Set<string>>();
    const activePlottedStationSessions = new Map<string, Set<number>>();

    const addStationPlotted = (stId: string, date?: string, session?: number) => {
      if (!activePlottedStationDates.has(stId)) {
        activePlottedStationDates.set(stId, new Set<string>());
      }
      if (date && isValidIsoDate(date)) {
        activePlottedStationDates.get(stId)!.add(date);
      }
      if (!activePlottedStationSessions.has(stId)) {
        activePlottedStationSessions.set(stId, new Set<number>());
      }
      if (typeof session === 'number' && session >= 1 && session <= 10) {
        activePlottedStationSessions.get(stId)!.add(session);
      }
    };

    const addStationExaminer = (stId: string, name: string) => {
      const clean = String(name || '').trim();
      if (!clean) return;
      if (!plottedExaminersByStation.has(stId)) {
        plottedExaminersByStation.set(stId, new Set<string>());
      }
      plottedExaminersByStation.get(stId)!.add(clean);
    };

    for (const p of plotting) {
      if (p.prodiId !== prodiId) continue;
      if (!groupOnScopeIdSet.has(p.groupId)) continue;
      const grp = groupMap.get(p.groupId);
      addStationPlotted(
        p.stationId,
        grp ? getItemExamDate(grp, '') : undefined,
        grp ? getItemSessionNumber(grp, 1) : undefined
      );
      const ex = examinerMap.get(p.examinerId);
      if (ex?.name) addStationExaminer(p.stationId, ex.name);
    }

    for (const es of examinerSchedules) {
      if (es.prodiId !== prodiId) continue;
      let anyMatch = false;
      for (const k of es.scheduleKeys || []) {
        const res = scheduleKeyMatchesMultiDateSession(k, selectedDateSet, selectedSessionSet);
        if (res.matched) {
          anyMatch = true;
          addStationPlotted(es.stationId, res.date, res.session);
        }
      }
      if (anyMatch && es.examinerName) {
        addStationExaminer(es.stationId, es.examinerName);
      }
    }

    // If groups are scheduled on these dates/sessions, all stations with an active question are considered scheduled
    if (groupsOnScope.length > 0) {
      for (const st of config.stations) {
        if (st.liveExaminerName?.trim()) {
          addStationExaminer(st.id, st.liveExaminerName);
        }
        const activeQ = getStationActiveQuestion(st.id);
        if (activeQ) {
          for (const g of groupsOnScope) {
            addStationPlotted(st.id, getItemExamDate(g, ''), getItemSessionNumber(g, 1));
          }
        }
      }
    }

    interface Bucket {
      questionId: string;
      stationId: string;
      stationOrder: number;
      stationName: string;
      questionCode: string;
      variantLabel: string;
      examTitle: string;
      isActiveInStation: boolean;
      scores: ScoreRecord[];
      feedbackMap: Map<string, QuestionFeedbackEntry>;
      examinerNames: Set<string>;
      examDates: Set<string>;
      sessions: Set<number>;
      reasons: Set<string>;
    }

    const buckets = new Map<string, Bucket>();

    const ensureBucket = (params: {
      question?: QuestionItem | null;
      questionIdFallback?: string;
      stationId: string;
      stationOrder?: number;
      stationName?: string;
      questionCodeFallback?: string;
      questionTitleFallback?: string;
    }): Bucket => {
      const st = stationMap.get(params.stationId);
      const q =
        params.question ||
        (params.questionIdFallback ? questionById.get(params.questionIdFallback) : undefined);
      const bucketKey = q?.id || params.questionIdFallback || `station::${params.stationId}`;
      const existing = buckets.get(bucketKey);
      if (existing) return existing;

      const stationOrder = q?.stationOrder ?? st?.order ?? params.stationOrder ?? 1;
      const stationName = st?.name || params.stationName || `Stase ${stationOrder}`;
      const variantLabel =
        q?.variantLabel ||
        params.questionCodeFallback ||
        st?.syncedQuestionLabel ||
        `Paket Stase ${stationOrder}`;
      const examTitle = q
        ? extractExamTitleFromQuestion(q) || q.scenario.slice(0, 140) || stationName
        : params.questionTitleFallback || st?.detectedExamTitle || stationName;
      const isActiveInStation = Boolean(
        q && (activeMap[st?.id || params.stationId] === q.id || st?.syncedFromQuestionId === q.id)
      );

      const created: Bucket = {
        questionId: bucketKey,
        stationId: st?.id || params.stationId,
        stationOrder,
        stationName,
        questionCode: variantLabel,
        variantLabel,
        examTitle,
        isActiveInStation,
        scores: [],
        feedbackMap: new Map(),
        examinerNames: new Set<string>(),
        examDates: new Set<string>(),
        sessions: new Set<number>(),
        reasons: new Set<string>(),
      };

      const plottedSet = plottedExaminersByStation.get(created.stationId);
      if (plottedSet) {
        for (const name of plottedSet) created.examinerNames.add(name);
      }
      if (st?.liveExaminerName?.trim()) {
        created.examinerNames.add(st.liveExaminerName.trim());
      }

      buckets.set(bucketKey, created);
      return created;
    };

    // 1) Process all scores matching checked dates & sessions
    for (const sc of effectiveScores) {
      const stu = studentMap.get(sc.studentId);
      const grp = groupMap.get(sc.groupId);
      const scDate =
        (isValidIsoDate(sc.examDate) ? String(sc.examDate).trim() : '') ||
        (stu ? getItemExamDate(stu, '') : '') ||
        (grp ? getItemExamDate(grp, '') : '');
      if (!selectedDateSet.has(scDate)) continue;

      const scSession =
        sc.sessionNumber ??
        (stu
          ? getItemSessionNumber(stu, grp ? getItemSessionNumber(grp, 1) : 1)
          : grp
            ? getItemSessionNumber(grp, 1)
            : 1);
      if (selectedSessionSet.size > 0 && !selectedSessionSet.has(scSession)) continue;

      const matchedQ =
        (sc.questionId ? questionById.get(sc.questionId) : undefined) ||
        getStationActiveQuestion(sc.stationId);

      const bucket = ensureBucket({
        question: matchedQ,
        questionIdFallback: sc.questionId,
        stationId: sc.stationId,
        stationOrder: sc.stationOrder,
        questionCodeFallback: sc.questionVariant,
        questionTitleFallback: sc.questionTitle,
      });

      bucket.scores.push(sc);
      bucket.examDates.add(scDate);
      bucket.sessions.add(scSession);
      bucket.reasons.add('Memiliki penilaian mahasiswa');
      if (sc.examinerName?.trim()) {
        bucket.examinerNames.add(sc.examinerName.trim());
      }

      if (sc.questionFeedback && sc.questionFeedback.trim()) {
        const fbKey = `score::${sc.id}`;
        bucket.feedbackMap.set(fbKey, {
          scoreId: sc.id,
          questionId: bucket.questionId,
          prodiName: config.name,
          stationOrder: bucket.stationOrder,
          stationName: bucket.stationName,
          questionCode: bucket.questionCode,
          variantLabel: bucket.variantLabel,
          questionTitle: bucket.examTitle,
          examinerName: sc.examinerName || 'Dosen Penguji',
          studentNim: sc.studentNim || stu?.nim || '',
          studentName: stu?.name || '',
          examDate: scDate,
          sessionNumber: scSession,
          feedback: sc.questionFeedback.trim(),
          notes: (sc.notes || '').trim(),
          updatedAt: sc.updatedAt || '',
        });
      }
    }

    // 2) Process dedicated questionEvaluations matching checked dates & sessions
    for (const qe of effectiveQuestionEvals) {
      if (!selectedDateSet.has(qe.examDate)) continue;
      const qeSession = qe.sessionNumber || 1;
      if (selectedSessionSet.size > 0 && !selectedSessionSet.has(qeSession)) continue;

      const matchedQ =
        (qe.questionId ? questionById.get(qe.questionId) : undefined) ||
        getStationActiveQuestion(qe.stationId);

      const bucket = ensureBucket({
        question: matchedQ,
        questionIdFallback: qe.questionId,
        stationId: qe.stationId,
        stationOrder: qe.stationOrder,
        stationName: qe.stationName,
        questionCodeFallback: qe.questionCode || qe.questionVariant,
        questionTitleFallback: qe.questionTitle,
      });

      bucket.examDates.add(qe.examDate);
      bucket.sessions.add(qeSession);
      bucket.reasons.add('Memiliki catatan evaluasi penguji');
      if (qe.examinerName?.trim()) {
        bucket.examinerNames.add(qe.examinerName.trim());
      }

      const dedupKey = qe.scoreId ? `score::${qe.scoreId}` : `eval::${qe.id}`;
      if (!bucket.feedbackMap.has(dedupKey)) {
        bucket.feedbackMap.set(dedupKey, {
          scoreId: qe.scoreId || '',
          evaluationId: qe.id,
          questionId: bucket.questionId,
          prodiName: qe.prodiName || config.name,
          stationOrder: bucket.stationOrder,
          stationName: bucket.stationName,
          questionCode: qe.questionCode || bucket.questionCode,
          variantLabel: qe.questionVariant || bucket.variantLabel,
          questionTitle: qe.questionTitle || bucket.examTitle,
          examinerName: qe.examinerName || 'Dosen Penguji',
          studentNim: qe.studentNim || '',
          studentName: qe.studentName || '',
          examDate: qe.examDate,
          sessionNumber: qeSession,
          feedback: qe.feedback.trim(),
          notes: (qe.notes || '').trim(),
          updatedAt: qe.updatedAt || '',
          isStandalone: !qe.scoreId,
        });
      }
    }

    // 3) Include active plotted questions on all active stations for checked dates & sessions
    for (const [stId, matchedDates] of activePlottedStationDates.entries()) {
      const activeQ = getStationActiveQuestion(stId);
      if (!activeQ) continue;
      const bucket = ensureBucket({
        question: activeQ,
        stationId: stId,
      });
      bucket.reasons.add('Aktif di jadwal/plotting periode terpilih');
      for (const d of matchedDates) bucket.examDates.add(d);
      const matchedSess = activePlottedStationSessions.get(stId);
      if (matchedSess) {
        for (const s of matchedSess) bucket.sessions.add(s);
      }
    }

    // Compute per-station Cut-off Score (NBL) strictly from scores matching selected dates & sessions
    const activeNblMethod = selectedNblMethod;
    const stationScopedScores = Array.from(buckets.values()).flatMap((b) => b.scores);
    const stationNblMap = computeAllStationsNbl(config, stationScopedScores, activeNblMethod);
    const stationById = new Map(config.stations.map((s) => [s.id, s]));

    // Convert buckets into final sorted QuestionEvaluationRow[]
    const rows: QuestionEvaluationRow[] = [];
    for (const b of buckets.values()) {
      const stCfg = stationById.get(b.stationId);
      const nblInfo = stationNblMap[b.stationId];
      const cutoffScore = nblInfo?.cutoffScore ?? config.passingGrade ?? 75;
      const numericScores = b.scores
        .map((s) => getStandardChecklistScore(s, stCfg))
        .filter((n) => Number.isFinite(n));
      const testedStudentCount = numericScores.length;
      const passedCount = numericScores.filter((val) => val >= cutoffScore).length;
      const averageScore =
        testedStudentCount > 0
          ? Math.round((numericScores.reduce((a, c) => a + c, 0) / testedStudentCount) * 10) / 10
          : null;
      const highestScore = testedStudentCount > 0 ? Math.max(...numericScores) : null;
      const lowestScore = testedStudentCount > 0 ? Math.min(...numericScores) : null;
      const passRatePct =
        testedStudentCount > 0 ? Math.round((passedCount / testedStudentCount) * 100) : null;

      const feedbacks = Array.from(b.feedbackMap.values()).sort(
        (a, c) =>
          (a.examDate || '').localeCompare(c.examDate || '') ||
          a.sessionNumber - c.sessionNumber ||
          (a.updatedAt < c.updatedAt ? 1 : -1)
      );

      rows.push({
        questionId: b.questionId,
        prodiName: config.name,
        stationId: b.stationId,
        stationOrder: b.stationOrder,
        stationName: b.stationName,
        questionCode: b.questionCode,
        variantLabel: b.variantLabel,
        examTitle: b.examTitle,
        examinerNames: Array.from(b.examinerNames).sort((a, c) => a.localeCompare(c, 'id')),
        isActiveInStation: b.isActiveInStation,
        usageStatus: 'SUDAH_DIPAKAI',
        usedReason: Array.from(b.reasons).join(' · '),
        examDates: Array.from(b.examDates).sort(),
        sessions: Array.from(b.sessions).sort((a, c) => a - c),
        cutoffScore,
        nblMethod: activeNblMethod,
        nblSourceNote: formatNblSourceNote(nblInfo),
        testedStudentCount,
        passedCount,
        passRatePct,
        averageScore,
        highestScore,
        lowestScore,
        difficulty: classifyDifficulty(averageScore),
        feedbacks,
      });
    }

    rows.sort(
      (a, b) =>
        a.stationOrder - b.stationOrder ||
        a.questionCode.localeCompare(b.questionCode, 'id', { numeric: true })
    );

    return rows;
  }, [
    hasSelectedExamDate,
    normalizedSelectedDates,
    normalizedSelectedSessions,
    activeQuestionIds,
    prodiId,
    config,
    selectedNblMethod,
    prodiQuestions,
    groups,
    plotting,
    examinerSchedules,
    examinerMap,
    effectiveScores,
    effectiveQuestionEvals,
    studentMap,
    groupMap,
  ]);

  useEffect(() => {
    setSelectedNblMethod(normalizeNblMethod(config.nblMethod));
  }, [prodiId, config.nblMethod]);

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
      // Keep recalculated local method active even if offline
    } finally {
      setSavingNblMethod(false);
    }
  };

  const totalNblSummary = useMemo(() => {
    const stationCutoffMap = new Map<string, number>();
    for (const r of evaluationRows) {
      if (typeof r.cutoffScore === 'number' && !stationCutoffMap.has(r.stationId)) {
        stationCutoffMap.set(r.stationId, r.cutoffScore);
      }
    }
    const syntheticNblMap = computeAllStationsNbl(config, [], selectedNblMethod);
    for (const [stId, val] of stationCutoffMap.entries()) {
      if (syntheticNblMap[stId]) {
        syntheticNblMap[stId] = { ...syntheticNblMap[stId], cutoffScore: val };
      }
    }
    return computeTotalNbl(config, syntheticNblMap);
  }, [config, evaluationRows, selectedNblMethod]);

  // Search filter only (all active stations automatically included)
  const visibleRows = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return evaluationRows;
    return evaluationRows.filter((row) => {
      const hay = [
        row.stationName,
        `stase ${row.stationOrder}`,
        row.questionCode,
        row.variantLabel,
        row.examTitle,
        row.prodiName,
        ...row.examinerNames,
        ...row.feedbacks.map((f) => `${f.examinerName} ${f.feedback} ${f.notes}`),
      ]
        .join(' ')
        .toLowerCase();
      return hay.includes(q);
    });
  }, [evaluationRows, search]);

  const kpi = useMemo(() => {
    const usedCount = visibleRows.length;
    const unusedBankCount = Math.max(0, prodiQuestions.length - evaluationRows.length);
    const totalFeedbacks = visibleRows.reduce((acc, r) => acc + r.feedbacks.length, 0);
    const totalTested = visibleRows.reduce((acc, r) => acc + r.testedStudentCount, 0);
    const totalPassed = visibleRows.reduce((acc, r) => acc + r.passedCount, 0);
    const avgPassRate = totalTested > 0 ? Math.round((totalPassed / totalTested) * 100) : null;
    const hardCount = visibleRows.filter((r) => r.difficulty === 'SUKAR').length;
    return { usedCount, unusedBankCount, totalFeedbacks, totalTested, avgPassRate, hardCount };
  }, [visibleRows, prodiQuestions.length, evaluationRows.length]);

  const handleRefreshCloud = useCallback(async () => {
    setLoadingCloud(true);
    setActionMsg(null);
    try {
      const singleDate =
        normalizedSelectedDates.length === 1 ? normalizedSelectedDates[0] : undefined;
      const singleSession =
        normalizedSelectedSessions.length === 1 ? normalizedSelectedSessions[0] : undefined;
      const [scoresRes, evalsRes] = await Promise.all([
        fetchFilteredScoresOnceFromPocketBase({
          prodiId,
          examDate: singleDate,
          sessionNumber: singleSession,
          preferCache: false,
        }),
        fetchQuestionEvaluationsFromPocketBase({
          prodiId,
          examDate: singleDate,
          sessionNumber: singleSession,
        }),
        onRefreshState ? onRefreshState().catch(() => {}) : Promise.resolve(),
      ]);
      setCloudScoresOverride(scoresRes.scores);
      setCloudEvalsOverride(evalsRes);
      setActionMsg({
        type: 'ok',
        text: `Data evaluasi soal diperbarui dari PocketBase (${scoresRes.scores.length} rekaman nilai & ${evalsRes.length} catatan evaluasi soal).`,
      });
    } catch {
      setActionMsg({
        type: 'err',
        text: 'Gagal memuat data dari PocketBase. Menampilkan data tersimpan lokal.',
      });
    } finally {
      setLoadingCloud(false);
    }
  }, [prodiId, normalizedSelectedDates, normalizedSelectedSessions, onRefreshState]);

  const handleExportPdf = () => {
    if (!hasSelectedExamDate) {
      setActionMsg({
        type: 'err',
        text: 'Centang minimal 1 Tanggal Ujian terlebih dahulu sebelum mengunduh Laporan Evaluasi Soal (PDF).',
      });
      return;
    }
    if (visibleRows.length === 0) return;
    const filename = exportQuestionEvaluationPdf({
      prodiId,
      config,
      rows: visibleRows,
      examDateFilter:
        normalizedSelectedDates.length === 1 ? normalizedSelectedDates[0] : undefined,
      examDatesFilter: normalizedSelectedDates,
      sessionFilter:
        normalizedSelectedSessions.length === 1 ? normalizedSelectedSessions[0] : undefined,
      sessionsFilter: normalizedSelectedSessions,
    });
    setActionMsg({
      type: 'ok',
      text: `Laporan Evaluasi Soal (PDF) berhasil diunduh: ${filename} (${selectedDatesLabel} · ${selectedSessionsLabel}).`,
    });
  };

  const handleExportExcel = () => {
    if (!hasSelectedExamDate) {
      setActionMsg({
        type: 'err',
        text: 'Centang minimal 1 Tanggal Ujian terlebih dahulu sebelum mengunduh Laporan Evaluasi Soal (Excel).',
      });
      return;
    }
    if (visibleRows.length === 0) return;
    const filename = exportQuestionEvaluationExcel({
      prodiId,
      config,
      rows: visibleRows,
      examDateFilter:
        normalizedSelectedDates.length === 1 ? normalizedSelectedDates[0] : undefined,
      examDatesFilter: normalizedSelectedDates,
      sessionFilter:
        normalizedSelectedSessions.length === 1 ? normalizedSelectedSessions[0] : undefined,
      sessionsFilter: normalizedSelectedSessions,
    });
    setActionMsg({
      type: 'ok',
      text: `Laporan Evaluasi Soal (Excel) berhasil diunduh: ${filename} (${selectedDatesLabel} · ${selectedSessionsLabel}).`,
    });
  };

  const handleExportCsv = () => {
    if (!hasSelectedExamDate) {
      setActionMsg({
        type: 'err',
        text: 'Centang minimal 1 Tanggal Ujian terlebih dahulu sebelum mengunduh Laporan Evaluasi Soal (CSV).',
      });
      return;
    }
    if (visibleRows.length === 0) return;
    const filename = exportQuestionEvaluationCsv({
      prodiId,
      config,
      rows: visibleRows,
      examDateFilter:
        normalizedSelectedDates.length === 1 ? normalizedSelectedDates[0] : undefined,
      examDatesFilter: normalizedSelectedDates,
      sessionFilter:
        normalizedSelectedSessions.length === 1 ? normalizedSelectedSessions[0] : undefined,
      sessionsFilter: normalizedSelectedSessions,
    });
    setActionMsg({
      type: 'ok',
      text: `Laporan Evaluasi Soal (CSV) berhasil diunduh: ${filename} (${selectedDatesLabel} · ${selectedSessionsLabel}).`,
    });
  };

  const handleDeleteFeedback = async (fb: QuestionFeedbackEntry) => {
    const busyKey = fb.evaluationId || fb.scoreId;
    if (!busyKey) return;
    setDeletingFeedbackId(busyKey);
    setActionMsg(null);
    try {
      if (fb.isStandalone && fb.evaluationId) {
        const res = await fetch(
          `/api/admin/question-evaluations/${encodeURIComponent(fb.evaluationId)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        if (!res.ok) throw new Error('Gagal menghapus catatan evaluasi soal.');
        await deleteQuestionEvaluationFromPocketBase(fb.evaluationId);
        setCloudEvalsOverride((prev) =>
          prev ? prev.filter((item) => item.id !== fb.evaluationId) : prev
        );
      } else if (fb.scoreId) {
        const res = await fetch(
          `/api/admin/scores/${encodeURIComponent(fb.scoreId)}?feedbackOnly=true`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        if (!res.ok) throw new Error('Gagal menghapus catatan umpan balik soal.');
        const targetScore = effectiveScores.find((sc) => sc.id === fb.scoreId);
        if (targetScore) {
          await clearScoreFeedbackInPocketBase({
            score: targetScore,
            student: studentMap.get(targetScore.studentId),
            group: groupMap.get(targetScore.groupId),
            prodiConfig: config,
          });
        }
        setCloudScoresOverride((prev) =>
          prev
            ? prev.map((sc) => (sc.id === fb.scoreId ? { ...sc, questionFeedback: '' } : sc))
            : prev
        );
      }

      if (onRefreshState) await onRefreshState();
      setActionMsg({
        type: 'ok',
        text: 'Catatan evaluasi soal berhasil dihapus dari server dan PocketBase.',
      });
    } catch (err) {
      setActionMsg({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menghapus catatan evaluasi soal.',
      });
    } finally {
      setDeletingFeedbackId(null);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header & Export Panel */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-start justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="px-2 py-0.5 rounded bg-amber-600 text-white text-[10px] font-bold uppercase tracking-wider">
                Menu Laporan 2
              </span>
              <h2 className="text-lg font-bold text-slate-900">Laporan Hasil Evaluasi Soal</h2>
              <span className="px-2.5 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-xs font-bold text-teal-800">
                {config.name}
              </span>
            </div>
            <p className="text-sm text-slate-500 mt-1">
              Menampilkan dan mengekspor <strong className="text-slate-700">HANYA soal-soal yang benar-benar digunakan/diujikan pada tanggal ujian terpilih</strong>,
              lengkap dengan identitas stase, penguji bertugas, statistik kelulusan/rata-rata, serta seluruh catatan &amp; saran perbaikan dari dosen penguji secara utuh.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={loadingCloud}
              onClick={() => void handleRefreshCloud()}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 disabled:opacity-40 text-teal-800 text-xs sm:text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <RefreshCw className={`w-4 h-4 ${loadingCloud ? 'animate-spin' : ''}`} />
              <span>{loadingCloud ? 'Memuat...' : 'Segarkan Data'}</span>
            </button>

            <button
              type="button"
              disabled={!hasSelectedExamDate || visibleRows.length === 0}
              onClick={handleExportPdf}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 disabled:opacity-40 text-rose-800 text-xs sm:text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
              title="Unduh Laporan Hasil Evaluasi Soal (PDF) khusus tanggal ujian terpilih"
            >
              <FileText className="w-4 h-4" />
              <span>Unduh PDF</span>
            </button>

            <button
              type="button"
              disabled={!hasSelectedExamDate || visibleRows.length === 0}
              onClick={handleExportExcel}
              className="min-h-10 px-3.5 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-40 text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
              title="Unduh Laporan Hasil Evaluasi Soal (Excel .xlsx) khusus tanggal ujian terpilih"
            >
              <FileSpreadsheet className="w-4 h-4" />
              <span>Unduh Excel (.xlsx)</span>
            </button>

            <button
              type="button"
              disabled={!hasSelectedExamDate || visibleRows.length === 0}
              onClick={handleExportCsv}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 text-slate-800 text-xs sm:text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer disabled:cursor-not-allowed"
              title="Unduh Laporan Hasil Evaluasi Soal (CSV) khusus tanggal ujian terpilih"
            >
              <Download className="w-4 h-4 text-amber-700" />
              <span>Unduh CSV</span>
            </button>
          </div>
        </div>

        {/* Pemilih Metode Cut-off Score (NBL) Langsung (Pasca-Ujian) */}
        <div className="rounded-xl border border-teal-200 bg-teal-50/40 p-3.5 space-y-2.5">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <div className="text-xs sm:text-sm font-bold text-slate-900">
              Metode Penentuan Nilai Batas Lulus (Cut-off Score / NBL) — Pasca-Ujian
            </div>
            <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-lg bg-amber-50 border border-amber-300 self-start lg:self-auto">
              <span className="text-[11px] font-semibold text-amber-900">
                NBL Total ({config.stations.length} Stase):
              </span>
              <span className="text-xs sm:text-sm font-bold font-mono-tabular text-amber-950">
                {totalNblSummary.toFixed(2)}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 p-1 bg-slate-100 rounded-lg">
            <button
              type="button"
              disabled={savingNblMethod}
              onClick={() => void handleSwitchNblMethod('borderline_group')}
              className={`px-3 py-2 rounded-md text-left transition-colors cursor-pointer ${
                selectedNblMethod === 'borderline_group'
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
                selectedNblMethod === 'borderline_regression'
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

        {/* Multi-Select Exam Dates & Multi-Select Sessions Filter Panel */}
        <div
          className={`rounded-xl border p-4 space-y-4 ${
            hasSelectedExamDate
              ? 'bg-amber-50/70 border-amber-200'
              : 'bg-rose-50 border-rose-300'
          }`}
        >
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs sm:text-sm font-bold text-slate-800">
              <Calendar className="w-4 h-4 text-amber-700 shrink-0" />
              <span>Filter Tanggal &amp; Sesi Evaluasi Soal (Multi-Select)</span>
              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-white border border-amber-200 text-[11px] font-semibold text-amber-900">
                <Layers className="w-3 h-3" />
                Otomatis Semua Stase Aktif ({config.stations.length} Stase)
              </span>
            </div>
            {hasSelectedExamDate ? (
              <span className="text-xs font-semibold text-amber-900">
                File:{' '}
                <code className="font-mono text-[11px] bg-white px-1.5 py-0.5 rounded border border-amber-200">
                  {filenamePreview}.pdf / .xlsx / .csv
                </code>
              </span>
            ) : (
              <span className="inline-flex items-center gap-1 text-xs font-bold text-rose-800">
                <AlertCircle className="w-3.5 h-3.5" />
                Centang minimal 1 tanggal ujian untuk menampilkan soal terpakai &amp; mengunduh laporan
              </span>
            )}
          </div>

          {/* 1. Multi-Select Tanggal Ujian */}
          <div className="bg-white/90 border border-slate-200 rounded-lg p-3 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-xs font-bold text-slate-800">
                1. Tanggal Ujian ({normalizedSelectedDates.length} dipilih):{' '}
                <span className="font-semibold text-amber-800">{selectedDatesLabel}</span>
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  disabled={availableExamDates.length === 0}
                  onClick={handleSelectAllDates}
                  className="px-2.5 py-1 rounded-md text-xs font-semibold bg-amber-50 hover:bg-amber-100 text-amber-900 border border-amber-200 disabled:opacity-40 cursor-pointer"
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
                          ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
                          : 'bg-white text-slate-700 border-slate-300 hover:border-amber-500'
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
                            ? 'bg-white text-amber-700 border-white'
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
                  aria-label="Tambah tanggal ujian evaluasi soal"
                  className="h-8 px-2 rounded-md border border-slate-300 bg-white text-xs font-mono-tabular text-slate-800 focus:outline-none focus:ring-2 focus:ring-amber-600"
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
                <span className="font-semibold text-amber-800">{selectedSessionsLabel}</span>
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
                    ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
                    : 'bg-white text-slate-700 border-slate-300 hover:border-amber-500'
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
                        ? 'bg-amber-600 text-white border-amber-600 shadow-xs'
                        : hasData
                          ? 'bg-amber-50/80 text-amber-900 border-amber-300 hover:border-amber-500'
                          : 'bg-white text-slate-600 border-slate-300 hover:border-amber-500'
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
                          ? 'bg-white text-amber-700 border-white'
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

          {/* 3. Pencarian Soal / Penguji / Isi Masukan (Tanpa Dropdown Stase — Otomatis Semua Stase) */}
          <div className="relative">
            <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="Cari judul soal, kode paket, penguji, atau isi catatan masukan..."
              className="w-full min-h-10 pl-9 pr-3 py-2 rounded-lg border border-slate-300 bg-white text-sm"
            />
          </div>
        </div>

        {actionMsg && (
          <div
            className={`px-4 py-2.5 rounded-xl border text-xs sm:text-sm font-medium flex items-center justify-between gap-2 ${
              actionMsg.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            <span>{actionMsg.text}</span>
            <button
              type="button"
              onClick={() => setActionMsg(null)}
              className="text-xs font-bold opacity-70 hover:opacity-100 cursor-pointer"
            >
              Tutup
            </button>
          </div>
        )}
      </div>

      {/* KPI Strip */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-slate-500">Soal Digunakan Pada Periode Ini</div>
          <div className="text-2xl font-bold font-mono-tabular text-teal-800 mt-1">
            {kpi.usedCount}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            {kpi.unusedBankCount > 0
              ? `${kpi.unusedBankCount} soal cadangan bank soal tidak diikutkan`
              : 'Seluruh soal terpakai ditampilkan'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-slate-500">Total Penilaian Mahasiswa</div>
          <div className="text-2xl font-bold font-mono-tabular text-slate-900 mt-1">
            {kpi.totalTested}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Rata-rata kelulusan: {kpi.avgPassRate !== null ? `${kpi.avgPassRate}%` : '-'}
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-slate-500">Catatan &amp; Saran Penguji</div>
          <div className="text-2xl font-bold font-mono-tabular text-amber-700 mt-1">
            {kpi.totalFeedbacks}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Tersimpan &amp; tampil utuh tanpa terpotong
          </div>
        </div>

        <div className="bg-white border border-slate-200 rounded-xl p-4">
          <div className="text-xs font-semibold text-slate-500">Soal Berkategori Sukar</div>
          <div className="text-2xl font-bold font-mono-tabular text-rose-700 mt-1">
            {kpi.hardCount}
          </div>
          <div className="text-[11px] text-slate-500 mt-0.5">
            Rata-rata nilai &lt; 65 (perlu peninjauan)
          </div>
        </div>
      </div>

      {/* Used Questions List with Full Un-truncated Qualitative Feedback per Examiner/Session */}
      {!hasSelectedExamDate ? (
        <div className="bg-white border border-dashed border-amber-300 rounded-xl p-8 text-center space-y-2">
          <Calendar className="w-8 h-8 text-amber-600 mx-auto" />
          <div className="text-sm font-bold text-slate-900">
            Silakan Centang Minimal Satu Tanggal Ujian
          </div>
          <p className="text-xs text-slate-500 max-w-lg mx-auto">
            Pilih satu atau beberapa tanggal ujian pada filter di atas agar sistem hanya menampilkan
            dan mengekspor soal-soal yang benar-benar digunakan pada periode tersebut beserta seluruh
            masukan dosen penguji.
          </p>
        </div>
      ) : visibleRows.length === 0 ? (
        <div className="bg-white border border-slate-200 rounded-xl p-8 text-center space-y-2">
          <BookOpen className="w-8 h-8 text-slate-400 mx-auto" />
          <div className="text-sm font-bold text-slate-900">
            Tidak Ada Soal yang Digunakan / Diujikan pada {selectedDatesLabel}
          </div>
          <p className="text-xs text-slate-500 max-w-xl mx-auto">
            Belum ditemukan jadwal plotting aktif, penilaian mahasiswa, ataupun catatan evaluasi
            soal pada <strong>{selectedDatesLabel}</strong> ({selectedSessionsLabel}). Soal cadangan
            dari bank soal sengaja tidak disertakan agar laporan evaluasi akurat.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {visibleRows.map((row, idx) => (
            <div
              key={row.questionId}
              className="bg-white border border-slate-200 rounded-xl overflow-hidden shadow-xs"
            >
              {/* Question Identity & Statistics Header */}
              <div className="p-4 sm:p-5 border-b border-slate-100 flex flex-col xl:flex-row xl:items-start justify-between gap-4">
                <div className="space-y-2 min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="px-2 py-0.5 rounded bg-slate-900 text-white text-xs font-bold font-mono-tabular">
                      #{idx + 1}
                    </span>
                    <span className="px-2.5 py-0.5 rounded bg-teal-50 border border-teal-200 text-xs font-bold text-teal-800">
                      {row.prodiName}
                    </span>
                    <span className="px-2.5 py-0.5 rounded bg-slate-100 border border-slate-200 text-xs font-bold text-slate-800">
                      Stase {row.stationOrder}: {row.stationName}
                    </span>
                    <span
                      className="px-2.5 py-0.5 rounded bg-amber-50 border border-amber-300 text-xs font-bold font-mono-tabular text-amber-900"
                      title={row.nblSourceNote || 'Cut-off Score (NBL) Stase'}
                    >
                      NBL Stase: {(row.cutoffScore ?? config.passingGrade).toFixed(2)} (
                      {getNblMethodShortLabel(
                        normalizeNblMethod(row.nblMethod ?? config.nblMethod)
                      )}
                      )
                    </span>
                    <span className="px-2.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-xs font-bold text-amber-900">
                      Kode/Paket: {row.questionCode}
                    </span>
                    {row.examDates.length > 0 && (
                      <span className="text-xs font-medium text-teal-700">
                        {formatMultiExamDatesLabel(row.examDates, 3)}
                      </span>
                    )}
                    {row.sessions.length > 0 && (
                      <span className="text-xs font-medium text-slate-500">
                        · {row.sessions.map((s) => `Sesi ${s}`).join(', ')}
                      </span>
                    )}
                  </div>

                  <h3 className="text-base font-bold text-slate-900 leading-snug">
                    {row.examTitle}
                  </h3>

                  <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs text-slate-600">
                    <span className="inline-flex items-center gap-1.5">
                      <UserCheck className="w-3.5 h-3.5 text-teal-700 shrink-0" />
                      <strong className="text-slate-800">Penguji Bertugas:</strong>{' '}
                      {row.examinerNames.length > 0
                        ? row.examinerNames.join(', ')
                        : 'Belum tercatat'}
                    </span>
                    {row.usedReason && (
                      <span className="inline-flex items-center gap-1 text-emerald-700 font-medium">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        <span>{row.usedReason}</span>
                      </span>
                    )}
                  </div>
                </div>

                {/* Quantitative Summary Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 shrink-0 xl:w-[500px]">
                  <div
                    className="rounded-lg border border-amber-200 bg-amber-50/70 px-3 py-2 text-center"
                    title={row.nblSourceNote || 'Cut-off Score (NBL) Stase'}
                  >
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-amber-800">
                      Cut-off (NBL)
                    </div>
                    <div className="text-base font-bold font-mono-tabular text-amber-900 mt-0.5">
                      {(row.cutoffScore ?? config.passingGrade).toFixed(2)}
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-center">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                      Peserta Diuji
                    </div>
                    <div className="text-base font-bold font-mono-tabular text-slate-900 mt-0.5">
                      {row.testedStudentCount}
                    </div>
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-center">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                      Rata-Rata
                    </div>
                    <div className="text-base font-bold font-mono-tabular text-teal-800 mt-0.5">
                      {row.averageScore !== null ? row.averageScore.toFixed(1) : '-'}
                    </div>
                    {row.highestScore !== null && row.lowestScore !== null && (
                      <div className="text-[10px] text-slate-500 font-mono-tabular">
                        {row.lowestScore}–{row.highestScore}
                      </div>
                    )}
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-center">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                      Lulus NBL
                    </div>
                    <div className="text-base font-bold font-mono-tabular text-emerald-700 mt-0.5">
                      {row.passRatePct !== null ? `${row.passRatePct}%` : '-'}
                    </div>
                    {row.testedStudentCount > 0 && (
                      <div className="text-[10px] text-slate-500 font-mono-tabular">
                        {row.passedCount}/{row.testedStudentCount} lulus
                      </div>
                    )}
                  </div>

                  <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 text-center">
                    <div className="text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                      Kesukaran
                    </div>
                    <div
                      className={`text-xs font-bold mt-1 ${
                        row.difficulty === 'MUDAH'
                          ? 'text-emerald-700'
                          : row.difficulty === 'SEDANG'
                            ? 'text-amber-700'
                            : row.difficulty === 'SUKAR'
                              ? 'text-rose-700'
                              : 'text-slate-500'
                      }`}
                    >
                      {formatDifficultyLabel(row.difficulty)}
                    </div>
                  </div>
                </div>
              </div>

              {/* Qualitative Examiner Feedbacks — ALWAYS DISPLAYED IN FULL WITHOUT TRUNCATION */}
              <div className="p-4 sm:p-5 bg-slate-50/70 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-800">
                    <MessageSquare className="w-4 h-4 text-amber-700" />
                    <span>
                      Seluruh Catatan, Saran Perbaikan &amp; Masukan Kualitatif Dosen Penguji (
                      {row.feedbacks.length})
                    </span>
                  </div>
                  <span className="text-[11px] text-slate-500">
                    Ditampilkan utuh per penguji/sesi
                  </span>
                </div>

                {row.feedbacks.length === 0 ? (
                  <p className="text-xs italic text-slate-500 bg-white border border-dashed border-slate-200 rounded-lg px-3.5 py-2.5">
                    Belum ada catatan atau saran perbaikan dari dosen penguji untuk soal ini pada{' '}
                    {selectedDatesLabel} ({selectedSessionsLabel}).
                  </p>
                ) : (
                  <div className="space-y-2.5">
                    {row.feedbacks.map((fb, fbIdx) => {
                      const busyKey = fb.evaluationId || fb.scoreId;
                      return (
                        <div
                          key={`${busyKey}-${fbIdx}`}
                          className="bg-white border border-amber-200/80 rounded-lg p-3.5 space-y-1.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                              <span className="font-bold text-slate-900">
                                {fbIdx + 1}. {fb.examinerName || 'Dosen Penguji'}
                              </span>
                              {fb.examDate && isValidIsoDate(fb.examDate) && (
                                <span className="px-2 py-0.5 rounded bg-slate-100 border border-slate-200 text-[11px] font-semibold text-slate-700">
                                  {formatIndonesianDate(fb.examDate)}
                                </span>
                              )}
                              <span className="px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-[11px] font-semibold text-amber-900">
                                Sesi {fb.sessionNumber || '-'}
                              </span>
                              {(fb.studentName || fb.studentNim) && (
                                <span className="text-slate-500">
                                  Peserta: {fb.studentName || '-'} ({fb.studentNim || '-'})
                                </span>
                              )}
                              {fb.isStandalone && (
                                <span className="px-2 py-0.5 rounded bg-teal-50 border border-teal-200 text-[11px] font-semibold text-teal-800">
                                  Evaluasi Langsung Soal
                                </span>
                              )}
                            </div>

                            <div className="flex items-center gap-2">
                              {fb.updatedAt && (
                                <span className="text-[11px] font-mono-tabular text-slate-400">
                                  {new Date(fb.updatedAt).toLocaleString('id-ID', {
                                    day: '2-digit',
                                    month: 'short',
                                    hour: '2-digit',
                                    minute: '2-digit',
                                  })}
                                </span>
                              )}
                              <button
                                type="button"
                                disabled={deletingFeedbackId === busyKey}
                                onClick={() => void handleDeleteFeedback(fb)}
                                title="Hapus catatan evaluasi soal ini"
                                className="p-1 rounded text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer disabled:opacity-40"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                              </button>
                            </div>
                          </div>

                          <div className="text-sm text-slate-800 whitespace-pre-wrap break-words leading-relaxed">
                            {fb.feedback}
                          </div>

                          {fb.notes && (
                            <div className="text-xs text-slate-600 bg-slate-50 border border-slate-200 rounded px-2.5 py-1.5 whitespace-pre-wrap break-words">
                              <span className="font-semibold text-slate-700">
                                Catatan Penilaian Tambahan:{' '}
                              </span>
                              {fb.notes}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Shortcut Card to Laporan Nilai Mahasiswa */}
      {onOpenScoreReport && (
        <div className="bg-teal-50/70 border border-teal-200 rounded-xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <BarChart3 className="w-5 h-5 text-teal-700 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <div className="text-sm font-bold text-slate-900">
                Ingin Mengunduh Laporan Nilai Mahasiswa?
              </div>
              <p className="text-xs text-slate-600">
                Matriks nilai mahasiswa per stase, Total AM Peserta vs NBL Total, status kelulusan
                LULUS / TIDAK LULUS, serta ekspor PDF, Excel, dan CSV Laporan Nilai tersedia pada
                menu Laporan Nilai Mahasiswa.
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onOpenScoreReport}
            className="min-h-10 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs sm:text-sm font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <ClipboardCheck className="w-4 h-4" />
            <span>Buka Laporan Nilai Mahasiswa</span>
            <ArrowRight className="w-4 h-4" />
          </button>
        </div>
      )}
    </div>
  );
};
