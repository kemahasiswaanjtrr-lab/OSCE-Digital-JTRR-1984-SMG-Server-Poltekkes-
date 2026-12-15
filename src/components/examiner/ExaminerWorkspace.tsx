import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Award,
  BookOpen,
  Calendar,
  CheckCircle2,
  ClipboardCheck,
  ClipboardList,
  Cloud,
  CloudOff,
  Info,
  Lock,
  MessageSquare,
  RotateCcw,
  Send,
  User,
  UserCheck,
  UserMinus,
  X,
} from 'lucide-react';
import {
  ASSESSMENT_ASPECTS,
  AuthUser,
  ExaminerPlottingSchedule,
  ExaminerPublic,
  GLOBAL_RATING_OPTIONS,
  GLOBAL_RATING_WEIGHT,
  GlobalRatingCode,
  Group,
  PauseIncidentLog,
  PlottingAssignment,
  ProdiConfig,
  QUICK_FEEDBACK_TAGS,
  QuestionEvaluationNote,
  QuestionItem,
  ScoreRecord,
  Student,
  TimerState,
} from '../../types/osce';
import { playOsceBell } from '../../utils/audioBell';
import {
  buildDeterministicScoreDocId,
  calculateStationScore,
  computeRotationAssignments,
  extractExamTitleFromQuestion,
  formatIndonesianDate,
  getAttendanceShortLabel,
  getEffectiveStationDivisor,
  getItemExamDate,
  getItemSessionNumber,
  getTodayIsoDate,
  isStudentAbsent,
  isValidIsoDate,
  matchesExamSchedule,
  normalizeActiveAspects,
  normalizeProdiId,
  normalizeQuestionPackage,
  parseFlexibleExamDate,
  resolveActiveQuestionForStation,
  resolveExaminerAssignedSlots,
  sortGroupsChronologically,
} from '../../utils/osceHelpers';
import {
  subscribeExaminerActiveScopeFromPocketBase,
  upsertQuestionEvaluationToPocketBase,
  upsertSingleScoreToPocketBase,
} from '../../services/pocketbaseSync';
import {
  enqueueOfflineItem,
  flushOfflineQueue,
  getOfflineQueueState,
  removeOfflineItemByKey,
  subscribeOfflineQueue,
} from '../../services/offlineSyncQueue';

interface ExaminerWorkspaceProps {
  user: AuthUser;
  prodiConfig: ProdiConfig;
  timer?: TimerState;
  groups: Group[];
  students: Student[];
  examiners: ExaminerPublic[];
  plotting: PlottingAssignment[];
  examinerSchedules?: ExaminerPlottingSchedule[];
  scores: ScoreRecord[];
  questionEvaluations?: QuestionEvaluationNote[];
  pauseLogs?: PauseIncidentLog[];
  questionBank: QuestionItem[];
  activeQuestionIds: Record<string, string>;
  activeGroupId: string | null;
  token: string;
  selectedSlotKey: string;
  onSelectSlotKey: (key: string) => void;
  assessorName: string;
  onAssessorNameChange: (name: string) => void;
  onRefreshState: () => Promise<void>;
}

const DEFAULT_PREVIEW_ASPECTS = [1, 3, 4, 6];

function buildSamplePreviewQuestion(
  stationOrder: number,
  stationName: string
): { scenario: string; tasks: string[] } {
  const lower = stationName.toLowerCase();

  if (lower.includes('kontras') || lower.includes('bno') || lower.includes('colon')) {
    return {
      scenario:
        'Seorang pasien laki-laki berusia 48 tahun datang ke Instalasi Radiologi dengan keluhan nyeri pinggang kanan menjalar ke perut bawah sejak 2 minggu terakhir. Riwayat batu saluran kemih sebelumnya disangkal, hasil ureum dan kreatinin serum dalam batas normal, dan pasien telah berpuasa sesuai instruksi persiapan. Dokter spesialis urologi meminta pemeriksaan radiografi BNO-IVP untuk evaluasi fungsi ekskresi ginjal dan sumbatan saluran kemih.',
      tasks: [
        'Lakukan verifikasi identitas pasien, anamnesa riwayat alergi media kontras, serta pastikan kelengkapan informed consent dan hasil fungsi ginjal.',
        'Lakukan persiapan alat, media kontras, dan positioning pemeriksaan radiografi sesuai SPO serta terapkan prinsip proteksi radiasi.',
      ],
    };
  }

  if (lower.includes('ct-scan') || lower.includes('ct scan')) {
    return {
      scenario:
        'Seorang pasien perempuan berusia 56 tahun datang dari Poliklinik Saraf dengan keluhan sakit kepala hebat mendadak disertai muntah proyektil sejak 6 jam yang lalu. Kesadaran pasien compos mentis dengan riwayat hipertensi tidak terkontrol selama 5 tahun. Dokter klinisi meminta pemeriksaan CT-Scan Kepala tanpa kontras segera untuk menyingkirkan kemungkinan perdarahan intrakranial.',
      tasks: [
        'Lakukan identifikasi pasien, skrining kontra-indikasi/benda logam di area kepala, dan edukasi prosedur singkat agar pasien tetap tenang.',
        'Atur positioning kepala pada head holder (OML/IOML), pilih protokol scan kepala standar, dan pastikan proteksi radiasi serta keselamatan pasien.',
      ],
    };
  }

  if (lower.includes('mri')) {
    return {
      scenario:
        'Seorang pasien laki-laki berusia 34 tahun datang dengan keluhan nyeri lutut kanan dan rasa tidak stabil setelah cedera saat bermain futsal 1 bulan yang lalu. Pada pemeriksaan fisik ditemukan uji Lachman positif dan keterbatasan fleksi sendi lutut. Dokter spesialis ortopedi meminta pemeriksaan MRI Genu Dekstra untuk menilai integritas ligamen krusiatum dan meniskus.',
      tasks: [
        'Lakukan skrining keselamatan MRI secara ketat (riwayat implan logam, alat pacu jantung, fragmen metalik, maupun benda feromagnetik) sebelum pasien masuk zona IV.',
        'Siapkan koil ekstremitas/lutut yang sesuai, posisikan pasien dengan nyaman menggunakan fiksasi dan pelindung telinga, serta jalankan protokol sekuens standar.',
      ],
    };
  }

  if (lower.includes('usg') || lower.includes('ultrasonografi')) {
    return {
      scenario:
        'Seorang pasien perempuan berusia 42 tahun datang ke Instalasi Radiologi dengan keluhan nyeri perut kanan atas yang memberat setelah makan berlemak dalam 3 hari terakhir. Pasien telah berpuasa selama 6–8 jam dan tampak sedikit cemas saat memasuki ruang pemeriksaan. Dokter penyakit dalam meminta pemeriksaan USG Abdomen Atas untuk mengevaluasi kandung empedu dan sistem hepatobilier.',
      tasks: [
        'Lakukan komunikasi terapeutik, konfirmasi persiapan puasa pasien, dan atur posisi pasien supinasi/dekubitus lateral kiri dengan paparan area abdomen yang tepat.',
        'Pilih transduser konveks yang sesuai, aplikasikan gel USG secukupnya, dan lakukan teknik pemindaian sistematis pada organ hepatobilier.',
      ],
    };
  }

  if (lower.includes('proteksi') || lower.includes('qa') || lower.includes('qc')) {
    return {
      scenario:
        'Di ruang pemeriksaan radiografi umum, ditemukan variasi densitas citra pada beberapa hasil pemeriksaan harian dan seorang pasien usia produktif akan menjalani pemeriksaan radiografi area pelvis. Kepala instalasi menugaskan pemeriksaan kendali mutu berkala (QA/QC) harian serta penerapan standar proteksi radiasi yang aman bagi pasien, petugas, dan masyarakat.',
      tasks: [
        'Lakukan pengujian kesesuaian kolimasi berkas sinar-X terhadap lapangan cahaya (collimator alignment test) dan catat deviasinya sesuai ambang batas.',
        'Jelaskan serta peragakan penerapan prinsip justifikasi, optimisasi (ALARA), dan penggunaan perisai radiasi (apron/gonad shield) yang tepat.',
      ],
    };
  }

  if (lower.includes('gawat') || lower.includes('darurat') || lower.includes('keselamatan')) {
    return {
      scenario:
        'Seorang pasien laki-laki berusia 60 tahun dengan riwayat jatuh dari tangga mengalami nyeri hebat pada panggul kanan dan tampak lemah di ruang pemeriksaan radiologi. Pasien memiliki kecurigaan fraktur femur proksimal sehingga tidak dapat dimobilisasi secara bebas dan mengeluh pusing saat posisi berpindah. Dokter IGD meminta pemeriksaan radiografi dengan tetap mengutamakan imobilisasi dan keselamatan pasien.',
      tasks: [
        'Evaluasi kondisi umum pasien, pertahankan imobilisasi area cedera, dan lakukan komunikasi menenangkan dengan pasien maupun keluarga/perawat pendamping.',
        'Terapkan teknik pemeriksaan radiografi adaptif trauma (tanpa memaksa manipulasi pasien) serta lakukan langkah tanggap keselamatan apabila terjadi perburukan kondisi.',
      ],
    };
  }

  if (stationOrder % 2 === 1) {
    return {
      scenario:
        'Seorang pasien laki-laki berusia 38 tahun datang ke Instalasi Radiologi dengan keluhan nyeri dan pembengkakan pada lengan bawah kanan setelah terjatuh dengan posisi tangan menumpu badan 2 jam yang lalu. Pasien tampak kesakitan saat menggerakkan pergelangan tangan namun tanda vital stabil. Dokter jaga IGD meminta pemeriksaan radiografi antebrachii/alat gerak atas proyeksi AP dan Lateral untuk menyingkirkan fraktur.',
      tasks: [
        'Lakukan anamnesa singkat, verifikasi identitas pasien serta kesesuaian surat permintaan pemeriksaan dengan SPO identifikasi pasien.',
        'Lakukan persiapan alat, pengaturan faktor eksposi, positioning proyeksi AP dan Lateral dengan memperhatikan kenyamanan pasien dan prinsip proteksi radiasi.',
      ],
    };
  }

  return {
    scenario:
      'Seorang pasien perempuan berusia 45 tahun datang ke Instalasi Radiologi dengan keluhan batuk berdahak lebih dari 3 minggu disertai sesak napas ringan dan demam hilang timbul pada malam hari. Kondisi umum pasien tampak baik dan mampu berdiri tegak secara mandiri. Dokter spesialis paru meminta pemeriksaan radiografi Thorax proyeksi PA untuk evaluasi kondisi parenkim paru.',
    tasks: [
      'Lakukan verifikasi identitas pasien, anamnesa keluhan serta skrining kemungkinan kehamilan pada pasien usia subur sesuai prosedur.',
      'Lakukan positioning Thorax proyeksi PA, atur FFD dan kolimasi secara tepat, berikan instruksi inspirasi penuh tahan napas, serta evaluasi kelayakan citra.',
    ],
  };
}

export const ExaminerWorkspace: React.FC<ExaminerWorkspaceProps> = ({
  user,
  prodiConfig,
  timer,
  groups,
  students,
  examiners,
  plotting,
  examinerSchedules = [],
  scores,
  questionEvaluations = [],
  pauseLogs = [],
  questionBank,
  activeQuestionIds,
  activeGroupId,
  token,
  selectedSlotKey,
  onSelectSlotKey,
  assessorName,
  onAssessorNameChange,
  onRefreshState,
}) => {
  const targetProdiId = normalizeProdiId(prodiConfig.prodiId);
  const kocActiveExamDate = parseFlexibleExamDate(prodiConfig.activeExamDate ?? '');
  const kocActiveSession =
    typeof prodiConfig.activeSession === 'number' ? prodiConfig.activeSession : 0;
  const kocActivePackage = normalizeQuestionPackage(prodiConfig.activeQuestionPackage);

  // All groups for this Prodi sorted chronologically (with flexible date/session support)
  const prodiGroups = useMemo(
    () =>
      sortGroupsChronologically(
        groups.filter((g) => normalizeProdiId(g.prodiId) === targetProdiId),
        kocActiveExamDate
      ),
    [groups, targetProdiId, kocActiveExamDate]
  );

  // Base KOC-scoped assignment resolution for this logged-in examiner (before optional Jadwal Jaga filter)
  const baseExaminerAssignment = useMemo(
    () =>
      resolveExaminerAssignedSlots({
        user,
        prodiConfig,
        groups: prodiGroups,
        students,
        examiners,
        plotting,
        examinerSchedules,
        activeGroupId,
      }),
    [
      user,
      prodiConfig,
      prodiGroups,
      students,
      examiners,
      plotting,
      examinerSchedules,
      activeGroupId,
    ]
  );

  const allExaminerPlottedSlots = baseExaminerAssignment.allSlots;

  // All distinct (examDate, sessionNumber) schedules plotted to this examiner
  const examinerScheduleChoices = useMemo(() => {
    const map = new Map<string, { key: string; examDate: string; sessionNumber: number; label: string }>();
    for (const item of allExaminerPlottedSlots) {
      const d = getItemExamDate(item.group, '');
      const s = getItemSessionNumber(item.group, 1);
      const key = `${d}|${s}`;
      if (!map.has(key)) {
        const label = isValidIsoDate(d)
          ? `${formatIndonesianDate(d)} · Sesi ${s}`
          : `Sesi ${s}`;
        map.set(key, { key, examDate: d, sessionNumber: s, label });
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      const dCmp = a.examDate.localeCompare(b.examDate);
      return dCmp !== 0 ? dCmp : a.sessionNumber - b.sessionNumber;
    });
  }, [allExaminerPlottedSlots]);

  const [selectedExaminerScheduleKey, setSelectedExaminerScheduleKey] = useState<string>('');

  const todayIso = getTodayIsoDate();
  const kocLockedBoth = isValidIsoDate(kocActiveExamDate) && kocActiveSession >= 1 && kocActiveSession <= 10;
  const availableExaminerSchedules = useMemo(() => {
    return examinerScheduleChoices.filter((ch) => {
      if (isValidIsoDate(kocActiveExamDate) && ch.examDate !== kocActiveExamDate) {
        return false;
      }
      if (kocActiveSession >= 1 && kocActiveSession <= 10 && ch.sessionNumber !== kocActiveSession) {
        return false;
      }
      return true;
    });
  }, [examinerScheduleChoices, kocActiveExamDate, kocActiveSession]);

  useEffect(() => {
    if (availableExaminerSchedules.length === 0) {
      setSelectedExaminerScheduleKey('');
      return;
    }
    const stillValid = availableExaminerSchedules.some(
      (ch) => ch.key === selectedExaminerScheduleKey
    );
    if (stillValid) return;
    if (activeGroupId) {
      const activeMatch = allExaminerPlottedSlots.find((s) => s.group.id === activeGroupId);
      if (activeMatch) {
        const k = `${getItemExamDate(activeMatch.group, '')}|${getItemSessionNumber(activeMatch.group, 1)}`;
        if (availableExaminerSchedules.some((ch) => ch.key === k)) {
          setSelectedExaminerScheduleKey(k);
          return;
        }
      }
    }
    setSelectedExaminerScheduleKey(availableExaminerSchedules[0].key);
  }, [
    availableExaminerSchedules,
    selectedExaminerScheduleKey,
    activeGroupId,
    allExaminerPlottedSlots,
  ]);

  const effectiveSelectedSchedule = useMemo(() => {
    if (!selectedExaminerScheduleKey) return null;
    return (
      availableExaminerSchedules.find((ch) => ch.key === selectedExaminerScheduleKey) ||
      availableExaminerSchedules[0] ||
      null
    );
  }, [availableExaminerSchedules, selectedExaminerScheduleKey]);

  // Strictly locked station & matching slots for this examiner on active KOC schedule
  const lockedExaminerAssignment = useMemo(
    () =>
      resolveExaminerAssignedSlots({
        user,
        prodiConfig,
        groups: prodiGroups,
        students,
        examiners,
        plotting,
        examinerSchedules,
        activeGroupId,
        selectedSchedule: effectiveSelectedSchedule
          ? {
              examDate: effectiveSelectedSchedule.examDate,
              sessionNumber: effectiveSelectedSchedule.sessionNumber,
            }
          : null,
      }),
    [
      user,
      prodiConfig,
      prodiGroups,
      students,
      examiners,
      plotting,
      examinerSchedules,
      activeGroupId,
      effectiveSelectedSchedule,
    ]
  );

  const activeStation = lockedExaminerAssignment.lockedStation;
  const plottedSlots = lockedExaminerAssignment.lockedSlots;

  // Groups strictly plotted/assigned to this examiner on their locked station
  const availableSessionGroups = useMemo(() => {
    const seen = new Set<string>();
    const list: Group[] = [];
    for (const sl of plottedSlots) {
      if (!seen.has(sl.group.id)) {
        seen.add(sl.group.id);
        list.push(sl.group);
      }
    }
    return list;
  }, [plottedSlots]);

  const [selectedGroupIdOverride, setSelectedGroupIdOverride] = useState<string>('');

  // Derive active group (prioritizing KOC activeGroupId, then group with students, then first available)
  const activeGroup = useMemo(() => {
    if (!activeStation || availableSessionGroups.length === 0) return null;
    if (selectedGroupIdOverride) {
      const found = availableSessionGroups.find((g) => g.id === selectedGroupIdOverride);
      if (found) return found;
    }
    const [slotGroupId] = selectedSlotKey.split('::');
    if (slotGroupId) {
      const bySlotKey = availableSessionGroups.find((g) => g.id === slotGroupId);
      if (bySlotKey) return bySlotKey;
    }
    if (activeGroupId) {
      const byKoc = availableSessionGroups.find((g) => g.id === activeGroupId);
      if (byKoc) return byKoc;
    }
    return (
      availableSessionGroups.find((g) =>
        students.some((s) => s.groupId === g.id && normalizeProdiId(s.prodiId) === targetProdiId)
      ) || availableSessionGroups[0]
    );
  }, [
    activeStation,
    availableSessionGroups,
    selectedGroupIdOverride,
    selectedSlotKey,
    activeGroupId,
    students,
    targetProdiId,
  ]);

  // Keep selectedGroupIdOverride synchronized when KOC updates activeGroupId or schedule changes
  useEffect(() => {
    if (activeGroupId && availableSessionGroups.some((g) => g.id === activeGroupId)) {
      setSelectedGroupIdOverride(activeGroupId);
    } else if (
      selectedGroupIdOverride &&
      !availableSessionGroups.some((g) => g.id === selectedGroupIdOverride)
    ) {
      setSelectedGroupIdOverride('');
    }
  }, [activeGroupId, availableSessionGroups, selectedGroupIdOverride]);

  // Keep App-level selectedSlotKey synced for TimerBanner emergency pause attribution
  useEffect(() => {
    if (!activeGroup || !activeStation) {
      if (selectedSlotKey !== '') {
        onSelectSlotKey('');
      }
      return;
    }
    const nextKey = `${activeGroup.id}::${activeStation.id}`;
    if (nextKey !== selectedSlotKey) {
      onSelectSlotKey(nextKey);
    }
  }, [activeGroup, activeStation, selectedSlotKey, onSelectSlotKey]);

  const activeSlotDate = activeGroup
    ? getItemExamDate(activeGroup, kocActiveExamDate)
    : kocActiveExamDate;
  const activeSlotSession = activeGroup
    ? getItemSessionNumber(activeGroup, kocActiveSession || 1)
    : kocActiveSession;

  // Resolve ALL participants belonging to the matched active group (preserving group integrity even if student examDate was omitted)
  const groupStudents = useMemo(() => {
    if (!activeGroup || !activeStation) return [];
    return students
      .filter(
        (s) =>
          s.groupId === activeGroup.id &&
          normalizeProdiId(s.prodiId) === targetProdiId
      )
      .sort((a, b) => a.orderInGroup - b.orderInGroup);
  }, [students, activeGroup, activeStation, targetProdiId]);

  const currentRotation = Math.max(
    1,
    Number(timer?.currentRotation ?? timer?.rotation ?? 1)
  );
  const rotationAssignments = useMemo(
    () => computeRotationAssignments(prodiConfig, currentRotation, groupStudents),
    [prodiConfig, currentRotation, groupStudents]
  );

  const currentRotationAssignment = useMemo(() => {
    if (!activeStation) return null;
    return (
      rotationAssignments.find(
        (a) => a.slot.type === 'ACTIVE' && a.slot.station?.id === activeStation.id
      ) || null
    );
  }, [rotationAssignments, activeStation]);

  const groupStudentsRotationSig = useMemo(
    () => groupStudents.map((s) => `${s.id}:${s.orderInGroup}`).join('|'),
    [groupStudents]
  );

  // Order Number input (1..N) with Auto-Fill Name & NIM synced to Station + Current Rotation
  const [orderInput, setOrderInput] = useState<string>('1');

  const maxOrderCapacity = useMemo(() => {
    if (groupStudents.length > 0) {
      return Math.max(
        groupStudents.length,
        ...groupStudents.map((s) => s.orderInGroup)
      );
    }
    return prodiConfig.defaultCapacity;
  }, [groupStudents, prodiConfig.defaultCapacity]);

  useEffect(() => {
    if (currentRotationAssignment && groupStudents.length > 0) {
      setOrderInput(String(currentRotationAssignment.participantOrder));
    } else if (groupStudents.length > 0) {
      setOrderInput(String(groupStudents[0].orderInGroup));
    } else {
      setOrderInput('1');
    }
  }, [
    activeGroup?.id,
    activeStation?.id,
    currentRotation,
    groupStudentsRotationSig,
    currentRotationAssignment,
    groupStudents,
  ]);

  const parsedOrderNumber = useMemo(() => {
    const num = Number.parseInt(orderInput, 10);
    if (Number.isNaN(num) || num < 1) return null;
    return num;
  }, [orderInput]);

  const activeStudent = useMemo(() => {
    if (!parsedOrderNumber) return null;
    return groupStudents.find((s) => s.orderInGroup === parsedOrderNumber) || null;
  }, [groupStudents, parsedOrderNumber]);

  const isPreviewMode = !activeGroup || groupStudents.length === 0;
  const liveSubstituteName = activeStation?.liveExaminerName?.trim() || '';
  const liveSubstituteId = activeStation?.liveExaminerId?.trim() || '';
  const liveSubstituteReason = activeStation?.liveExaminerReason?.trim() || '';
  const activeStudentAbsent = isStudentAbsent(activeStudent);

  // Resolve plotted examiner name for the currently opened station & group (used when viewing other stations or shared tablet)
  const stationPlottedExaminerName = useMemo(() => {
    if (!activeStation || !activeGroup) return '';
    const assign = plotting.find(
      (p) =>
        normalizeProdiId(p.prodiId) === targetProdiId &&
        p.groupId === activeGroup.id &&
        p.stationId === activeStation.id
    );
    if (assign) {
      if (assign.examinerId === 'exm-shared-dosen') {
        return assessorName.trim() || 'Dosen Penguji';
      }
      const ex = examiners.find((e) => e.id === assign.examinerId);
      if (ex?.name) return ex.name;
    }
    const sched = examinerSchedules.find(
      (es) =>
        normalizeProdiId(es.prodiId) === targetProdiId &&
        es.stationId === activeStation.id
    );
    if (sched?.examinerName) return sched.examinerName;
    return '';
  }, [
    activeStation,
    activeGroup,
    plotting,
    examiners,
    examinerSchedules,
    targetProdiId,
    assessorName,
  ]);

  const displayedExaminerName =
    liveSubstituteName ||
    stationPlottedExaminerName ||
    (user.isSharedExaminer ? assessorName.trim() || user.name : user.name);

  const activeQuestion = useMemo(() => {
    if (!activeStation) return null;
    return resolveActiveQuestionForStation({
      prodiId: targetProdiId,
      station: activeStation,
      questionBank,
      activeQuestionIds,
      activePackage: kocActivePackage,
    });
  }, [activeStation, targetProdiId, questionBank, activeQuestionIds, kocActivePackage]);

  const activeAspectIds = normalizeActiveAspects(
    activeStation
      ? activeQuestion &&
        Array.isArray(activeQuestion.activeAspects) &&
        activeQuestion.activeAspects.length > 0 &&
        activeQuestion.id !== activeStation.syncedFromQuestionId &&
        !activeStation.manuallyOverridden
        ? activeQuestion.activeAspects
        : activeStation.activeAspects
      : DEFAULT_PREVIEW_ASPECTS
  );
  const effectiveDivisor = getEffectiveStationDivisor(activeAspectIds, prodiConfig.divisor);
  const maxPoints = activeAspectIds.length * 3;
  const lockedCount = Math.max(0, 6 - activeAspectIds.length);

  // Scoped real-time PocketBase listener for ONLY this examiner's active Prodi, Current/Today Date, Session & Station
  const [cloudStationScores, setCloudStationScores] = useState<ScoreRecord[]>([]);
  const candidateListenerDate = activeSlotDate || kocActiveExamDate;
  const listenerExamDate =
    isValidIsoDate(candidateListenerDate) && candidateListenerDate >= todayIso
      ? candidateListenerDate
      : todayIso;

  useEffect(() => {
    if (isPreviewMode || !activeStation?.id) {
      setCloudStationScores([]);
      return;
    }
    const unsub = subscribeExaminerActiveScopeFromPocketBase({
      prodiId: prodiConfig.prodiId,
      examDate: listenerExamDate,
      sessionNumber: activeSlotSession || kocActiveSession,
      stationId: activeStation.id,
      onScores: (incoming) => {
        setCloudStationScores(incoming);
      },
    });
    return () => {
      unsub();
    };
  }, [
    isPreviewMode,
    prodiConfig.prodiId,
    listenerExamDate,
    activeSlotSession,
    kocActiveSession,
    activeStation?.id,
  ]);

  const [dismissedResolvedPauseIds, setDismissedResolvedPauseIds] = useState<string[]>([]);
  const lastSeenKocReplySigRef = useRef<string>('');

  const stationPauseLogs = useMemo(() => {
    const activeStationId = activeStation?.id;
    return (pauseLogs || [])
      .filter((log) => {
        if (normalizeProdiId(log.prodiId) !== targetProdiId) return false;
        if (activeStationId && log.stationId && log.stationId !== '-' && log.stationId !== activeStationId) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        const ta = new Date(b.updatedAt || b.pausedAt).getTime() || 0;
        const tb = new Date(a.updatedAt || a.pausedAt).getTime() || 0;
        return ta - tb;
      });
  }, [pauseLogs, targetProdiId, activeStation?.id]);

  const displayedPauseLog = useMemo(() => {
    const activeLog = stationPauseLogs.find((l) => l.status === 'ACTIVE');
    if (activeLog) return activeLog;
    const now = Date.now();
    return (
      stationPauseLogs.find((l) => {
        if (dismissedResolvedPauseIds.includes(l.id)) return false;
        const hasReply = Boolean(l.kocReply || (Array.isArray(l.replies) && l.replies.length > 0));
        if (!hasReply) return false;
        const resolvedMs = new Date(l.resolvedAt || l.updatedAt || l.pausedAt).getTime() || 0;
        return now - resolvedMs < 15 * 60 * 1000;
      }) || null
    );
  }, [stationPauseLogs, dismissedResolvedPauseIds]);

  useEffect(() => {
    if (!displayedPauseLog) return;
    const replyCount = Array.isArray(displayedPauseLog.replies)
      ? displayedPauseLog.replies.length
      : 0;
    const sig = `${displayedPauseLog.id}|${displayedPauseLog.kocRepliedAt || ''}|${replyCount}`;
    const hasReply = Boolean(displayedPauseLog.kocReply || replyCount > 0);
    if (!hasReply) return;
    if (!lastSeenKocReplySigRef.current) {
      // First load with existing reply — play gentle chime only if replied within last 20 seconds
      const repliedMs = new Date(displayedPauseLog.kocRepliedAt || '').getTime() || 0;
      if (Date.now() - repliedMs < 20000) {
        playOsceBell('SESSION_PREP', false);
      }
      lastSeenKocReplySigRef.current = sig;
      return;
    }
    if (sig !== lastSeenKocReplySigRef.current) {
      lastSeenKocReplySigRef.current = sig;
      playOsceBell('SESSION_PREP', false);
    }
  }, [displayedPauseLog]);

  // Merge server scores with scoped live PocketBase station scores (strictly locked to activeStation ONLY)
  const effectiveScores = useMemo(() => {
    if (!activeStation) return [];
    const byKey = new Map<string, ScoreRecord>();
    for (const sc of scores) {
      if (normalizeProdiId(sc.prodiId) !== targetProdiId) continue;
      if (sc.stationId !== activeStation.id) continue;
      byKey.set(`${sc.prodiId}::${sc.studentId}::${sc.stationId}`, sc);
    }
    for (const sc of cloudStationScores) {
      if (sc.stationId !== activeStation.id) continue;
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
  }, [scores, cloudStationScores, targetProdiId, activeStation]);

  const existingScore = useMemo(() => {
    if (!activeStudent || !activeStation) return undefined;
    return effectiveScores.find(
      (sc) =>
        sc.prodiId === prodiConfig.prodiId &&
        sc.studentId === activeStudent.id &&
        sc.stationId === activeStation.id
    );
  }, [effectiveScores, prodiConfig.prodiId, activeStudent, activeStation]);

  const [aspectScores, setAspectScores] = useState<Record<number, number>>({});
  const [globalRating, setGlobalRating] = useState<GlobalRatingCode | null>(null);
  const [quickTags, setQuickTags] = useState<string[]>([]);
  const [notes, setNotes] = useState('');
  const [questionFeedback, setQuestionFeedback] = useState('');
  const questionFeedbackDirtyRef = useRef(false);
  const lastStationSessionEvalKeyRef = useRef('');
  const [savingQuestionEval, setSavingQuestionEval] = useState(false);
  const [questionEvalNotice, setQuestionEvalNotice] = useState<{
    type: 'ok' | 'err';
    text: string;
  } | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [saveStatus, setSaveStatus] = useState<'idle' | 'saving' | 'saved' | 'offline'>('idle');
  const [offlineScoreQueueCount, setOfflineScoreQueueCount] = useState<number>(
    () => getOfflineQueueState().items.filter((item) => item.type === 'score').length
  );

  interface ScoreSubmitSnapshot {
    prodiId: ProdiConfig['prodiId'];
    student: Student;
    stationId: string;
    stationOrder?: number;
    groupId: string;
    examDate?: string;
    sessionNumber?: number;
    aspectScores: Record<number, number>;
    globalRating: GlobalRatingCode;
    quickTags: string[];
    notes: string;
    questionFeedback: string;
    questionId?: string;
    questionVariant?: string;
    questionTitle?: string;
    assessorName?: string;
  }

  const submittingRef = useRef<boolean>(false);

  const buildOfflineScoreRecord = useCallback(
    (snap: ScoreSubmitSnapshot): ScoreRecord => {
      const calc = calculateStationScore(
        snap.aspectScores,
        activeAspectIds,
        effectiveDivisor,
        prodiConfig.passingGrade
      );
      const effectiveExaminerId = liveSubstituteName
        ? liveSubstituteId || user.id
        : user.id;
      const effectiveExaminerName =
        liveSubstituteName ||
        (user.isSharedExaminer ? (snap.assessorName || '').trim() || user.name : user.name);
      const pbDocId = buildDeterministicScoreDocId({
        prodiId: snap.prodiId,
        examDate: snap.examDate,
        sessionNumber: snap.sessionNumber,
        nim: snap.student.nim,
        studentId: snap.student.id,
        stationOrder: snap.stationOrder,
        stationId: snap.stationId,
      });
      return {
        id: `${snap.prodiId}_${snap.student.id}_${snap.stationId}`,
        pbDocId,
        prodiId: snap.prodiId,
        studentId: snap.student.id,
        studentNim: snap.student.nim,
        stationId: snap.stationId,
        stationOrder: snap.stationOrder,
        groupId: snap.groupId,
        examDate: snap.examDate,
        sessionNumber: snap.sessionNumber,
        examinerId: effectiveExaminerId,
        examinerName: effectiveExaminerName,
        aspectScores: { ...snap.aspectScores },
        totalPoints: calc.totalPoints,
        divisor: effectiveDivisor,
        finalScore: calc.finalScore,
        passedStation: calc.passedStation,
        globalRating: snap.globalRating,
        globalScore: GLOBAL_RATING_WEIGHT[snap.globalRating],
        quickTags: [...snap.quickTags],
        notes: snap.notes.trim(),
        questionFeedback: snap.questionFeedback.trim(),
        questionId: snap.questionId,
        questionVariant: snap.questionVariant,
        questionTitle: snap.questionTitle,
        validated: true,
        validatedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    },
    [
      activeAspectIds,
      effectiveDivisor,
      liveSubstituteId,
      liveSubstituteName,
      prodiConfig.passingGrade,
      user.id,
      user.isSharedExaminer,
      user.name,
    ]
  );

  const persistScoreSnapshot = useCallback(
    async (snap: ScoreSubmitSnapshot, options?: { skipRefresh?: boolean }) => {
      if (submittingRef.current) return;
      submittingRef.current = true;

      const queueKey = `score:${snap.prodiId}:${snap.student.id}:${snap.stationId}`;
      const effectiveExaminerId = liveSubstituteName
        ? liveSubstituteId || user.id
        : user.id;
      const effectiveExaminerName =
        liveSubstituteName ||
        (user.isSharedExaminer ? (snap.assessorName || '').trim() || user.name : user.name);
      const apiBody = {
        prodiId: snap.prodiId,
        studentId: snap.student.id,
        stationId: snap.stationId,
        groupId: snap.groupId,
        aspectScores: snap.aspectScores,
        globalRating: snap.globalRating,
        quickTags: snap.quickTags,
        notes: snap.notes,
        questionFeedback: snap.questionFeedback,
        questionId: snap.questionId,
        questionVariant: snap.questionVariant,
        questionTitle: snap.questionTitle,
        validated: true,
        assessorName: liveSubstituteName
          ? liveSubstituteName
          : user.isSharedExaminer
          ? snap.assessorName
          : undefined,
      };

      setSaveStatus('saving');
      setSaving(true);
      setFeedback(null);

      try {
        const res = await fetch('/api/scores', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(apiBody),
        });
        const data = await res.json();
        if (!res.ok) {
          setFeedback({ type: 'err', text: data.error || 'Gagal menyimpan nilai.' });
          setSaveStatus('idle');
          return;
        }

        const savedRecord: ScoreRecord = {
          ...(data.record as ScoreRecord),
          examDate: (data.record as ScoreRecord).examDate || snap.examDate,
          sessionNumber: (data.record as ScoreRecord).sessionNumber ?? snap.sessionNumber,
          stationOrder: (data.record as ScoreRecord).stationOrder ?? snap.stationOrder,
          studentNim: (data.record as ScoreRecord).studentNim || snap.student.nim,
        };

        // Strictly 1 direct PocketBase write per student per station (deterministic docKey)
        try {
          await upsertSingleScoreToPocketBase(savedRecord, undefined, {
            examDate: savedRecord.examDate,
            sessionNumber: savedRecord.sessionNumber,
            nim: snap.student.nim,
            stationOrder: snap.stationOrder,
          });
          removeOfflineItemByKey(queueKey);
          setSaveStatus('saved');
          setFeedback({
            type: 'ok',
            text: `Nilai ${snap.student.name} (${savedRecord.finalScore} · Global ${snap.globalRating} [${savedRecord.globalScore}]) berhasil divalidasi & disimpan ke PocketBase.`,
          });
        } catch {
          enqueueOfflineItem({
            key: queueKey,
            type: 'score',
            payload: {
              prodiId: snap.prodiId,
              studentId: snap.student.id,
              stationId: snap.stationId,
              groupId: snap.groupId,
              aspectScores: { ...snap.aspectScores },
              globalRating: snap.globalRating,
              quickTags: [...snap.quickTags],
              notes: snap.notes,
              questionFeedback: snap.questionFeedback,
              validated: true,
              examinerId: effectiveExaminerId,
              examinerName: effectiveExaminerName,
              localScoreRecord: savedRecord,
            },
          });
          setSaveStatus('offline');
          setFeedback({
            type: 'ok',
            text: `Nilai ${snap.student.name} tersimpan lokal (antrean offline PocketBase) — otomatis diunggah saat koneksi pulih.`,
          });
        }

        if (!options?.skipRefresh) {
          await onRefreshState();
        }
      } catch {
        const offlineRecord = buildOfflineScoreRecord(snap);
        enqueueOfflineItem({
          key: queueKey,
          type: 'score',
          payload: {
            prodiId: snap.prodiId,
            studentId: snap.student.id,
            stationId: snap.stationId,
            groupId: snap.groupId,
            aspectScores: { ...snap.aspectScores },
            globalRating: snap.globalRating,
            quickTags: [...snap.quickTags],
            notes: snap.notes,
            questionFeedback: snap.questionFeedback,
            validated: true,
            examinerId: effectiveExaminerId,
            examinerName: effectiveExaminerName,
            localScoreRecord: offlineRecord,
          },
        });
        setSaveStatus('offline');
        setFeedback({
          type: 'ok',
          text: `Koneksi ruang ujian terputus — nilai ${snap.student.name} disimpan di antrean lokal (offline) dan akan otomatis diunggah ke PocketBase saat Wi-Fi / LAN kembali.`,
        });
      } finally {
        submittingRef.current = false;
        setSaving(false);
      }
    },
    [
      buildOfflineScoreRecord,
      liveSubstituteId,
      liveSubstituteName,
      onRefreshState,
      token,
      user.id,
      user.isSharedExaminer,
      user.name,
    ]
  );

  // Subscribe to offline queue updates and auto-flush queued scores when connectivity returns
  useEffect(() => {
    const unsub = subscribeOfflineQueue((state) => {
      setOfflineScoreQueueCount(state.items.filter((i) => i.type === 'score').length);
    });

    const handleOnlineFlush = () => {
      const queued = getOfflineQueueState().items.filter((i) => i.type === 'score');
      if (queued.length === 0) return;
      void flushOfflineQueue({
        onFlushScore: async (item) => {
          const p = item.payload;
          let savedRecord = p.localScoreRecord;
          if (token) {
            const res = await fetch('/api/scores', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${token}`,
              },
              body: JSON.stringify({
                prodiId: p.prodiId,
                studentId: p.studentId,
                stationId: p.stationId,
                groupId: p.groupId,
                aspectScores: p.aspectScores,
                globalRating: p.globalRating,
                quickTags: p.quickTags,
                notes: p.notes,
                questionFeedback: p.questionFeedback,
                validated: true,
                assessorName: p.examinerName,
              }),
            });
            if (res.ok) {
              const json = await res.json();
              if (json.record) savedRecord = json.record as ScoreRecord;
            }
          }
          if (savedRecord) {
            await upsertSingleScoreToPocketBase(savedRecord, undefined, {
              examDate: savedRecord.examDate,
              sessionNumber: savedRecord.sessionNumber,
              nim: savedRecord.studentNim,
              stationOrder: savedRecord.stationOrder,
            });
          }
          return true;
        },
      }).then((result) => {
        if (result.flushed > 0) {
          setSaveStatus('saved');
          setFeedback({
            type: 'ok',
            text: `Koneksi kembali terhubung — ${result.flushed} nilai dari antrean lokal berhasil diunggah otomatis ke PocketBase.`,
          });
          void onRefreshState();
        }
      });
    };

    window.addEventListener('online', handleOnlineFlush);
    return () => {
      unsub();
      window.removeEventListener('online', handleOnlineFlush);
    };
  }, [onRefreshState, token]);

  const sessionEvalDate = useMemo(
    () =>
      (activeGroup ? getItemExamDate(activeGroup, '') : '') ||
      (isValidIsoDate(kocActiveExamDate) ? kocActiveExamDate : prodiConfig.examDate) ||
      getTodayIsoDate(),
    [activeGroup, kocActiveExamDate, prodiConfig.examDate]
  );

  const sessionEvalNumber = useMemo(
    () =>
      activeGroup
        ? getItemSessionNumber(activeGroup, kocActiveSession > 0 ? kocActiveSession : 1)
        : kocActiveSession > 0
        ? kocActiveSession
        : 1,
    [activeGroup, kocActiveSession]
  );

  const sessionEvaluationId = useMemo(() => {
    if (!activeStation) return '';
    const safeExaminerKey =
      (user.id || displayedExaminerName || 'penguji')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '')
        .slice(0, 40) || 'penguji';
    return `qeval_${prodiConfig.prodiId}_${activeStation.id}_${sessionEvalDate}_s${sessionEvalNumber}_${safeExaminerKey}`;
  }, [
    activeStation,
    displayedExaminerName,
    prodiConfig.prodiId,
    sessionEvalDate,
    sessionEvalNumber,
    user.id,
  ]);

  const stationSessionEvalKey = activeStation
    ? `${prodiConfig.prodiId}::${activeStation.id}::${sessionEvalDate}::s${sessionEvalNumber}`
    : '';

  const savedSessionEvaluation = useMemo(() => {
    if (!activeStation || !sessionEvaluationId) return undefined;
    return questionEvaluations.find(
      (qe) =>
        qe.id === sessionEvaluationId ||
        (qe.prodiId === prodiConfig.prodiId &&
          qe.stationId === activeStation.id &&
          qe.examDate === sessionEvalDate &&
          (qe.sessionNumber || 1) === sessionEvalNumber &&
          qe.examinerId === user.id &&
          !qe.scoreId)
    );
  }, [
    activeStation,
    prodiConfig.prodiId,
    questionEvaluations,
    sessionEvalDate,
    sessionEvalNumber,
    sessionEvaluationId,
    user.id,
  ]);

  // Preserve questionFeedback across student switches within the same station & session;
  // only reset or hydrate when switching to a different station/date/session (or initial load).
  useEffect(() => {
    if (lastStationSessionEvalKeyRef.current !== stationSessionEvalKey) {
      lastStationSessionEvalKeyRef.current = stationSessionEvalKey;
      questionFeedbackDirtyRef.current = false;
      setQuestionEvalNotice(null);
      setQuestionFeedback(savedSessionEvaluation?.feedback ?? '');
      return;
    }
    if (!questionFeedbackDirtyRef.current && !questionFeedback.trim() && savedSessionEvaluation?.feedback) {
      setQuestionFeedback(savedSessionEvaluation.feedback);
    }
  }, [stationSessionEvalKey, savedSessionEvaluation?.feedback, questionFeedback]);

  useEffect(() => {
    setFeedback(null);
    setSaveStatus(existingScore?.validated ? 'saved' : 'idle');
    if (existingScore) {
      setAspectScores({ ...existingScore.aspectScores });
      setGlobalRating(existingScore.globalRating ?? null);
      setQuickTags([...existingScore.quickTags]);
      setNotes(existingScore.notes);
    } else {
      setAspectScores({});
      setGlobalRating(null);
      setQuickTags([]);
      setNotes('');
    }
  }, [existingScore, activeStudent?.id, activeStation?.id, parsedOrderNumber]);

  const allActiveScored = activeAspectIds.every(
    (id) => aspectScores[id] !== undefined && aspectScores[id] !== null
  );

  const previewCalc = calculateStationScore(
    aspectScores,
    activeAspectIds,
    effectiveDivisor,
    prodiConfig.passingGrade
  );

  const numericGlobalScore = globalRating ? GLOBAL_RATING_WEIGHT[globalRating] : null;

  const toggleQuickTag = (tag: string) => {
    setQuickTags((prev) =>
      prev.includes(tag) ? prev.filter((t) => t !== tag) : [...prev, tag]
    );
  };

  const saveQuestionEvaluation = async (options?: {
    isAutoSave?: boolean;
    skipRefresh?: boolean;
  }) => {
    const cleanText = questionFeedback.trim();
    if (!activeStation || !cleanText) {
      if (!options?.isAutoSave) {
        setQuestionEvalNotice({
          type: 'err',
          text: 'Tuliskan catatan/saran perbaikan soal terlebih dahulu sebelum menyimpan.',
        });
      }
      return false;
    }

    const resolvedExamDate =
      (activeGroup ? getItemExamDate(activeGroup, '') : '') ||
      (activeStudent ? getItemExamDate(activeStudent, '') : '') ||
      (isValidIsoDate(kocActiveExamDate) ? kocActiveExamDate : prodiConfig.examDate) ||
      getTodayIsoDate();
    const resolvedSessionNumber = activeGroup
      ? getItemSessionNumber(activeGroup, kocActiveSession > 0 ? kocActiveSession : 1)
      : kocActiveSession > 0
      ? kocActiveSession
      : 1;
    const resolvedQuestionTitle = activeQuestion
      ? extractExamTitleFromQuestion(activeQuestion) || activeQuestion.scenario.slice(0, 160)
      : activeStation.detectedExamTitle || activeStation.name;

    setSavingQuestionEval(true);
    if (!options?.isAutoSave) {
      setQuestionEvalNotice(null);
    }
    try {
      const res = await fetch('/api/question-evaluations', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          evaluationId: sessionEvaluationId || undefined,
          prodiId: prodiConfig.prodiId,
          stationId: activeStation.id,
          questionId: activeQuestion?.id || activeStation.syncedFromQuestionId || undefined,
          questionCode:
            activeQuestion?.variantLabel || activeStation.syncedQuestionLabel || undefined,
          questionVariant:
            activeQuestion?.variantLabel || activeStation.syncedQuestionLabel || undefined,
          questionTitle: resolvedQuestionTitle,
          examDate: resolvedExamDate,
          sessionNumber: resolvedSessionNumber,
          groupId: activeGroup?.id,
          studentId: activeStudent?.id,
          studentNim: activeStudent?.nim,
          studentName: activeStudent?.name,
          examinerName: displayedExaminerName,
          feedback: cleanText,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setQuestionEvalNotice({
          type: 'err',
          text: data.error || 'Gagal menyimpan catatan evaluasi soal.',
        });
        return false;
      }

      if (data.evaluation) {
        try {
          await upsertQuestionEvaluationToPocketBase(data.evaluation);
        } catch {
          // PocketBase sync is best-effort if server offline/unmigrated
        }
      }

      questionFeedbackDirtyRef.current = true;
      setQuestionEvalNotice({
        type: 'ok',
        text: options?.isAutoSave
          ? 'Catatan evaluasi soal ikut tersimpan otomatis ke Laporan Evaluasi Soal KOC & PocketBase.'
          : 'Catatan evaluasi & saran perbaikan soal tersimpan untuk Laporan Evaluasi Soal KOC.',
      });
      if (!options?.skipRefresh) {
        await onRefreshState();
      }
      return true;
    } catch {
      setQuestionEvalNotice({
        type: 'err',
        text: options?.isAutoSave
          ? 'Catatan evaluasi soal gagal tersimpan otomatis (cek koneksi). Tekan "Simpan Evaluasi Soal" untuk mencoba lagi.'
          : 'Gagal terhubung ke server saat menyimpan evaluasi soal.',
      });
      return false;
    } finally {
      setSavingQuestionEval(false);
    }
  };

  const handleSaveStandaloneQuestionEvaluation = async () => {
    await saveQuestionEvaluation({ isAutoSave: false, skipRefresh: false });
  };

  const handleSubmitScore = async () => {
    if (submittingRef.current || saving) return;
    if (isPreviewMode) {
      setFeedback({
        type: 'err',
        text: 'Mode pratinjau aktif: penyimpanan nilai resmi terbuka setelah Admin/KOC menyelesaikan plotting stase dan peserta.',
      });
      return;
    }
    if (!activeStudent) {
      setFeedback({
        type: 'err',
        text: `Nomor urut peserta #${orderInput || '-'} tidak ditemukan pada ${activeGroup?.name}. Pilih nomor urut 1–${groupStudents.length}.`,
      });
      return;
    }
    if (isStudentAbsent(activeStudent)) {
      setFeedback({
        type: 'err',
        text: `Peserta ${activeStudent.name} (${activeStudent.nim}) berstatus TIDAK HADIR (${activeStudent.attendanceStatus}) — penilaian dinonaktifkan.`,
      });
      return;
    }
    if (!activeStation || !activeGroup) return;

    if (!allActiveScored) {
      setFeedback({
        type: 'err',
        text: `Mohon beri skor (0–3) untuk seluruh ${activeAspectIds.length} aspek aktif sebelum mengirim nilai.`,
      });
      return;
    }
    if (!globalRating) {
      setFeedback({
        type: 'err',
        text: 'Mohon pilih salah satu predikat Global Rating Scale (S, L, B, atau TL) sebelum memvalidasi & mengirim nilai.',
      });
      return;
    }

    const resolvedExamDate =
      getItemExamDate(activeGroup, '') ||
      getItemExamDate(activeStudent, '') ||
      (isValidIsoDate(kocActiveExamDate) ? kocActiveExamDate : prodiConfig.examDate);
    const resolvedSessionNumber = getItemSessionNumber(
      activeGroup,
      getItemSessionNumber(activeStudent, kocActiveSession > 0 ? kocActiveSession : 1)
    );

    const resolvedQuestionTitle = activeQuestion
      ? extractExamTitleFromQuestion(activeQuestion) || activeQuestion.scenario.slice(0, 160)
      : activeStation.detectedExamTitle || activeStation.name;

    const hasQuestionEvalText = questionFeedback.trim().length > 0;
    const scoreSnapshot: ScoreSubmitSnapshot = {
      prodiId: prodiConfig.prodiId,
      student: activeStudent,
      stationId: activeStation.id,
      stationOrder: activeStation.order,
      groupId: activeGroup.id,
      examDate: resolvedExamDate || undefined,
      sessionNumber: resolvedSessionNumber,
      aspectScores: { ...aspectScores },
      globalRating,
      quickTags: [...quickTags],
      notes,
      // Session-level question feedback is auto-saved cleanly to questionEvaluations via saveQuestionEvaluation
      questionFeedback: '',
      questionId: activeQuestion?.id || activeStation.syncedFromQuestionId || undefined,
      questionVariant:
        activeQuestion?.variantLabel || activeStation.syncedQuestionLabel || undefined,
      questionTitle: resolvedQuestionTitle,
      assessorName: user.isSharedExaminer ? assessorName : undefined,
    };

    if (hasQuestionEvalText) {
      await Promise.all([
        persistScoreSnapshot(scoreSnapshot, { skipRefresh: true }),
        saveQuestionEvaluation({ isAutoSave: true, skipRefresh: true }),
      ]);
      await onRefreshState();
    } else {
      await persistScoreSnapshot(scoreSnapshot);
    }
  };

  const activeScheduleParts: string[] = [];
  if (isValidIsoDate(kocActiveExamDate)) {
    activeScheduleParts.push(formatIndonesianDate(kocActiveExamDate));
  }
  if (kocActiveSession >= 1 && kocActiveSession <= 10) {
    activeScheduleParts.push(`Sesi ${kocActiveSession}`);
  }
  if (kocActivePackage === 'pre') {
    activeScheduleParts.push('Pre Istirahat (Paket A)');
  } else if (kocActivePackage === 'post') {
    activeScheduleParts.push('Post Istirahat (Paket B)');
  }
  const activeScheduleSummary =
    activeScheduleParts.length > 0 ? activeScheduleParts.join(' · ') : 'Semua Jadwal & Sesi';

  const previewBannerText =
    !activeGroup
      ? allExaminerPlottedSlots.length > 0 && activeScheduleParts.length > 0
        ? `Tidak ada kelompok tugas pada ${activeScheduleSummary} — mode pratinjau lembar penilaian aktif.`
        : 'Belum ada kelompok peserta pada jadwal aktif KOC — mode pratinjau lembar penilaian aktif.'
      : groupStudents.length === 0
      ? `Kelompok ${activeGroup.name} belum memiliki daftar peserta — mode pratinjau lembar penilaian aktif.`
      : null;

  const activeKocGroup = activeGroupId
    ? prodiGroups.find((g) => g.id === activeGroupId) || null
    : null;

  const quickNumbers = Array.from({ length: maxOrderCapacity }, (_, i) => i + 1);

  if (!activeStation) {
    return (
      <div className="space-y-5">
        <div className="bg-white border border-slate-200 rounded-xl p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-xs font-semibold text-teal-800">
                  Bilik Dosen Penguji · {prodiConfig.name}
                </span>
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-[11px] font-semibold text-teal-900">
                  <Calendar className="w-3 h-3" />
                  <span>Jadwal Aktif KOC: {activeScheduleSummary}</span>
                </span>
              </div>
              <h2 className="text-lg font-bold text-slate-900">
                Penguji: {user.name} ({user.username})
              </h2>
            </div>

            <div className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl border border-slate-200 bg-slate-50 text-xs font-bold text-slate-700">
              <Lock className="w-3.5 h-3.5 text-slate-500 shrink-0" />
              <span>Akses Stase Terkunci</span>
            </div>
          </div>

          <div
            role="status"
            className="p-5 rounded-xl border border-amber-300 bg-amber-50 text-amber-950 flex items-start gap-3"
          >
            <Info className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <div className="text-sm font-bold">
                Akun Anda tidak memiliki jadwal menguji pada sesi aktif ini. Silakan hubungi KOC
                jika terdapat perubahan plotting.
              </div>
              <div className="text-xs text-amber-900">
                Bilik stase, skenario soal, rubrik penilaian, dan riwayat nilai hanya terbuka secara
                otomatis pada stase yang di-plotting KOC untuk akun Anda pada jadwal aktif ({activeScheduleSummary}).
              </div>
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Compact Informative Banner when waiting for group or student list on locked station */}
      {previewBannerText && (
        <div
          role="status"
          className="px-4 py-3 rounded-xl border border-amber-300 bg-amber-50 text-amber-950 text-sm flex items-center gap-2.5"
        >
          <Info className="w-4 h-4 text-amber-700 shrink-0" />
          <span className="font-medium">{previewBannerText}</span>
        </div>
      )}

      {/* Real-Time Pause Status & KOC Reply Panel for Examiner Tablet */}
      {displayedPauseLog && (
        <div
          role="status"
          className={`rounded-xl border p-4 sm:p-5 space-y-3 shadow-xs ${
            displayedPauseLog.status === 'ACTIVE'
              ? 'bg-red-50 border-red-300 text-red-950'
              : 'bg-emerald-50 border-emerald-300 text-emerald-950'
          }`}
        >
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="flex items-start gap-2.5">
              {displayedPauseLog.status === 'ACTIVE' ? (
                <AlertTriangle className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-5 h-5 text-emerald-700 shrink-0 mt-0.5" />
              )}
              <div className="space-y-0.5">
                <div className="text-sm font-bold">
                  {displayedPauseLog.status === 'ACTIVE'
                    ? 'Status Pause Aktif · Notifikasi Telah Terkirim ke KOC'
                    : 'Ujian Dilanjutkan oleh KOC'}
                </div>
                <div className="text-xs opacity-90">
                  Alasan Anda: <span className="font-semibold">&ldquo;{displayedPauseLog.reason}&rdquo;</span>
                  {' · '}
                  <span className="font-mono-tabular">
                    {new Date(displayedPauseLog.pausedAt).toLocaleTimeString('id-ID', {
                      hour: '2-digit',
                      minute: '2-digit',
                      second: '2-digit',
                    })}
                  </span>
                </div>
              </div>
            </div>

            {displayedPauseLog.status === 'RESOLVED' && (
              <button
                type="button"
                onClick={() =>
                  setDismissedResolvedPauseIds((prev) => [...prev, displayedPauseLog.id])
                }
                className="p-1.5 rounded-lg text-emerald-800 hover:bg-emerald-100 cursor-pointer"
                aria-label="Tutup pemberitahuan balasan KOC"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <div
            className={`rounded-xl border p-3.5 space-y-2 ${
              displayedPauseLog.status === 'ACTIVE'
                ? 'bg-white/90 border-red-200'
                : 'bg-white/90 border-emerald-200'
            }`}
          >
            <div className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-slate-700">
              <MessageSquare className="w-3.5 h-3.5 text-teal-700" />
              <span>Balasan &amp; Instruksi Real-Time KOC</span>
            </div>
            {Array.isArray(displayedPauseLog.replies) && displayedPauseLog.replies.length > 0 ? (
              <div className="space-y-2">
                {displayedPauseLog.replies.map((rep) => (
                  <div
                    key={rep.id}
                    className="rounded-lg bg-teal-50 border border-teal-200 px-3 py-2 text-sm text-teal-950"
                  >
                    <div className="text-xs font-bold text-teal-900 flex items-center justify-between gap-2">
                      <span>{rep.senderName}</span>
                      <span className="font-mono-tabular text-[11px] font-medium text-teal-700">
                        {new Date(rep.createdAt).toLocaleTimeString('id-ID', {
                          hour: '2-digit',
                          minute: '2-digit',
                          second: '2-digit',
                        })}
                      </span>
                    </div>
                    <p className="mt-1 font-medium">{rep.message}</p>
                  </div>
                ))}
              </div>
            ) : displayedPauseLog.kocReply ? (
              <div className="rounded-lg bg-teal-50 border border-teal-200 px-3 py-2 text-sm text-teal-950">
                <div className="text-xs font-bold text-teal-900">
                  {displayedPauseLog.kocReplyBy || 'Admin / KOC'}
                </div>
                <p className="mt-1 font-medium">{displayedPauseLog.kocReply}</p>
              </div>
            ) : (
              <p className="text-xs text-slate-600 italic">
                Menunggu instruksi atau balasan dari Koordinator OSCE (KOC)...
              </p>
            )}
          </div>
        </div>
      )}

      {/* Locked Station & Assigned Group Header (Strictly Plotted Assignments Only) */}
      <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-xs font-semibold text-teal-800">
                Bilik Stase · {prodiConfig.name}
              </span>
              {activeScheduleParts.length > 0 && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-[11px] font-semibold text-teal-900">
                  <Calendar className="w-3 h-3" />
                  <span>Jadwal Aktif KOC: {activeScheduleSummary}</span>
                </span>
              )}
              {!isPreviewMode && (
                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 text-[11px] font-semibold text-slate-800 font-mono-tabular">
                  <span>
                    Rotasi R{currentRotation}/{prodiConfig.totalRotations}
                    {timer?.phase && timer.phase !== 'IDLE' ? ` · ${timer.phase}` : ''}
                  </span>
                </span>
              )}
              {!isPreviewMode && (
                <span
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] font-semibold ${
                    saveStatus === 'offline' || offlineScoreQueueCount > 0
                      ? 'bg-amber-50 border-amber-300 text-amber-900'
                      : saveStatus === 'saved'
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                      : saveStatus === 'saving'
                      ? 'bg-sky-50 border-sky-200 text-sky-800'
                      : 'bg-slate-50 border-slate-200 text-slate-600'
                  }`}
                >
                  {saveStatus === 'offline' || offlineScoreQueueCount > 0 ? (
                    <>
                      <CloudOff className="w-3 h-3" />
                      <span>
                        Antrean Offline ({Math.max(1, offlineScoreQueueCount)}) · Auto-unggah saat online
                      </span>
                    </>
                  ) : saveStatus === 'saving' ? (
                    <>
                      <Cloud className="w-3 h-3 animate-pulse" />
                      <span>Menyimpan ke Cloud...</span>
                    </>
                  ) : saveStatus === 'saved' ? (
                    <>
                      <Cloud className="w-3 h-3" />
                      <span>Tersimpan di Cloud</span>
                    </>
                  ) : (
                    <>
                      <Cloud className="w-3 h-3" />
                      <span>Simpan Langsung &amp; Cache Offline Aktif</span>
                    </>
                  )}
                </span>
              )}
            </div>
            <h2 className="text-lg font-bold text-slate-900">
              {`Stase ${activeStation.order}: ${activeStation.name}`}
            </h2>
            <p className="text-xs text-slate-500">
              {activeGroup
                ? `Kelompok Aktif: ${activeGroup.name} · ${activeGroup.daySession} (${groupStudents.length} peserta)${
                    activeGroup.id === activeGroupId ? ' · Aktif KOC' : ''
                  }`
                : activeKocGroup
                ? `Kelompok Aktif KOC: ${activeKocGroup.name} · Menunggu daftar peserta`
                : 'Kelompok / Sesi: Menunggu penugasan dari Admin/KOC'}
            </p>
            <div className="flex flex-wrap items-center gap-2 pt-0.5">
              <span
                className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md border text-xs font-semibold ${
                  liveSubstituteName
                    ? 'bg-amber-50 border-amber-300 text-amber-950'
                    : 'bg-slate-50 border-slate-200 text-slate-700'
                }`}
              >
                <UserCheck className="w-3.5 h-3.5 text-teal-700 shrink-0" />
                <span>Penguji Aktif: {displayedExaminerName}</span>
                {liveSubstituteName && (
                  <span className="ml-1 px-1.5 py-0.2 rounded bg-amber-200/80 text-amber-950 text-[10px] font-bold">
                    Pengganti Live
                  </span>
                )}
              </span>
              {liveSubstituteName && liveSubstituteReason && (
                <span className="text-[11px] text-amber-800">({liveSubstituteReason})</span>
              )}
            </div>
          </div>

          <div className="flex flex-col sm:flex-row sm:items-end gap-3 flex-wrap">
            {/* Read-Only Station Lock Indicator (No Station Switcher Dropdown) */}
            <div className="inline-flex items-center gap-1.5 min-h-11 px-3 py-2 rounded-xl border border-teal-200 bg-teal-50/70 text-xs font-bold text-teal-950">
              <Lock className="w-3.5 h-3.5 text-teal-700 shrink-0" />
              <span>Stase Terkunci ({prodiConfig.shortName})</span>
            </div>

            {/* Jadwal Jaga filter when examiner is plotted on > 1 Date/Session */}
            {!kocLockedBoth && availableExaminerSchedules.length > 1 && (
              <div>
                <label className="block text-[11px] font-semibold text-slate-500 mb-1">
                  Jadwal Jaga (Tanggal &amp; Sesi)
                </label>
                <select
                  value={selectedExaminerScheduleKey}
                  onChange={(e) => setSelectedExaminerScheduleKey(e.target.value)}
                  className="min-h-11 px-3 py-2 rounded-xl border border-teal-300 bg-teal-50/70 text-xs font-bold text-teal-950"
                >
                  {availableExaminerSchedules.map((ch) => (
                    <option key={ch.key} value={ch.key}>
                      {ch.label}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* Group switcher when > 1 group matches KOC schedule on this locked station */}
            {availableSessionGroups.length > 1 && (
              <div>
                <label className="block text-[11px] font-semibold text-slate-500 mb-1">
                  Kelompok Jadwal Aktif
                </label>
                <select
                  value={activeGroup?.id || ''}
                  onChange={(e) => setSelectedGroupIdOverride(e.target.value)}
                  className="min-h-11 px-3 py-2 rounded-xl border border-slate-300 bg-white text-xs font-bold text-slate-900"
                >
                  {availableSessionGroups.map((grp) => (
                    <option key={grp.id} value={grp.id}>
                      {grp.name} · {grp.daySession}
                      {grp.id === activeGroupId ? ' (Aktif KOC)' : ''}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {user.isSharedExaminer && (
              <div className="sm:w-64">
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Nama Penguji di Bilik
                </label>
                <input
                  type="text"
                  value={assessorName}
                  onChange={(e) => onAssessorNameChange(e.target.value)}
                  placeholder="mis. dr. Budi Santoso, Sp.Rad"
                  className="w-full min-h-10 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
                />
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Main Tablet Split: Left = Full-Height Sticky Question Card | Right = Order Input + Scoring Form */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
        {/* Left: Kartu Soal Stase (Full-Height Sticky Skenario, Tugas & Panduan Aspek) */}
        {(() => {
          const displayStationOrder = activeStation.order;
          const displayStationName = activeStation.name;

          const fallbackPreview = buildSamplePreviewQuestion(
            displayStationOrder,
            displayStationName
          );
          const isOfficialQuestion = Boolean(activeQuestion);
          const displayScenario = activeQuestion
            ? activeQuestion.scenario
            : fallbackPreview.scenario;
          const displayTasks = activeQuestion
            ? activeQuestion.tasks
            : fallbackPreview.tasks;
          const activeAspectDetails = activeAspectIds
            .map((id) => ASSESSMENT_ASPECTS.find((a) => a.id === id))
            .filter((a): a is (typeof ASSESSMENT_ASPECTS)[number] => Boolean(a));

          return (
            <aside className="lg:col-span-4 bg-white border border-slate-200 rounded-xl p-5 flex flex-col justify-between gap-5 lg:min-h-[calc(100vh-140px)] lg:sticky lg:top-20">
              <div className="space-y-4">
                {/* Header Soal */}
                <div className="pb-4 border-b border-slate-200 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border border-teal-200 bg-teal-50 text-teal-900 text-xs font-bold max-w-full">
                      <BookOpen className="w-3.5 h-3.5 text-teal-700 shrink-0" />
                      <span className="truncate">
                        STASE {displayStationOrder} • {displayStationName}
                      </span>
                    </div>

                    <span
                      className={`px-2.5 py-1 rounded-md border text-xs font-bold shrink-0 ${
                        isOfficialQuestion
                          ? 'border-emerald-200 bg-emerald-50 text-emerald-800'
                          : 'border-amber-200 bg-amber-50 text-amber-800'
                      }`}
                    >
                      {activeQuestion
                        ? `${activeQuestion.variantLabel}${
                            kocActivePackage === 'pre'
                              ? ' · Pre Istirahat'
                              : kocActivePackage === 'post'
                              ? ' · Post Istirahat'
                              : ''
                          }`
                        : 'Mode Pratinjau'}
                    </span>
                  </div>

                  {!isOfficialQuestion && (
                    <div className="text-xs font-medium text-amber-800">
                      Pratinjau Format Soal — Belum ada soal di Bank Soal untuk stase ini
                    </div>
                  )}
                </div>

                {/* Blok SKENARIO KLINIS */}
                <div className="space-y-2">
                  <div className="text-xs font-bold text-slate-700 uppercase tracking-wide">
                    Skenario Klinis
                  </div>
                  <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800 leading-relaxed whitespace-pre-line">
                    {displayScenario || 'Belum ada narasi skenario.'}
                  </div>
                </div>

                {/* Blok TUGAS PESERTA */}
                <div className="space-y-2">
                  <div className="text-xs font-bold text-slate-700 uppercase tracking-wide">
                    Tugas Peserta
                  </div>
                  {displayTasks.length === 0 ? (
                    <p className="text-xs text-slate-500">Tidak ada daftar tugas tertulis.</p>
                  ) : (
                    <ol className="space-y-2 text-sm text-slate-800">
                      {displayTasks.map((task, idx) => (
                        <li
                          key={idx}
                          className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-white leading-relaxed"
                        >
                          <span className="font-mono-tabular text-xs font-bold w-6 h-6 rounded-md bg-teal-50 border border-teal-200 text-teal-800 flex items-center justify-center shrink-0 mt-0.5">
                            {idx + 1}
                          </span>
                          <span className="flex-1">{task}</span>
                        </li>
                      ))}
                    </ol>
                  )}
                </div>
              </div>

              {/* Blok Ringkasan Aspek Uji Stase (Panduan Penguji) */}
              <div className="pt-4 border-t border-slate-200 space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-bold text-slate-700 uppercase tracking-wide">
                    <ClipboardList className="w-4 h-4 text-teal-700 shrink-0" />
                    <span>Ringkasan {activeAspectIds.length} Aspek Uji Stase</span>
                  </div>
                  <span className="text-xs text-slate-500 font-medium">Panduan Penguji</span>
                </div>

                <div className="space-y-1.5">
                  {activeAspectDetails.map((aspect) => {
                    const scoredVal = aspectScores[aspect.id];
                    const hasScore = scoredVal !== undefined && scoredVal !== null;
                    return (
                      <div
                        key={aspect.id}
                        className="px-3 py-2 rounded-lg border border-slate-200 bg-slate-50/80 flex items-center justify-between gap-2 text-xs"
                      >
                        <div className="flex items-center gap-2 min-w-0">
                          <span className="font-mono-tabular font-bold text-teal-800 shrink-0">
                            {aspect.id}.
                          </span>
                          <span className="font-medium text-slate-800 truncate" title={aspect.title}>
                            {aspect.title}
                          </span>
                        </div>
                        <span
                          className={`font-mono-tabular font-bold shrink-0 ${
                            hasScore ? 'text-teal-800' : 'text-slate-400'
                          }`}
                        >
                          {hasScore ? `Skor ${scoredVal}` : '0–3'}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            </aside>
          );
        })()}

        {/* Right: Participant Order Input + Auto-Fill + 6-Aspect Rubric + Global Rating + Feedback */}
        <div className="lg:col-span-8 bg-white border border-slate-200 rounded-xl p-5 space-y-5">
          {/* Top Card: Input Nomor Urut Peserta + Auto-Fill Nama & NIM */}
          <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 space-y-3">
            <div className="flex flex-col md:flex-row md:items-center gap-4">
              {/* Order Number Input */}
              <div className="md:w-48 shrink-0">
                <label className="block text-xs font-bold text-slate-700 mb-1">
                  Nomor Urut Peserta / Pasien
                </label>
                <div className="flex items-center gap-2">
                  <input
                    type="number"
                    min={1}
                    max={Math.max(maxOrderCapacity, 50)}
                    value={orderInput}
                    onChange={(e) => setOrderInput(e.target.value)}
                    placeholder="1"
                    className="w-full min-h-12 px-3.5 py-2 rounded-xl border border-slate-300 bg-white font-mono-tabular text-lg font-bold text-slate-900 text-center focus:outline-none focus:ring-2 focus:ring-teal-600"
                  />
                </div>
              </div>

              {/* Auto-Fill Nama Lengkap & NIM */}
              <div className="flex-1 min-w-0 bg-white border border-slate-200 rounded-xl p-3.5 flex items-center justify-between gap-3">
                <div className="flex items-center gap-3 min-w-0">
                  <div className="w-11 h-11 rounded-xl bg-teal-50 border border-teal-200 text-teal-800 flex items-center justify-center shrink-0">
                    <User className="w-5 h-5" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-semibold text-slate-500">
                        Identitas Peserta Teruji (Auto-Fill)
                      </span>
                      {!isPreviewMode && currentRotationAssignment && (
                        <span className="px-2 py-0.5 rounded bg-teal-50 border border-teal-200 text-[10px] font-bold text-teal-800 font-mono-tabular">
                          Rotasi R{currentRotation} · Urut #{currentRotationAssignment.participantOrder}
                        </span>
                      )}
                      {!isPreviewMode &&
                        currentRotationAssignment &&
                        parsedOrderNumber !== currentRotationAssignment.participantOrder && (
                          <button
                            type="button"
                            onClick={() =>
                              setOrderInput(String(currentRotationAssignment.participantOrder))
                            }
                            className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 border border-amber-300 text-[10px] font-bold text-amber-900 hover:bg-amber-100 cursor-pointer"
                          >
                            <RotateCcw className="w-2.5 h-2.5" />
                            <span>
                              Kembali ke R{currentRotation} (#{currentRotationAssignment.participantOrder})
                            </span>
                          </button>
                        )}
                    </div>
                    {groupStudents.length === 0 ? (
                      <>
                        <div className="text-base font-bold text-slate-900 truncate">
                          Simulasi Peserta Pratinjau #{parsedOrderNumber || 1}
                        </div>
                        <div className="text-xs font-mono-tabular text-slate-500">
                          NIM: MODE PRATINJAU · {activeGroup ? activeGroup.name : 'Menunggu Kelompok'}
                        </div>
                      </>
                    ) : activeStudent ? (
                      <>
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-base font-bold text-slate-900 truncate">
                            {activeStudent.name}
                          </span>
                          {activeStudentAbsent && (
                            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-rose-600 text-white text-[11px] font-bold tracking-wide shrink-0">
                              <UserMinus className="w-3 h-3" />
                              <span>TIDAK HADIR</span>
                            </span>
                          )}
                        </div>
                        <div className="text-xs font-mono-tabular text-slate-600 flex flex-wrap items-center gap-x-2">
                          <span>NIM: {activeStudent.nim}</span>
                          {activeStudent.kelas && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span>{activeStudent.kelas}</span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span>No. Urut #{activeStudent.orderInGroup}</span>
                          <span aria-hidden="true">·</span>
                          <span>{activeGroup?.name}</span>
                        </div>
                        {activeStudentAbsent && (
                          <div className="mt-2 px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-xs font-semibold text-rose-900 flex items-center gap-2">
                            <UserMinus className="w-4 h-4 text-rose-700 shrink-0" />
                            <span>
                              Peserta ditandai <strong>TIDAK HADIR</strong> ({activeStudent.attendanceStatus}
                              {activeStudent.attendanceNote ? ` — ${activeStudent.attendanceNote}` : ''}). Penilaian untuk nomor urut ini dinonaktifkan.
                            </span>
                          </div>
                        )}
                      </>
                    ) : (
                      <>
                        <div className="text-sm font-bold text-red-700">
                          Nomor Urut #{orderInput || '-'} Tidak Terisi
                        </div>
                        <div className="text-xs text-slate-500">
                          Kelompok ini memiliki {groupStudents.length} peserta (nomor urut 1–
                          {groupStudents.length}).
                        </div>
                      </>
                    )}
                  </div>
                </div>

                {existingScore && (
                  <div className="text-right shrink-0">
                    <div
                      className={`text-xs font-bold ${
                        existingScore.validated ? 'text-emerald-700' : 'text-amber-700'
                      }`}
                    >
                      {existingScore.validated ? 'Tervalidasi' : 'Tersimpan'}
                    </div>
                    <div className="font-mono-tabular text-sm font-bold text-slate-900">
                      {existingScore.finalScore}
                      {existingScore.globalRating ? ` · ${existingScore.globalRating}` : ''}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Quick Number Tap Buttons (1..N) */}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <span className="text-xs font-semibold text-slate-500 mr-1">Pilih Cepat:</span>
              {quickNumbers.map((num) => {
                const stu = groupStudents.find((s) => s.orderInGroup === num);
                const absent = isStudentAbsent(stu);
                const sc =
                  stu && activeStation
                    ? effectiveScores.find(
                        (x) =>
                          x.prodiId === prodiConfig.prodiId &&
                          x.studentId === stu.id &&
                          x.stationId === activeStation.id
                      )
                    : undefined;
                const isSelected = parsedOrderNumber === num;

                return (
                  <button
                    key={num}
                    type="button"
                    onClick={() => setOrderInput(String(num))}
                    title={
                      absent && stu
                        ? `${stu.name} — TIDAK HADIR (${getAttendanceShortLabel(stu.attendanceStatus)})`
                        : stu
                        ? `${stu.name} (${stu.nim})`
                        : `Nomor Urut #${num}`
                    }
                    className={`min-h-11 min-w-11 px-3 rounded-xl border font-mono-tabular text-sm font-bold inline-flex items-center justify-center gap-1 transition-colors cursor-pointer ${
                      isSelected
                        ? absent
                          ? 'border-rose-700 bg-rose-700 text-white'
                          : 'border-teal-700 bg-teal-700 text-white'
                        : absent
                        ? 'border-rose-300 bg-rose-50 text-rose-800 hover:bg-rose-100'
                        : sc?.validated
                        ? 'border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-100'
                        : sc
                        ? 'border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-100'
                        : 'border-slate-300 bg-white text-slate-800 hover:bg-slate-100'
                    }`}
                  >
                    <span>{num}</span>
                    {absent && (
                      <span className="text-[10px] font-bold tracking-tight uppercase opacity-90">
                        TH
                      </span>
                    )}
                    {!absent && sc?.validated && !isSelected && (
                      <CheckCircle2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Live Station Score Box Header */}
          <div className="pb-4 border-b border-slate-200 flex flex-wrap items-center justify-between gap-4">
            <div>
              <div className="text-sm font-bold text-slate-900">
                Rubrik Penilaian Kompetensi (Actual Mark)
              </div>
              <div className="text-xs text-slate-500">
                {activeAspectIds.length} Aspek Aktif · {lockedCount} Aspek Terkunci · Pembagi /
                {effectiveDivisor} · PG {prodiConfig.passingGrade}
              </div>
            </div>

            <div className="flex items-center gap-4 bg-slate-50 border border-slate-200 rounded-xl px-4 py-2.5">
              <div>
                <div className="text-xs text-slate-500">Total Poin</div>
                <div className="font-mono-tabular text-lg font-bold text-slate-900">
                  {previewCalc.totalPoints} / {maxPoints}
                </div>
              </div>
              <div className="h-8 w-px bg-slate-200" />
              <div>
                <div className="text-xs text-slate-500">Nilai (/{effectiveDivisor})</div>
                <div className="font-mono-tabular text-lg font-bold text-slate-900">
                  {allActiveScored ? previewCalc.finalScore : '-'}
                </div>
              </div>
              <div className="h-8 w-px bg-slate-200" />
              <div>
                <div className="text-xs text-slate-500">Global</div>
                <div className="font-mono-tabular text-lg font-bold text-teal-800">
                  {globalRating ? `${globalRating} (${numericGlobalScore})` : '-'}
                </div>
              </div>
              <div className="h-8 w-px bg-slate-200" />
              <div className="text-xs font-bold">
                {allActiveScored ? (
                  previewCalc.passedStation ? (
                    <span className="text-emerald-700 inline-flex items-center gap-1">
                      <CheckCircle2 className="w-4 h-4" />
                      <span>LULUS</span>
                    </span>
                  ) : (
                    <span className="text-red-700">TIDAK LULUS</span>
                  )
                ) : (
                  <span className="text-slate-400">PG {prodiConfig.passingGrade}</span>
                )}
              </div>
            </div>
          </div>

          {/* 6 Aspects List */}
          <div className="space-y-3">
            {ASSESSMENT_ASPECTS.map((aspect) => {
              const isActive = activeAspectIds.includes(aspect.id);
              const currentVal = aspectScores[aspect.id];

              if (!isActive) {
                return (
                  <div
                    key={aspect.id}
                    className="p-3.5 rounded-xl border border-slate-200 bg-slate-100/80 flex items-center justify-between gap-3 opacity-75"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="font-mono-tabular text-xs font-bold w-6 h-6 rounded-md bg-slate-200 text-slate-600 flex items-center justify-center shrink-0">
                        {aspect.id}
                      </span>
                      <span className="text-sm font-medium text-slate-500 truncate">
                        {aspect.title}
                      </span>
                    </div>
                    <span className="text-xs font-semibold text-slate-500 inline-flex items-center gap-1.5 shrink-0">
                      <Lock className="w-3.5 h-3.5" />
                      <span>Terkunci oleh KOC</span>
                    </span>
                  </div>
                );
              }

              return (
                <div
                  key={aspect.id}
                  className="p-3.5 sm:p-4 rounded-xl border border-slate-200 bg-white flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div className="flex items-start sm:items-center gap-3">
                    <span className="font-mono-tabular text-xs font-bold w-6 h-6 rounded-md bg-teal-50 border border-teal-200 text-teal-800 flex items-center justify-center shrink-0 mt-0.5 sm:mt-0">
                      {aspect.id}
                    </span>
                    <div>
                      <div className="text-sm font-semibold text-slate-900">{aspect.title}</div>
                      <div className="text-xs text-slate-500">Pilih skor 0 hingga 3</div>
                    </div>
                  </div>

                  <div className="grid grid-cols-4 gap-2 sm:w-64 shrink-0">
                    {[0, 1, 2, 3].map((scoreVal) => {
                      const selected = currentVal === scoreVal;
                      return (
                        <button
                          key={scoreVal}
                          type="button"
                          onClick={() =>
                            setAspectScores((prev) => ({ ...prev, [aspect.id]: scoreVal }))
                          }
                          className={`min-h-12 rounded-xl border font-mono-tabular text-base font-bold transition-colors cursor-pointer ${
                            selected
                              ? 'border-teal-700 bg-teal-700 text-white'
                              : 'border-slate-300 bg-slate-50 hover:bg-slate-100 text-slate-800'
                          }`}
                        >
                          {scoreVal}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>

          {/* Global Rating Scale (Wajib Dipilih: S=4, L=3, B=2, TL=1) */}
          <div className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Award className="w-4 h-4 text-teal-700" />
                <div>
                  <div className="text-sm font-bold text-slate-900">
                    Global Rating Scale (Wajib Dipilih)
                  </div>
                  <div className="text-xs text-slate-500">
                    Penilaian holistik performa klinis mahasiswa pada stase ini
                  </div>
                </div>
              </div>

              <div className="px-3 py-1.5 rounded-lg bg-white border border-slate-200 text-xs font-semibold text-slate-700">
                Nilai Angka Global:{' '}
                <span className="font-mono-tabular text-base font-bold text-teal-800 ml-1">
                  {numericGlobalScore !== null ? numericGlobalScore : '-'}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5">
              {GLOBAL_RATING_OPTIONS.map((opt) => {
                const isSelected = globalRating === opt.code;
                let activeClass = 'border-teal-700 bg-teal-700 text-white';
                if (isSelected && opt.code === 'S') {
                  activeClass = 'border-emerald-700 bg-emerald-700 text-white';
                } else if (isSelected && opt.code === 'L') {
                  activeClass = 'border-teal-700 bg-teal-700 text-white';
                } else if (isSelected && opt.code === 'B') {
                  activeClass = 'border-amber-600 bg-amber-600 text-white';
                } else if (isSelected && opt.code === 'TL') {
                  activeClass = 'border-red-700 bg-red-700 text-white';
                }

                return (
                  <button
                    key={opt.code}
                    type="button"
                    onClick={() => setGlobalRating(opt.code)}
                    className={`min-h-16 p-3 rounded-xl border text-left transition-colors cursor-pointer flex flex-col justify-between ${
                      isSelected
                        ? activeClass
                        : 'border-slate-300 bg-white hover:bg-slate-50 text-slate-900'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 w-full">
                      <span className="font-mono-tabular text-lg font-extrabold">{opt.code}</span>
                      <span
                        className={`font-mono-tabular text-sm font-bold ${
                          isSelected ? 'text-white/90' : 'text-slate-500'
                        }`}
                      >
                        Skor {opt.weight}
                      </span>
                    </div>
                    <div
                      className={`text-xs font-semibold mt-1 ${
                        isSelected ? 'text-white' : 'text-slate-700'
                      }`}
                    >
                      {opt.label}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Quick Tags, Participant Notes & Umpan Balik Soal */}
          <div className="space-y-4 pt-1">
            <div className="space-y-2">
              <div className="text-xs font-semibold text-slate-600">
                Catatan Cepat Peserta (Quick-Tags)
              </div>
              <div className="flex flex-wrap gap-2">
                {QUICK_FEEDBACK_TAGS.map((tag) => {
                  const active = quickTags.includes(tag);
                  return (
                    <button
                      key={tag}
                      type="button"
                      onClick={() => toggleQuickTag(tag)}
                      className={`min-h-10 px-3 py-1.5 rounded-lg border text-xs font-medium transition-colors cursor-pointer ${
                        active
                          ? 'border-teal-700 bg-teal-50 text-teal-900 font-semibold'
                          : 'border-slate-200 bg-white text-slate-600 hover:bg-slate-50'
                      }`}
                    >
                      {tag}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                  Catatan Penilaian Peserta (Opsional)
                </label>
                <textarea
                  rows={3}
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="Tulis umpan balik spesifik untuk mahasiswa..."
                  className="w-full p-3 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
              </div>

              <div>
                <div className="flex flex-wrap items-center justify-between gap-2 mb-1.5">
                  <label className="block text-xs font-semibold text-slate-600">
                    Catatan Evaluasi & Saran Perbaikan Soal untuk KOC (Opsional)
                  </label>
                  <button
                    type="button"
                    disabled={savingQuestionEval || !questionFeedback.trim()}
                    onClick={() => void handleSaveStandaloneQuestionEvaluation()}
                    className="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-45 text-white text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer disabled:cursor-not-allowed"
                    title="Simpan Evaluasi Soal (Otomatis ikut tersimpan saat Validasi & Kirim)"
                  >
                    <MessageSquare className="w-3 h-3" />
                    <span>
                      {savingQuestionEval
                        ? 'Menyimpan...'
                        : 'Simpan Evaluasi Soal (Otomatis saat Validasi)'}
                    </span>
                  </button>
                </div>
                <textarea
                  rows={3}
                  value={questionFeedback}
                  onChange={(e) => {
                    questionFeedbackDirtyRef.current = true;
                    setQuestionFeedback(e.target.value);
                    if (questionEvalNotice) setQuestionEvalNotice(null);
                  }}
                  placeholder="Catatan lengkap mengenai kejelasan skenario, alat stase, kesesuaian waktu, atau saran perbaikan soal..."
                  className="w-full p-3 rounded-xl border border-slate-300 text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Otomatis ikut tersimpan ke Laporan Evaluasi Soal KOC saat menekan &ldquo;Validasi &amp; Kirim&rdquo; dan tetap dipertahankan antar peserta dalam sesi ini.
                </p>
                {questionEvalNotice && (
                  <p
                    className={`mt-1 text-[11px] font-medium ${
                      questionEvalNotice.type === 'ok' ? 'text-emerald-700' : 'text-red-700'
                    }`}
                  >
                    {questionEvalNotice.text}
                  </p>
                )}
              </div>
            </div>
          </div>

          {feedback && (
            <div
              className={`p-3 rounded-xl border text-sm ${
                feedback.type === 'ok'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                  : 'bg-red-50 border-red-200 text-red-800'
              }`}
            >
              {feedback.text}
            </div>
          )}

          {/* Validate & Submit Action (Single 1-Write Action, No Draft, No Participant Notification) */}
          <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className={`text-xs ${activeStudentAbsent ? 'font-semibold text-rose-700' : 'text-slate-500'}`}>
              {activeStudentAbsent
                ? `Peserta ditandai TIDAK HADIR (${activeStudent?.attendanceStatus}) oleh KOC — tombol validasi dinonaktifkan.`
                : isPreviewMode
                ? 'Tombol validasi resmi aktif otomatis setelah plotting & peserta tersedia.'
                : `Wajib mengisi ${activeAspectIds.length} aspek aktif (0–3) dan memilih Global Rating Scale (S/L/B/TL).`}
            </div>

            <div className="flex items-center">
              <button
                type="button"
                disabled={saving || activeStudentAbsent}
                onClick={() => void handleSubmitScore()}
                className={`min-h-12 px-6 py-2.5 rounded-xl text-white text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer disabled:cursor-not-allowed ${
                  activeStudentAbsent
                    ? 'bg-rose-400 opacity-75'
                    : isPreviewMode
                    ? 'bg-slate-400 hover:bg-slate-500'
                    : 'bg-teal-700 hover:bg-teal-800 disabled:opacity-50'
                }`}
              >
                {activeStudentAbsent ? (
                  <UserMinus className="w-4 h-4" />
                ) : existingScore?.validated ? (
                  <ClipboardCheck className="w-4 h-4" />
                ) : (
                  <Send className="w-4 h-4" />
                )}
                <span>
                  {activeStudentAbsent
                    ? 'Peserta Tidak Hadir'
                    : saving
                    ? 'Menyimpan...'
                    : existingScore?.validated
                    ? 'Perbarui Validasi & Kirim'
                    : 'Validasi & Kirim'}
                </span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
