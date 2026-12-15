export type ProdiId = 'radiologi' | 'trp';

export type UserRole = 'admin' | 'examiner' | 'it';

export type GlobalRatingCode = 'S' | 'L' | 'B' | 'TL';

export interface GlobalRatingDefinition {
  code: GlobalRatingCode;
  label: string;
  weight: 4 | 3 | 2 | 1;
  description: string;
}

export const GLOBAL_RATING_OPTIONS: GlobalRatingDefinition[] = [
  { code: 'S', label: 'Superior', weight: 4, description: 'Performa sangat baik melampaui standar' },
  { code: 'L', label: 'Lulus', weight: 3, description: 'Kompeten & memenuhi seluruh standar' },
  { code: 'B', label: 'Borderline', weight: 2, description: 'Batas minimal, perlu penguatan' },
  { code: 'TL', label: 'Tidak Lulus', weight: 1, description: 'Belum memenuhi standar kompetensi' },
];

export const GLOBAL_RATING_WEIGHT: Record<GlobalRatingCode, 4 | 3 | 2 | 1> = {
  S: 4,
  L: 3,
  B: 2,
  TL: 1,
};

export interface AspectDefinition {
  id: number;
  title: string;
  shortLabel: string;
}

export const ASSESSMENT_ASPECTS: AspectDefinition[] = [
  { id: 1, title: 'Prosedur Sebelum Pemeriksaan / Anamnesa', shortLabel: 'Anamnesa & Pra-Periksa' },
  { id: 2, title: 'Persiapan Peralatan & Perlengkapan', shortLabel: 'Persiapan Alat' },
  { id: 3, title: 'Persiapan Pasien', shortLabel: 'Persiapan Pasien' },
  { id: 4, title: 'Penatalaksanaan Pemeriksaan', shortLabel: 'Penatalaksanaan' },
  { id: 5, title: 'Prosedur Setelah Pemeriksaan / Evaluasi Citra', shortLabel: 'Pasca & Evaluasi Citra' },
  { id: 6, title: 'Sikap Profesional', shortLabel: 'Sikap Profesional' },
];

export const QUICK_FEEDBACK_TAGS: string[] = [
  'Komunikasi terapeutik sangat baik',
  'Sistematis & sesuai SOP',
  'Proteksi radiasi diterapkan tepat',
  'Perlu ketelitian identifikasi pasien',
  'Positioning pasien perlu diperbaiki',
  'Evaluasi kriteria citra kurang lengkap',
  'Manajemen waktu baik',
  'Sikap profesional & empatik',
];

export const TRP_STANDARD_STATION_NAMES: string[] = [
  'Radiografi Konvensional (Thorax / Ekstremitas / Abdomen)',
  'Radiografi Kontras (BNO-IVP / OMD / Colon in Loop)',
  'Teknik Pemeriksaan CT-Scan',
  'Teknik Pemeriksaan MRI',
  'Teknik Pemeriksaan Ultrasonografi (USG)',
  'Proteksi Radiasi & Kendali Mutu (QA/QC)',
  'Kegawatdaruratan Radiologi & Keselamatan Pasien',
];

export const RADIOLOGI_DEFAULT_STATION_NAMES: string[] = [
  'Stase 1',
  'Stase 2',
  'Stase 3',
  'Stase 4',
  'Stase 5',
  'Stase 6',
];

export interface StationConfig {
  id: string;
  order: number;
  name: string;
  activeAspects: number[]; // Dynamic 1..6 aspect IDs (Aspect 6 Sikap Profesional always active)
  syncedFromQuestionId?: string | null;
  syncedQuestionLabel?: string | null;
  detectedExamTitle?: string | null;
  manuallyOverridden?: boolean;
  liveExaminerId?: string | null;
  liveExaminerName?: string | null;
  liveExaminerReason?: string | null;
  liveExaminerUpdatedAt?: string | null;
}

export type AttendanceStatus =
  | 'Hadir'
  | 'Tidak Hadir - Sakit'
  | 'Tidak Hadir - Izin'
  | 'Tidak Hadir - Tanpa Keterangan';

export const ATTENDANCE_STATUS_OPTIONS: AttendanceStatus[] = [
  'Hadir',
  'Tidak Hadir - Sakit',
  'Tidak Hadir - Izin',
  'Tidak Hadir - Tanpa Keterangan',
];

export type ExamSessionNumber = 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10;

export const EXAM_SESSION_NUMBERS: ExamSessionNumber[] = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];

export type QuestionPackageMode = '' | 'pre' | 'post';

export type NblMethod = 'borderline_regression' | 'borderline_group';

export interface StationNblInfo {
  stationId: string;
  method: NblMethod;
  effectiveSource:
    | 'borderline_regression'
    | 'borderline_group'
    | 'fallback_regression'
    | 'fallback_group'
    | 'default';
  cutoffScore: number;
  sampleCount: number;
  borderlineCount: number;
  intercept: number | null;
  slope: number | null;
}

export interface ProdiConfig {
  prodiId: ProdiId;
  name: string;
  shortName: string;
  totalRotations: number;
  restStationPosition: number; // 1..totalRotations
  defaultCapacity: number;
  divisor: 12 | 14;
  nblMethod?: NblMethod; // 'borderline_regression' (default) | 'borderline_group'
  passingGrade: number; // 75 (fallback default NBL when statistical data insufficient)
  minPassStations: number; // 4
  examDate?: string; // ISO YYYY-MM-DD default/configured exam date
  enabledSessions?: number[]; // Subset of [1..10]
  activeExamDate?: string; // ISO YYYY-MM-DD currently selected by KOC Timer & Monitoring
  activeSession?: number; // 1..10 currently selected by KOC Timer & Monitoring (0 = Semua Sesi)
  activeQuestionPackage?: QuestionPackageMode; // '' = per-station bank soal, 'pre' = Pre Istirahat (Paket A), 'post' = Post Istirahat (Paket B)
  stations: StationConfig[];
}

export interface QuestionItem {
  id: string;
  prodiId: ProdiId;
  stationId: string;
  stationOrder: number;
  variantLabel: string; // e.g., 'Paket A', 'Paket B'
  scenario: string;
  tasks: string[];
  activeAspects?: number[]; // Dynamic 1..6 aspect IDs (Aspect 6 always active)
  updatedAt: string;
}

export interface Student {
  id: string;
  nim: string;
  name: string;
  kelas?: string;
  prodiId: ProdiId;
  daySession: string;
  examDate?: string; // ISO YYYY-MM-DD
  sessionNumber?: number; // 1..10
  groupId: string;
  orderInGroup: number;
  attendanceStatus?: AttendanceStatus;
  attendanceNote?: string;
  replacedFromNim?: string;
  replacedFromName?: string;
  replacementReason?: string;
  createdAt: string;
}

export interface Group {
  id: string;
  name: string;
  prodiId: ProdiId;
  daySession: string;
  examDate?: string; // ISO YYYY-MM-DD
  sessionNumber?: number; // 1..10
  capacity: number;
  createdAt: string;
}

export interface ExaminerPublic {
  id: string;
  name: string;
  username: string;
  createdAt: string;
}

export interface PlottingAssignment {
  id: string;
  prodiId: ProdiId;
  groupId: string;
  stationId: string;
  examinerId: string;
}

export interface GroupScheduleRecord {
  id: string; // matches groupId
  groupId: string;
  prodiId: ProdiId;
  groupName: string;
  examDate: string; // ISO YYYY-MM-DD or ''
  sessionNumber: number; // 1..10
  daySession: string;
  updatedAt: string;
}

export interface ExaminerPlottingSchedule {
  id: string; // `${prodiId}__${examinerId}`
  prodiId: ProdiId;
  examinerId: string;
  examinerName: string;
  stationId: string;
  stationOrder: number;
  stationName: string;
  scheduleKeys: string[]; // format: `${examDate}|${sessionNumber}`
  updatedAt: string;
}

export interface ScoreRecord {
  id: string;
  prodiId: ProdiId;
  studentId: string;
  stationId: string;
  groupId: string;
  examinerId: string;
  examinerName: string;
  aspectScores: Record<number, number>;
  totalPoints: number;
  divisor: number;
  finalScore: number;
  passedStation: boolean;
  globalRating: GlobalRatingCode | null;
  globalScore: 4 | 3 | 2 | 1 | null;
  quickTags: string[];
  notes: string;
  questionFeedback: string;
  validated: boolean;
  validatedAt: string | null;
  updatedAt: string;
  examDate?: string;
  sessionNumber?: number;
  stationOrder?: number;
  studentNim?: string;
  pbDocId?: string;
  questionId?: string;
  questionVariant?: string;
  questionTitle?: string;
}

export interface QuestionEvaluationNote {
  id: string;
  pbDocId?: string;
  scoreId?: string;
  prodiId: ProdiId;
  prodiName?: string;
  stationId: string;
  stationOrder: number;
  stationName: string;
  questionId?: string;
  questionCode?: string;
  questionVariant?: string;
  questionTitle?: string;
  examDate: string; // ISO YYYY-MM-DD
  sessionNumber?: number; // 1..10
  groupId?: string;
  examinerId?: string;
  examinerName: string;
  studentId?: string;
  studentNim?: string;
  studentName?: string;
  feedback: string; // Saran perbaikan & evaluasi soal
  notes?: string; // Catatan kualitatif tambahan
  updatedAt: string;
}

export interface ParticipantNotification {
  id: string;
  prodiId: ProdiId;
  studentId: string;
  nim: string;
  studentName: string;
  stationId: string;
  stationName: string;
  examinerName: string;
  finalScore: number;
  passedStation: boolean;
  globalRating: GlobalRatingCode | null;
  globalScore: 4 | 3 | 2 | 1 | null;
  overallStatus: 'LULUS' | 'TIDAK LULUS' | 'KOMPETEN' | 'TIDAK KOMPETEN' | 'PROSES';
  overallAverage: number;
  passedStationsCount: number;
  totalActiveStations: number;
  message: string;
  createdAt: string;
  readByStudent: boolean;
}

export type TimerPhase =
  | 'IDLE'
  | 'READING'
  | 'EXAM'
  | 'WARNING'
  | 'TRANSITION'
  | 'PAUSED'
  | 'FINISHED';

export type BellEventType =
  | 'SESSION_PREP'
  | 'START_READ'
  | 'START_EXAM'
  | 'WARNING_2M'
  | 'WARNING_1M'
  | 'COUNTDOWN_TICK'
  | 'TIME_UP'
  | 'ALL_DONE'
  | 'EMERGENCY_PAUSE';

export type VoiceAnnouncementMode = 'central_only' | 'all_devices' | 'off';

export type VoiceLanguage = 'id' | 'en';

export interface PausedByInfo {
  examinerId: string;
  examinerName: string;
  stationId: string;
  stationName: string;
  groupName: string;
  pausedAt: string;
  reason?: string;
  pauseLogId?: string;
}

export interface PauseLogReply {
  id: string;
  senderRole: 'admin' | 'examiner';
  senderName: string;
  message: string;
  createdAt: string;
}

export interface PauseIncidentLog {
  id: string;
  prodiId: ProdiId;
  prodiName: string;
  stationId: string;
  stationOrder: number;
  stationName: string;
  groupId: string;
  groupName: string;
  examinerId: string;
  examinerName: string;
  reason: string;
  pausedAt: string;
  status: 'ACTIVE' | 'RESOLVED';
  kocReply?: string;
  kocReplyBy?: string;
  kocRepliedAt?: string | null;
  replies?: PauseLogReply[];
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  updatedAt: string;
}

export type TimerRunStatus = 'IDLE' | 'RUNNING' | 'PAUSED' | 'FINISHED';

export interface TimerState {
  prodiId: ProdiId;
  readDuration: number;
  examDuration: number;
  transitionDuration: number;
  totalRotations: number;
  autoAdvanceRotation: boolean;
  voiceAnnouncementMode?: VoiceAnnouncementMode;
  voiceLanguage?: VoiceLanguage;
  status?: TimerRunStatus;
  rotation?: number;
  currentRotation: number;
  phase: TimerPhase;
  previousPhase: 'READING' | 'EXAM' | 'WARNING' | 'TRANSITION' | null;
  startedAt?: number;
  phaseDurationSeconds?: number;
  remainingSecondsOnPause?: number;
  remainingSeconds: number;
  pausedBy: PausedByInfo | null;
  lastUpdatedAt: number;
  lastBellEvent: {
    type: BellEventType;
    seq: number;
  } | null;
}

export type KocProdiScope = 'all' | 'radiologi' | 'trp';

export interface KocAccount {
  id: string;
  username: string;
  fullName: string;
  role?: 'admin' | 'it';
  prodiScope: KocProdiScope;
  active: boolean;
  pinMask?: string;
  notes?: string;
  createdAt: string;
  updatedAt: string;
}

export interface AuthUser {
  id: string;
  name: string;
  username: string;
  role: UserRole;
  prodiId: ProdiId;
  isSharedExaminer?: boolean;
  isSuperAdmin?: boolean;
}

export interface AppStatePayload {
  prodiConfigs: Record<ProdiId, ProdiConfig>;
  students: Student[];
  groups: Group[];
  examiners: ExaminerPublic[];
  plotting: PlottingAssignment[];
  examinerSchedules?: ExaminerPlottingSchedule[];
  scores: ScoreRecord[];
  questionEvaluations?: QuestionEvaluationNote[];
  notifications: ParticipantNotification[];
  pauseLogs?: PauseIncidentLog[];
  timers: Record<ProdiId, TimerState>;
  questionBank: QuestionItem[];
  activeQuestionIds: Record<ProdiId, Record<string, string>>; // stationId -> questionId
  activeGroupIds: Record<ProdiId, string | null>;
}

export interface PublicMonitorPayload {
  prodiConfigs: Record<ProdiId, ProdiConfig>;
  timers: Record<ProdiId, TimerState>;
  activeGroupIds: Record<ProdiId, string | null>;
  groups: Group[];
  students: Student[];
}

export interface StudentRecapSummary {
  student: Student;
  groupName: string;
  stationScores: Record<string, ScoreRecord | undefined>;
  stationPassedMap?: Record<string, boolean>;
  stationScoreValues?: Record<string, number>;
  validatedCount: number;
  passedStationsCount: number;
  totalActiveStations: number;
  totalActualMark: number;
  totalNbl: number;
  averageScore: number;
  averageGlobalScore: number | null;
  status: 'LULUS' | 'TIDAK LULUS' | 'PROSES' | 'TIDAK HADIR';
  isAbsent?: boolean;
}
