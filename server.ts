import 'dotenv/config';
import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import http from 'http';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import { WebSocketServer, WebSocket } from 'ws';
import ExcelJS from 'exceljs';
import * as XLSX from 'xlsx';
import { createServer as createViteServer } from 'vite';
import type {
  AppStatePayload,
  AttendanceStatus,
  AuthUser,
  BellEventType,
  ExaminerPlottingSchedule,
  ExaminerPublic,
  GlobalRatingCode,
  Group,
  KocAccount,
  KocProdiScope,
  ParticipantNotification,
  PauseIncidentLog,
  PauseLogReply,
  PlottingAssignment,
  ProdiConfig,
  ProdiId,
  PublicMonitorPayload,
  QuestionEvaluationNote,
  QuestionItem,
  QuestionPackageMode,
  ScoreRecord,
  StationConfig,
  Student,
  TimerState,
  UserRole,
} from './src/types/osce.ts';
import { ATTENDANCE_STATUS_OPTIONS, GLOBAL_RATING_WEIGHT } from './src/types/osce.ts';
import {
  buildDeterministicScoreDocId,
  buildRotationSequence,
  calculateStationScore,
  compareGroupsChronologically,
  computeAllStationsNbl,
  computeTotalNbl,
  derivePhaseDurationSeconds,
  detectActiveAspectsFromQuestion,
  doesExaminerIdentityMatch,
  evaluateStudentGraduation,
  extractExamTitleFromQuestion,
  extractSessionFromDaySession,
  formatExamScheduleLabel,
  formatMultiExamDatesFilenamePart,
  formatMultiExamDatesLabel,
  formatMultiSessionsFilenamePart,
  formatMultiSessionsLabel,
  getAttendanceShortLabel,
  getEffectiveStationDivisor,
  getItemExamDate,
  getItemSessionNumber,
  getNblMethodLabel,
  getStandardChecklistScore,
  getTodayIsoDate,
  isStudentAbsent,
  isValidIsoDate,
  matchesExamSchedule,
  normalizeActiveAspects,
  normalizeEnabledSessions,
  normalizeExamDatesList,
  normalizeNblMethod,
  normalizeProdiId,
  normalizeQuestionPackage,
  normalizeSessionNumber,
  normalizeSessionsList,
  parseFlexibleExamDate,
  parseFlexibleSessionNumber,
  parseGroupedStudentRows,
  parseRawStudentRows,
  resolveActiveQuestionForStation,
  resolveExaminerAssignedSlots,
  sortGroupsChronologically,
  sortStudentEntries,
} from './src/utils/osceHelpers.ts';
import type { ParsedGroupedBlock, ParsedStudentEntry } from './src/utils/osceHelpers.ts';

interface StoredExaminer {
  id: string;
  name: string;
  username: string;
  pinHash: string;
  pinSalt: string;
  createdAt: string;
}

interface AdminCredential {
  username: string;
  pinHash: string;
  pinSalt: string;
  claimedAt: string;
}

interface StoredKocAccount extends KocAccount {
  pinHash: string;
  pinSalt: string;
}

interface SharedExaminerCredential {
  username: string;
  name: string;
  pinHash: string;
  pinSalt: string;
}

interface PersistedStore {
  adminCredential: AdminCredential | null;
  superAdminCredential: AdminCredential | null;
  kocAccounts: StoredKocAccount[];
  sharedExaminerCredential: SharedExaminerCredential;
  prodiConfigs: Record<ProdiId, ProdiConfig>;
  students: Student[];
  groups: Group[];
  examiners: StoredExaminer[];
  plotting: PlottingAssignment[];
  examinerSchedules: ExaminerPlottingSchedule[];
  scores: ScoreRecord[];
  questionEvaluations: QuestionEvaluationNote[];
  notifications: ParticipantNotification[];
  pauseLogs: PauseIncidentLog[];
  timers: Record<ProdiId, TimerState>;
  questionBank: QuestionItem[];
  activeQuestionIds: Record<ProdiId, Record<string, string>>;
  activeGroupIds: Record<ProdiId, string | null>;
}

const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.resolve(process.cwd(), 'data');
const STORE_PATH = path.resolve(DATA_DIR, 'osce-store.json');
const SESSION_SECRET = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const PB_ALLOWED_COLLECTIONS = new Set(['_superusers', 'users']);

function getPocketBaseServerUrl(): string {
  return (
    process.env.POCKETBASE_URL ||
    process.env.VITE_POCKETBASE_URL ||
    'http://127.0.0.1:8090'
  ).replace(/\/+$/, '');
}

interface VerifiedPocketBaseToken {
  id: string;
  email: string;
  name: string;
  collectionName: string;
}

async function verifyPocketBaseAuthToken(
  pbToken: string,
  collectionName?: string
): Promise<VerifiedPocketBaseToken | null> {
  try {
    const cleanToken = pbToken.trim();
    if (!cleanToken || cleanToken.length > 4096) return null;

    const safeCollection =
      collectionName && PB_ALLOWED_COLLECTIONS.has(collectionName)
        ? collectionName
        : '_superusers';

    const resp = await fetch(
      `${getPocketBaseServerUrl()}/api/collections/${safeCollection}/auth-refresh`,
      {
        method: 'POST',
        headers: {
          Authorization: cleanToken,
        },
      }
    );
    if (!resp.ok) return null;

    const data = (await resp.json()) as {
      record?: {
        id?: string;
        email?: string;
        username?: string;
        name?: string;
        verified?: boolean;
        collectionName?: string;
      };
    };

    const rec = data.record;
    if (!rec || !rec.id) return null;
    if (safeCollection === 'users' && rec.verified === false) return null;

    const email = String(rec.email || rec.username || rec.id).trim();
    return {
      id: String(rec.id),
      email,
      name: String(rec.name || email),
      collectionName: String(rec.collectionName || safeCollection),
    };
  } catch {
    return null;
  }
}

function createDefaultStations(prodiId: ProdiId, count: number): StationConfig[] {
  const defaultAspects = [1, 3, 4, 6];
  return Array.from({ length: count }, (_, idx) => ({
    id: `${prodiId}-stase-${idx + 1}`,
    order: idx + 1,
    name: `Stase ${idx + 1}`,
    activeAspects: [...defaultAspects],
  }));
}

const DEFAULT_TEMP_ADMIN: AdminCredential = {
  username: 'KOC',
  pinSalt: '8f6e992a2ab08a763ef65a1d2b5c495e',
  pinHash: '03130ccd478588079f1b4452e6eada3c564d8d845b91edd60cf9d7ffa4c60fb5305197fcf61c77c339d0236b0173b57afd2181d63ca1805849c3a00c86f0789c',
  claimedAt: '2026-12-03T00:00:00.000Z',
};

const DEFAULT_SHARED_EXAMINER: SharedExaminerCredential = {
  username: 'dosen',
  name: 'Dosen Penguji',
  pinSalt: '36190dc0f594f56dc6a84011c7a2c090',
  pinHash: '15996370b6e79fb1a8be909a9cf97ef3111052a5bc46d3944665bd996b9a05c01d593aa1a76331aebe723c3819f0901d946b6e389566db4fdb05e33df3aa063c',
};

const DEFAULT_IT_CREDENTIAL: AdminCredential = {
  username: 'it',
  pinSalt: '7c4e18b2d9a0456f13e28c7b9d4a6f01',
  pinHash: '9e04e138c74bb0b88a484a253600c60a4f9f0c5deffda9ac057ad59e9e991c304980210ef390a2a5aebc6a1da413651703c33db16196fbe3760b6c70212e477d',
  claimedAt: '2026-12-14T00:00:00.000Z',
};

function createInitialStore(): PersistedStore {
  const defaultExamDate = getTodayIsoDate();
  return {
    adminCredential: { ...DEFAULT_TEMP_ADMIN },
    superAdminCredential: null,
    kocAccounts: [],
    sharedExaminerCredential: { ...DEFAULT_SHARED_EXAMINER },
    prodiConfigs: {
      radiologi: {
        prodiId: 'radiologi',
        name: 'Prodi Radiologi',
        shortName: 'Radiologi',
        totalRotations: 7,
        restStationPosition: 4,
        defaultCapacity: 7,
        divisor: 12,
        nblMethod: 'borderline_regression',
        passingGrade: 75,
        minPassStations: 4,
        examDate: defaultExamDate,
        enabledSessions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        activeExamDate: defaultExamDate,
        activeSession: 1,
        stations: createDefaultStations('radiologi', 6),
      },
      trp: {
        prodiId: 'trp',
        name: 'Prodi Teknologi Radiologi Pencitraan (TRP)',
        shortName: 'TRP',
        totalRotations: 8,
        restStationPosition: 4,
        defaultCapacity: 8,
        divisor: 12,
        nblMethod: 'borderline_regression',
        passingGrade: 75,
        minPassStations: 4,
        examDate: defaultExamDate,
        enabledSessions: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        activeExamDate: defaultExamDate,
        activeSession: 1,
        stations: createDefaultStations('trp', 7),
      },
    },
    // Clean State: all master data starts completely empty
    students: [],
    groups: [],
    examiners: [],
    plotting: [],
    examinerSchedules: [],
    scores: [],
    questionEvaluations: [],
    notifications: [],
    pauseLogs: [],
    questionBank: [],
    activeQuestionIds: {
      radiologi: {},
      trp: {},
    },
    activeGroupIds: {
      radiologi: null,
      trp: null,
    },
    timers: {
      radiologi: {
        prodiId: 'radiologi',
        readDuration: 60,
        examDuration: 420,
        transitionDuration: 10,
        totalRotations: 7,
        autoAdvanceRotation: true,
        voiceAnnouncementMode: 'central_only',
        voiceLanguage: 'id',
        status: 'IDLE',
        rotation: 1,
        currentRotation: 1,
        phase: 'IDLE',
        previousPhase: null,
        startedAt: 0,
        phaseDurationSeconds: 60,
        remainingSecondsOnPause: 60,
        remainingSeconds: 60,
        pausedBy: null,
        lastUpdatedAt: Date.now(),
        lastBellEvent: null,
      },
      trp: {
        prodiId: 'trp',
        readDuration: 60,
        examDuration: 420,
        transitionDuration: 10,
        totalRotations: 8,
        autoAdvanceRotation: true,
        voiceAnnouncementMode: 'central_only',
        voiceLanguage: 'id',
        status: 'IDLE',
        rotation: 1,
        currentRotation: 1,
        phase: 'IDLE',
        previousPhase: null,
        startedAt: 0,
        phaseDurationSeconds: 60,
        remainingSecondsOnPause: 60,
        remainingSeconds: 60,
        pausedBy: null,
        lastUpdatedAt: Date.now(),
        lastBellEvent: null,
      },
    },
  };
}

function loadStore(): PersistedStore {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    if (fs.existsSync(STORE_PATH)) {
      const raw = fs.readFileSync(STORE_PATH, 'utf8');
      const parsed = JSON.parse(raw) as Partial<PersistedStore>;
      const fallback = createInitialStore();
      const mergeProdiCfg = (id: ProdiId): ProdiConfig => {
        const fb = fallback.prodiConfigs[id];
        const loaded = parsed.prodiConfigs?.[id];
        const examDate = isValidIsoDate(loaded?.examDate)
          ? String(loaded?.examDate).trim()
          : fb.examDate!;
        const enabledSessions = normalizeEnabledSessions(loaded?.enabledSessions);
        const activeExamDate =
          loaded?.activeExamDate === ''
            ? ''
            : isValidIsoDate(loaded?.activeExamDate)
              ? String(loaded?.activeExamDate).trim()
              : examDate;
        const activeSession =
          typeof loaded?.activeSession === 'number' &&
          Number.isInteger(loaded.activeSession) &&
          loaded.activeSession >= 0 &&
          loaded.activeSession <= 10
            ? loaded.activeSession
            : (enabledSessions[0] ?? 1);

        return {
          ...fb,
          ...(loaded || {}),
          nblMethod: normalizeNblMethod(loaded?.nblMethod ?? fb.nblMethod),
          examDate,
          enabledSessions,
          activeExamDate,
          activeSession,
          activeQuestionPackage: normalizeQuestionPackage(loaded?.activeQuestionPackage),
        };
      };

      const prodiConfigs: Record<ProdiId, ProdiConfig> = {
        radiologi: mergeProdiCfg('radiologi'),
        trp: mergeProdiCfg('trp'),
      };

      const rawGroups = Array.isArray(parsed.groups) ? parsed.groups : [];
      const groups: Group[] = rawGroups.map((g) => {
        const cfgDate = prodiConfigs[g.prodiId]?.examDate || fallback.prodiConfigs.radiologi.examDate!;
        return {
          ...g,
          examDate: getItemExamDate(g, cfgDate),
          sessionNumber: getItemSessionNumber(g, 1),
        };
      });

      const rawStudents = Array.isArray(parsed.students) ? parsed.students : [];
      const students: Student[] = rawStudents.map((s) => {
        const cfgDate = prodiConfigs[s.prodiId]?.examDate || fallback.prodiConfigs.radiologi.examDate!;
        return {
          ...s,
          examDate: getItemExamDate(s, cfgDate),
          sessionNumber: getItemSessionNumber(s, 1),
        };
      });

      return {
        adminCredential: parsed.adminCredential ?? { ...DEFAULT_TEMP_ADMIN },
        superAdminCredential: parsed.superAdminCredential ?? null,
        kocAccounts: Array.isArray(parsed.kocAccounts) ? parsed.kocAccounts : [],
        sharedExaminerCredential: parsed.sharedExaminerCredential ?? { ...DEFAULT_SHARED_EXAMINER },
        prodiConfigs,
        students,
        groups,
        examiners: Array.isArray(parsed.examiners) ? parsed.examiners : [],
        plotting: Array.isArray(parsed.plotting) ? parsed.plotting : [],
        examinerSchedules: Array.isArray(parsed.examinerSchedules) ? parsed.examinerSchedules : [],
        scores: Array.isArray(parsed.scores) ? parsed.scores : [],
        questionEvaluations: Array.isArray(parsed.questionEvaluations)
          ? parsed.questionEvaluations
          : [],
        notifications: Array.isArray(parsed.notifications) ? parsed.notifications : [],
        pauseLogs: Array.isArray(parsed.pauseLogs) ? parsed.pauseLogs : [],
        questionBank: Array.isArray(parsed.questionBank) ? parsed.questionBank : [],
        activeQuestionIds: parsed.activeQuestionIds ?? { radiologi: {}, trp: {} },
        activeGroupIds: parsed.activeGroupIds ?? { radiologi: null, trp: null },
        timers: {
          radiologi: (() => {
            const merged: TimerState = {
              ...fallback.timers.radiologi,
              ...(parsed.timers?.radiologi || {}),
              voiceLanguage:
                parsed.timers?.radiologi?.voiceLanguage === 'en' ? 'en' : 'id',
            };
            const isRunning =
              merged.phase === 'READING' ||
              merged.phase === 'EXAM' ||
              merged.phase === 'WARNING' ||
              merged.phase === 'TRANSITION';
            merged.status = isRunning
              ? 'RUNNING'
              : merged.phase === 'PAUSED'
                ? 'PAUSED'
                : merged.phase === 'FINISHED'
                  ? 'FINISHED'
                  : 'IDLE';
            merged.rotation = merged.currentRotation;
            merged.remainingSecondsOnPause =
              typeof merged.remainingSecondsOnPause === 'number'
                ? merged.remainingSecondsOnPause
                : merged.remainingSeconds;
            merged.phaseDurationSeconds =
              typeof merged.phaseDurationSeconds === 'number' && merged.phaseDurationSeconds >= 0
                ? merged.phaseDurationSeconds
                : derivePhaseDurationSeconds(merged);
            merged.startedAt = isRunning
              ? typeof merged.startedAt === 'number' && merged.startedAt > 0
                ? merged.startedAt
                : Date.now()
              : 0;
            return merged;
          })(),
          trp: (() => {
            const merged: TimerState = {
              ...fallback.timers.trp,
              ...(parsed.timers?.trp || {}),
              voiceLanguage:
                parsed.timers?.trp?.voiceLanguage === 'en' ? 'en' : 'id',
            };
            const isRunning =
              merged.phase === 'READING' ||
              merged.phase === 'EXAM' ||
              merged.phase === 'WARNING' ||
              merged.phase === 'TRANSITION';
            merged.status = isRunning
              ? 'RUNNING'
              : merged.phase === 'PAUSED'
                ? 'PAUSED'
                : merged.phase === 'FINISHED'
                  ? 'FINISHED'
                  : 'IDLE';
            merged.rotation = merged.currentRotation;
            merged.remainingSecondsOnPause =
              typeof merged.remainingSecondsOnPause === 'number'
                ? merged.remainingSecondsOnPause
                : merged.remainingSeconds;
            merged.phaseDurationSeconds =
              typeof merged.phaseDurationSeconds === 'number' && merged.phaseDurationSeconds >= 0
                ? merged.phaseDurationSeconds
                : derivePhaseDurationSeconds(merged);
            merged.startedAt = isRunning
              ? typeof merged.startedAt === 'number' && merged.startedAt > 0
                ? merged.startedAt
                : Date.now()
              : 0;
            return merged;
          })(),
        },
      };
    }
  } catch (err) {
    console.error('Failed to load OSCE store, initializing clean state:', err);
  }
  return createInitialStore();
}

let store: PersistedStore = loadStore();

const cloudSyncMeta = {
  hydratedFromCloud: false,
  lastCloudSyncAt: null as string | null,
};

function saveStore() {
  try {
    if (!fs.existsSync(DATA_DIR)) {
      fs.mkdirSync(DATA_DIR, { recursive: true });
    }
    const tmpPath = path.resolve(DATA_DIR, 'osce-store.json.tmp');
    fs.writeFileSync(tmpPath, JSON.stringify(store, null, 2), 'utf8');
    fs.renameSync(tmpPath, STORE_PATH);
  } catch (err) {
    console.error('Failed to persist store:', err);
  }
}

// Security Helpers
function hashPin(pin: string, existingSalt?: string): { hash: string; salt: string } {
  const salt = existingSalt || crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(pin, salt, 64).toString('hex');
  return { hash, salt };
}

function verifyPin(pin: string, salt: string, expectedHash: string): boolean {
  try {
    const derived = crypto.scryptSync(pin, salt, 64);
    const expectedBuf = Buffer.from(expectedHash, 'hex');
    if (derived.length !== expectedBuf.length) return false;
    return crypto.timingSafeEqual(derived, expectedBuf);
  } catch {
    return false;
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const aBuf = Buffer.from(a, 'utf8');
  const bBuf = Buffer.from(b, 'utf8');
  if (aBuf.length !== bBuf.length) return false;
  return crypto.timingSafeEqual(aBuf, bBuf);
}

interface TokenPayload extends AuthUser {
  exp: number;
}

function signToken(user: AuthUser): string {
  const payload: TokenPayload = {
    ...user,
    exp: Date.now() + 12 * 60 * 60 * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
  return `${encoded}.${sig}`;
}

function verifyToken(token: string): AuthUser | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', SESSION_SECRET)
      .update(encoded)
      .digest('base64url');
    if (!timingSafeStringEqual(sig, expectedSig)) return null;
    const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as TokenPayload;
    if (!payload.exp || Date.now() > payload.exp) return null;
    return {
      id: payload.id,
      name: payload.name,
      username: payload.username,
      role: payload.role,
      prodiId: payload.prodiId,
      isSharedExaminer: Boolean(payload.isSharedExaminer),
      isSuperAdmin: Boolean(payload.isSuperAdmin),
    };
  } catch {
    return null;
  }
}

function toPublicExaminers(examiners: StoredExaminer[]): ExaminerPublic[] {
  return examiners.map(({ id, name, username, createdAt }) => ({
    id,
    name,
    username,
    createdAt,
  }));
}

function buildStateForUser(user: AuthUser): AppStatePayload {
  if (user.role === 'admin') {
    return {
      prodiConfigs: store.prodiConfigs,
      students: store.students,
      groups: store.groups,
      examiners: toPublicExaminers(store.examiners),
      plotting: store.plotting,
      examinerSchedules: store.examinerSchedules || [],
      scores: store.scores,
      questionEvaluations: store.questionEvaluations || [],
      notifications: store.notifications,
      pauseLogs: store.pauseLogs || [],
      timers: store.timers,
      questionBank: store.questionBank,
      activeQuestionIds: store.activeQuestionIds,
      activeGroupIds: store.activeGroupIds,
    };
  }

  if (user.role === 'it') {
    // Tim IT receives operational Timer & Monitoring + Live Hari-H data for both Prodi,
    // while keeping exam question contents, actual student grades, evaluations, and notifications redacted.
    const sanitizedScoreMarkers: ScoreRecord[] = store.scores.map((sc) => ({
      id: sc.id,
      prodiId: sc.prodiId,
      studentId: sc.studentId,
      stationId: sc.stationId,
      groupId: sc.groupId,
      examinerId: sc.examinerId,
      examinerName: '',
      aspectScores: {},
      totalPoints: 0,
      divisor: sc.divisor,
      finalScore: 0,
      passedStation: false,
      globalRating: null,
      globalScore: null,
      quickTags: [],
      notes: '',
      questionFeedback: '',
      validated: Boolean(sc.validated),
      validatedAt: sc.validatedAt,
      updatedAt: sc.updatedAt,
      examDate: sc.examDate,
      sessionNumber: sc.sessionNumber,
      stationOrder: sc.stationOrder,
    }));

    return {
      prodiConfigs: store.prodiConfigs,
      students: store.students,
      groups: store.groups,
      examiners: toPublicExaminers(store.examiners),
      plotting: store.plotting,
      examinerSchedules: store.examinerSchedules || [],
      scores: sanitizedScoreMarkers,
      questionEvaluations: [],
      notifications: [],
      pauseLogs: store.pauseLogs || [],
      timers: store.timers,
      questionBank: [],
      activeQuestionIds: store.activeQuestionIds,
      activeGroupIds: store.activeGroupIds,
    };
  }

  // Examiner receives strictly data scoped to their logged-in Prodi AND strictly locked
  // to their KOC-plotted / live-substituted station(s) for the active KOC schedule.
  const prodiId = normalizeProdiId(user.prodiId);
  const publicExaminers = toPublicExaminers(store.examiners);
  const prodiGroups = store.groups.filter((g) => normalizeProdiId(g.prodiId) === prodiId);
  const prodiStudents = store.students.filter((s) => normalizeProdiId(s.prodiId) === prodiId);
  const prodiPlotting = store.plotting.filter((p) => normalizeProdiId(p.prodiId) === prodiId);
  const prodiExaminerSchedules = (store.examinerSchedules || []).filter(
    (es) => normalizeProdiId(es.prodiId) === prodiId
  );

  const assigned = resolveExaminerAssignedSlots({
    user,
    prodiConfig: store.prodiConfigs[prodiId],
    groups: prodiGroups,
    students: prodiStudents,
    examiners: publicExaminers,
    plotting: prodiPlotting,
    examinerSchedules: prodiExaminerSchedules,
    activeGroupId: store.activeGroupIds[prodiId] ?? null,
  });
  const allowedStationIds = assigned.allMatchedStationIds;

  const rawProdiActiveMap = store.activeQuestionIds[prodiId] || {};
  const scopedActiveMap: Record<string, string> = {};
  for (const [stId, qId] of Object.entries(rawProdiActiveMap)) {
    if (allowedStationIds.has(stId)) {
      scopedActiveMap[stId] = qId;
    }
  }

  return {
    prodiConfigs: store.prodiConfigs,
    students: prodiStudents,
    groups: prodiGroups,
    examiners: publicExaminers,
    plotting: prodiPlotting.filter((p) => allowedStationIds.has(p.stationId)),
    examinerSchedules: prodiExaminerSchedules.filter((es) =>
      doesExaminerIdentityMatch(user, es.examinerId, es.examinerName)
    ),
    scores: store.scores.filter(
      (sc) => normalizeProdiId(sc.prodiId) === prodiId && allowedStationIds.has(sc.stationId)
    ),
    questionEvaluations: (store.questionEvaluations || []).filter(
      (qe) => normalizeProdiId(qe.prodiId) === prodiId && allowedStationIds.has(qe.stationId)
    ),
    notifications: [],
    pauseLogs: (store.pauseLogs || []).filter(
      (pl) => normalizeProdiId(pl.prodiId) === prodiId && allowedStationIds.has(pl.stationId)
    ),
    timers: store.timers,
    questionBank: store.questionBank.filter(
      (q) => normalizeProdiId(q.prodiId) === prodiId && allowedStationIds.has(q.stationId)
    ),
    activeQuestionIds: {
      radiologi: prodiId === 'radiologi' ? scopedActiveMap : {},
      trp: prodiId === 'trp' ? scopedActiveMap : {},
    },
    activeGroupIds: store.activeGroupIds,
  };
}

function buildParticipantPortalData(nim: string) {
  const normalized = nim.trim().toLowerCase();
  const matchingStudents = store.students.filter(
    (s) => s.nim.trim().toLowerCase() === normalized
  );
  if (matchingStudents.length === 0) {
    return { found: false, records: [], notifications: [] };
  }

  const studentIds = new Set(matchingStudents.map((s) => s.id));
  const records = matchingStudents.map((student) => {
    const config = store.prodiConfigs[student.prodiId];
    const group = store.groups.find((g) => g.id === student.groupId);
    const recap = evaluateStudentGraduation(
      student,
      group?.name || '-',
      config,
      store.scores
    );
    return {
      prodiId: student.prodiId,
      prodiName: config.name,
      config,
      recap,
    };
  });

  const notifications = store.notifications.filter((n) => studentIds.has(n.studentId));
  return { found: true, records, notifications };
}

function buildPublicMonitorData(): PublicMonitorPayload {
  return {
    prodiConfigs: store.prodiConfigs,
    timers: store.timers,
    activeGroupIds: store.activeGroupIds,
    groups: store.groups,
    students: store.students,
  };
}

function parseCookies(req: Request): Record<string, string> {
  const header = req.headers.cookie || '';
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = decodeURIComponent(part.slice(0, idx).trim());
    const val = decodeURIComponent(part.slice(idx + 1).trim());
    out[key] = val;
  }
  return out;
}

function isHttpsRequest(req: Request): boolean {
  if (req.secure) return true;
  const xfProto = String(req.headers['x-forwarded-proto'] || '').toLowerCase();
  if (xfProto.includes('https')) return true;
  const origin = String(req.headers.origin || req.headers.referer || '').toLowerCase();
  return origin.startsWith('https://');
}

function setSessionCookie(req: Request, res: Response, token: string) {
  const secure = isHttpsRequest(req);
  const parts = [
    `osce_session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'Max-Age=43200',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(req: Request, res: Response) {
  const secure = isHttpsRequest(req);
  const parts = [
    'osce_session=',
    'Path=/',
    'HttpOnly',
    'Max-Age=0',
    secure ? 'SameSite=None' : 'SameSite=Lax',
  ];
  if (secure) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

interface AuthedRequest extends Request {
  user?: AuthUser;
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const header = req.headers.authorization || '';
  const bearerToken = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const cookieToken = !bearerToken ? parseCookies(req).osce_session || '' : '';
  const token = bearerToken || cookieToken;
  if (!token) {
    res.status(401).json({ error: 'Sesi tidak valid atau belum masuk.' });
    return;
  }
  const user = verifyToken(token);
  if (!user) {
    res.status(401).json({ error: 'Token sesi kedaluwarsa. Silakan login ulang.' });
    return;
  }
  req.user = user;
  next();
}

function requireAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.user || req.user.role !== 'admin') {
    res.status(403).json({ error: 'Akses ditolak. Khusus Admin / KOC.' });
    return;
  }
  next();
}

function requireAdminOrIt(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.user || (req.user.role !== 'admin' && req.user.role !== 'it')) {
    res.status(403).json({ error: 'Akses ditolak. Khusus Admin / KOC atau Tim IT.' });
    return;
  }
  next();
}

function requireSuperAdmin(req: AuthedRequest, res: Response, next: NextFunction) {
  if (!req.user || req.user.role !== 'admin' || !req.user.isSuperAdmin) {
    res.status(403).json({ error: 'Akses ditolak. Wajib login sebagai Super Admin.' });
    return;
  }
  next();
}

function buildPinMask(pinLength: number): string {
  const safeLen = Math.min(12, Math.max(4, pinLength));
  return '•'.repeat(safeLen);
}

function normalizeKocProdiScope(val: unknown): KocProdiScope {
  if (val === 'radiologi' || val === 'trp') return val;
  return 'all';
}

function normalizeAccountRole(val: unknown): 'admin' | 'it' {
  return String(val || '').trim().toLowerCase() === 'it' ? 'it' : 'admin';
}

function toPublicKocAccount(acc: StoredKocAccount): KocAccount {
  return {
    id: acc.id,
    username: acc.username,
    fullName: acc.fullName,
    role: normalizeAccountRole(acc.role),
    prodiScope: normalizeKocProdiScope(acc.prodiScope),
    active: Boolean(acc.active),
    pinMask: acc.pinMask || '••••',
    notes: acc.notes || '',
    createdAt: acc.createdAt,
    updatedAt: acc.updatedAt,
  };
}

async function verifyPocketBaseSuperuserCredentials(
  identity: string,
  password: string
): Promise<{ token: string; record: Record<string, unknown> } | null> {
  try {
    const cleanIdentity = identity.trim();
    if (!cleanIdentity || !password) return null;
    const resp = await fetch(
      `${getPocketBaseServerUrl()}/api/collections/_superusers/auth-with-password`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identity: cleanIdentity, password }),
        signal: AbortSignal.timeout(3000),
      }
    );
    if (!resp.ok) return null;
    const json = (await resp.json()) as {
      token?: string;
      record?: Record<string, unknown>;
    };
    if (!json.token || !json.record) return null;
    return { token: json.token, record: json.record };
  } catch {
    return null;
  }
}

async function fetchKocAccountsFromPocketBase(): Promise<StoredKocAccount[] | null> {
  try {
    const resp = await fetch(
      `${getPocketBaseServerUrl()}/api/collections/koc_accounts/records?perPage=200`,
      {
        method: 'GET',
        signal: AbortSignal.timeout(2500),
      }
    );
    if (!resp.ok) return null;
    const json = (await resp.json()) as { items?: Array<Record<string, unknown>> };
    const items = Array.isArray(json.items) ? json.items : [];
    const mapped: StoredKocAccount[] = [];
    for (const item of items) {
      const id = String(item.docKey || item.id || '').trim();
      const username = String(item.username || '').trim();
      const pinHash = String(item.pinHash || '').trim();
      const pinSalt = String(item.pinSalt || '').trim();
      if (!id || !username || !pinHash || !pinSalt) continue;
      mapped.push({
        id,
        username,
        fullName: String(item.fullName || item.displayName || username).trim(),
        role: normalizeAccountRole(item.role),
        prodiScope: normalizeKocProdiScope(item.prodiScope),
        active: item.active !== false,
        pinMask: String(item.pinMask || '••••'),
        notes: String(item.notes || ''),
        pinHash,
        pinSalt,
        createdAt: String(item.createdAt || item.created || new Date().toISOString()),
        updatedAt: String(item.updatedAt || item.updated || new Date().toISOString()),
      });
    }
    return mapped;
  } catch {
    return null;
  }
}

async function syncKocAccountsWithPocketBase(): Promise<StoredKocAccount[]> {
  const pbList = await fetchKocAccountsFromPocketBase();
  if (!pbList || pbList.length === 0) {
    return store.kocAccounts;
  }
  const byId = new Map<string, StoredKocAccount>();
  for (const localAcc of store.kocAccounts) {
    byId.set(localAcc.id, localAcc);
  }
  let changed = false;
  for (const pbAcc of pbList) {
    const existing =
      byId.get(pbAcc.id) ||
      Array.from(byId.values()).find(
        (item) => item.username.toLowerCase() === pbAcc.username.toLowerCase()
      );
    if (!existing) {
      byId.set(pbAcc.id, pbAcc);
      changed = true;
    } else {
      const existingTs = Date.parse(existing.updatedAt || '') || 0;
      const pbTs = Date.parse(pbAcc.updatedAt || '') || 0;
      if (pbTs > existingTs) {
        byId.set(existing.id, { ...pbAcc, id: existing.id });
        changed = true;
      }
    }
  }
  if (changed) {
    store.kocAccounts = Array.from(byId.values());
    saveStore();
  }
  return store.kocAccounts;
}

async function upsertKocAccountOnPocketBaseServer(
  account: StoredKocAccount,
  actor?: AuthUser
): Promise<void> {
  try {
    const baseUrl = `${getPocketBaseServerUrl()}/api/collections/koc_accounts/records`;
    const filter = encodeURIComponent(`docKey="${account.id.replace(/"/g, '\\"')}"`);
    const findResp = await fetch(`${baseUrl}?perPage=1&filter=${filter}`, {
      method: 'GET',
      signal: AbortSignal.timeout(2500),
    });
    const payload = {
      docKey: account.id,
      username: account.username,
      fullName: account.fullName,
      role: normalizeAccountRole(account.role),
      prodiScope: account.prodiScope,
      active: account.active,
      pinHash: account.pinHash,
      pinSalt: account.pinSalt,
      pinMask: account.pinMask || '••••',
      notes: account.notes || '',
      updatedByUid: actor?.id || 'superadmin',
      updatedByEmail: actor?.username || 'superadmin',
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
    };

    if (findResp.ok) {
      const found = (await findResp.json()) as { items?: Array<{ id: string }> };
      const existingPbId = found.items?.[0]?.id;
      if (existingPbId) {
        await fetch(`${baseUrl}/${encodeURIComponent(existingPbId)}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(2500),
        });
        return;
      }
    }

    await fetch(baseUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(2500),
    });
  } catch {
    // PocketBase offline; local store remains authoritative and will sync later
  }
}

async function deleteKocAccountOnPocketBaseServer(docKey: string): Promise<void> {
  try {
    const baseUrl = `${getPocketBaseServerUrl()}/api/collections/koc_accounts/records`;
    const filter = encodeURIComponent(`docKey="${docKey.replace(/"/g, '\\"')}"`);
    const findResp = await fetch(`${baseUrl}?perPage=5&filter=${filter}`, {
      method: 'GET',
      signal: AbortSignal.timeout(2500),
    });
    if (!findResp.ok) return;
    const found = (await findResp.json()) as { items?: Array<{ id: string }> };
    for (const item of found.items || []) {
      await fetch(`${baseUrl}/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
        signal: AbortSignal.timeout(2500),
      });
    }
  } catch {
    // PocketBase offline; local store delete already persisted
  }
}

// Express + HTTP + WebSocket setup
const app = express();
app.use(express.json({ limit: '10mb' }));

const server = http.createServer(app);
const wss = new WebSocketServer({ noServer: true });

interface WsClientMeta {
  user?: AuthUser;
  studentNim?: string;
  monitor?: boolean;
}

const wsClients = new Map<WebSocket, WsClientMeta>();

server.on('upgrade', (request, socket, head) => {
  const url = request.url || '';
  if (url.startsWith('/ws')) {
    wss.handleUpgrade(request, socket, head, (ws) => {
      wss.emit('connection', ws, request);
    });
  } else if (url.startsWith('/__vite_ws')) {
    // Let Vite middleware handle its own dev WebSocket cleanly
    return;
  } else {
    socket.destroy();
  }
});

wss.on('connection', (ws) => {
  wsClients.set(ws, {});

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString()) as {
        type: string;
        token?: string;
        nim?: string;
      };
      if (msg.type === 'auth' && msg.token) {
        const user = verifyToken(msg.token);
        if (user) {
          wsClients.set(ws, { user });
          ws.send(
            JSON.stringify({
              type: 'state:sync',
              payload: buildStateForUser(user),
            })
          );
        }
      } else if (msg.type === 'subscribe_student' && msg.nim) {
        const cleanNim = String(msg.nim).trim();
        wsClients.set(ws, { studentNim: cleanNim });
        ws.send(
          JSON.stringify({
            type: 'student:portal_data',
            payload: buildParticipantPortalData(cleanNim),
          })
        );
      } else if (msg.type === 'subscribe_monitor') {
        wsClients.set(ws, { monitor: true });
        ws.send(
          JSON.stringify({
            type: 'monitor:sync',
            payload: buildPublicMonitorData(),
          })
        );
      }
    } catch {
      // Ignore malformed client message
    }
  });

  ws.on('close', () => {
    wsClients.delete(ws);
  });
});

function broadcastStateToAuthed() {
  let monitorPayload: PublicMonitorPayload | null = null;
  for (const [client, meta] of wsClients.entries()) {
    if (client.readyState !== WebSocket.OPEN) continue;
    if (meta.user) {
      client.send(
        JSON.stringify({
          type: 'state:sync',
          payload: buildStateForUser(meta.user),
        })
      );
    } else if (meta.monitor) {
      if (!monitorPayload) monitorPayload = buildPublicMonitorData();
      client.send(
        JSON.stringify({
          type: 'monitor:sync',
          payload: monitorPayload,
        })
      );
    }
  }
}

function broadcastTimer(prodiId: ProdiId) {
  const timer = store.timers[prodiId];
  const msg = JSON.stringify({
    type: 'timer:update',
    prodiId,
    timer,
  });
  for (const [client, meta] of wsClients.entries()) {
    if (client.readyState !== WebSocket.OPEN) continue;
    if (meta.user || meta.monitor) {
      client.send(msg);
    }
  }
}

function broadcastNotification(notification: ParticipantNotification) {
  for (const [client, meta] of wsClients.entries()) {
    if (client.readyState !== WebSocket.OPEN) continue;
    if (meta.user && meta.user.role === 'admin') {
      client.send(
        JSON.stringify({
          type: 'notification:created',
          notification,
        })
      );
    } else if (
      meta.studentNim &&
      meta.studentNim.toLowerCase() === notification.nim.trim().toLowerCase()
    ) {
      client.send(
        JSON.stringify({
          type: 'notification:created',
          notification,
        })
      );
      client.send(
        JSON.stringify({
          type: 'student:portal_data',
          payload: buildParticipantPortalData(meta.studentNim),
        })
      );
    }
  }
}

function broadcastPauseLog(pauseLog: PauseIncidentLog) {
  const payload = JSON.stringify({
    type: 'pause_log:updated',
    pauseLog,
  });
  for (const [client, meta] of wsClients.entries()) {
    if (client.readyState !== WebSocket.OPEN || !meta.user) continue;
    if (
      meta.user.role === 'admin' ||
      meta.user.role === 'it' ||
      normalizeProdiId(meta.user.prodiId) === normalizeProdiId(pauseLog.prodiId)
    ) {
      client.send(payload);
    }
  }
}

// Authoritative Server Timer Engine
let bellSequence = 1;
const warning1mEmittedByProdi: Record<ProdiId, string> = {
  radiologi: '',
  trp: '',
};

function emitBell(timer: TimerState, type: BellEventType) {
  bellSequence++;
  timer.lastBellEvent = { type, seq: bellSequence };
}

function anchorRunningPhase(timer: TimerState, durationSeconds: number, nowMs: number = Date.now()) {
  const safeDuration = Math.max(0, Math.round(durationSeconds));
  timer.status = 'RUNNING';
  timer.rotation = timer.currentRotation;
  timer.startedAt = nowMs;
  timer.phaseDurationSeconds = derivePhaseDurationSeconds(timer);
  timer.remainingSecondsOnPause = safeDuration;
  timer.remainingSeconds = safeDuration;
  timer.lastUpdatedAt = nowMs;
}

function anchorStoppedPhase(
  timer: TimerState,
  status: 'IDLE' | 'PAUSED' | 'FINISHED',
  frozenRemainingSeconds: number,
  nowMs: number = Date.now()
) {
  const safeRemaining = status === 'FINISHED' ? 0 : Math.max(0, Math.round(frozenRemainingSeconds));
  timer.status = status;
  timer.rotation = timer.currentRotation;
  timer.startedAt = 0;
  timer.phaseDurationSeconds =
    status === 'FINISHED'
      ? 0
      : status === 'IDLE'
        ? Math.max(0, Math.round(timer.readDuration || 60))
        : typeof timer.phaseDurationSeconds === 'number' && timer.phaseDurationSeconds > 0
          ? timer.phaseDurationSeconds
          : derivePhaseDurationSeconds({
              phase: timer.previousPhase ?? timer.phase,
              readDuration: timer.readDuration,
              examDuration: timer.examDuration,
              transitionDuration: timer.transitionDuration,
            });
  timer.remainingSecondsOnPause = safeRemaining;
  timer.remainingSeconds = safeRemaining;
  timer.lastUpdatedAt = nowMs;
}

function getCurrentServerRemainingSeconds(timer: TimerState, nowMs: number = Date.now()): number {
  if (
    timer.phase === 'IDLE' ||
    timer.phase === 'PAUSED' ||
    timer.phase === 'FINISHED'
  ) {
    return timer.phase === 'FINISHED'
      ? 0
      : Math.max(0, Math.round(timer.remainingSecondsOnPause ?? timer.remainingSeconds));
  }
  const anchor = Math.max(0, Math.round(timer.remainingSecondsOnPause ?? timer.remainingSeconds));
  const startedAt = typeof timer.startedAt === 'number' && timer.startedAt > 0 ? timer.startedAt : 0;
  if (!startedAt) return Math.max(0, Math.round(timer.remainingSeconds));
  const elapsed = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  return Math.max(0, anchor - elapsed);
}

function tickTimers() {
  const nowMs = Date.now();
  const prodis: ProdiId[] = ['radiologi', 'trp'];
  for (const prodiId of prodis) {
    const timer = store.timers[prodiId];
    if (
      timer.phase === 'IDLE' ||
      timer.phase === 'PAUSED' ||
      timer.phase === 'FINISHED'
    ) {
      continue;
    }

    // Ensure running timer always has a valid startedAt anchor
    if (!timer.startedAt || timer.startedAt <= 0) {
      anchorRunningPhase(timer, timer.remainingSeconds, nowMs);
    }

    const nextRemaining = getCurrentServerRemainingSeconds(timer, nowMs);
    const prevRemaining = timer.remainingSeconds;

    if (nextRemaining > 0) {
      timer.remainingSeconds = nextRemaining;
      timer.lastUpdatedAt = nowMs;

      // Check 2-minute warning threshold (120 seconds) during EXAM
      if (timer.phase === 'EXAM' && nextRemaining <= 120) {
        timer.phase = 'WARNING';
        anchorRunningPhase(timer, nextRemaining, nowMs);
        emitBell(timer, 'WARNING_2M');
        broadcastTimer(prodiId);
        saveStore();
        continue;
      }

      // Check 1-minute warning threshold (exact 01:00 remaining) during EXAM / WARNING — strictly once per rotation
      const rotationWarnKey = `${timer.currentRotation}`;
      if (
        (timer.phase === 'EXAM' || timer.phase === 'WARNING') &&
        timer.examDuration > 60 &&
        prevRemaining > 60 &&
        nextRemaining <= 60 &&
        warning1mEmittedByProdi[prodiId] !== rotationWarnKey
      ) {
        warning1mEmittedByProdi[prodiId] = rotationWarnKey;
        emitBell(timer, 'WARNING_1M');
        broadcastTimer(prodiId);
        saveStore();
        continue;
      }

      if (
        nextRemaining !== prevRemaining &&
        (timer.phase === 'EXAM' || timer.phase === 'WARNING') &&
        nextRemaining >= 1 &&
        nextRemaining <= 10
      ) {
        // Per-second alert during final 10 seconds of exam before room transition
        emitBell(timer, 'COUNTDOWN_TICK');
      }

      if (nextRemaining !== prevRemaining) {
        broadcastTimer(prodiId);
      }
      continue;
    }

    // remainingSeconds reached 0 — execute phase/rotation transition with fresh startedAt anchor
    if (timer.phase === 'READING') {
      timer.phase = timer.examDuration <= 120 ? 'WARNING' : 'EXAM';
      anchorRunningPhase(timer, timer.examDuration, nowMs);
      emitBell(timer, 'START_EXAM');
      broadcastTimer(prodiId);
      saveStore();
    } else if (timer.phase === 'EXAM' || timer.phase === 'WARNING') {
      if (timer.currentRotation >= timer.totalRotations) {
        timer.phase = 'FINISHED';
        anchorStoppedPhase(timer, 'FINISHED', 0, nowMs);
        emitBell(timer, 'ALL_DONE');
        broadcastTimer(prodiId);
        saveStore();
      } else if (timer.autoAdvanceRotation) {
        timer.phase = 'TRANSITION';
        anchorRunningPhase(timer, timer.transitionDuration, nowMs);
        emitBell(timer, 'TIME_UP');
        broadcastTimer(prodiId);
        saveStore();
      } else {
        timer.phase = 'PAUSED';
        timer.previousPhase = null;
        timer.pausedBy = null;
        anchorStoppedPhase(timer, 'PAUSED', 0, nowMs);
        emitBell(timer, 'TIME_UP');
        broadcastTimer(prodiId);
        saveStore();
      }
    } else if (timer.phase === 'TRANSITION') {
      timer.currentRotation += 1;
      warning1mEmittedByProdi[prodiId] = '';
      timer.phase = 'READING';
      anchorRunningPhase(timer, timer.readDuration, nowMs);
      emitBell(timer, 'START_READ');
      broadcastTimer(prodiId);
      saveStore();
    }
  }
}

setInterval(tickTimers, 1000);

// ========================
// AUTH ROUTES
// ========================
app.get('/api/auth/status', (_req, res) => {
  const usingEnvAdmin =
    !store.adminCredential &&
    Boolean(process.env.ADMIN_PIN && process.env.ADMIN_PIN.trim().length > 0);
  const adminConfigured = usingEnvAdmin || Boolean(store.adminCredential);
  const usingEnvSuperAdmin = Boolean(process.env.ADMIN_PIN && process.env.ADMIN_PIN.trim().length > 0);
  const superAdminConfigured = usingEnvSuperAdmin || Boolean(store.superAdminCredential);
  res.json({ adminConfigured, usingEnvAdmin, superAdminConfigured, usingEnvSuperAdmin });
});

app.get('/api/auth/session', (req, res) => {
  const rawToken = parseCookies(req).osce_session || '';
  if (!rawToken) {
    res.json({ authenticated: false });
    return;
  }
  const user = verifyToken(rawToken);
  if (!user) {
    clearSessionCookie(req, res);
    res.json({ authenticated: false });
    return;
  }
  if (user.role === 'examiner' && !user.isSharedExaminer) {
    const exists = store.examiners.some((e) => e.id === user.id);
    if (!exists) {
      clearSessionCookie(req, res);
      res.json({ authenticated: false });
      return;
    }
  }
  res.json({ authenticated: true, token: rawToken, user });
});

app.post('/api/auth/logout', (req, res) => {
  clearSessionCookie(req, res);
  res.json({ ok: true });
});

app.post('/api/auth/claim-admin', (req, res) => {
  const envPin = (process.env.ADMIN_PIN || '').trim();
  if (envPin || store.adminCredential) {
    res.status(409).json({ error: 'Akun Admin / KOC sudah terdaftar.' });
    return;
  }

  const { prodiId, username, pin } = req.body as {
    prodiId?: ProdiId;
    username?: string;
    pin?: string;
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Pilih Program Studi yang valid.' });
    return;
  }
  const cleanUser = String(username || '').trim();
  const cleanPin = String(pin || '').trim();
  if (cleanUser.length < 3 || cleanPin.length < 4) {
    res.status(400).json({ error: 'Username minimal 3 karakter dan PIN minimal 4 karakter.' });
    return;
  }

  const { hash, salt } = hashPin(cleanPin);
  store.adminCredential = {
    username: cleanUser,
    pinHash: hash,
    pinSalt: salt,
    claimedAt: new Date().toISOString(),
  };
  saveStore();

  const user: AuthUser = {
    id: 'admin-koc',
    name: `KOC (${cleanUser})`,
    username: cleanUser,
    role: 'admin',
    prodiId,
  };
  const token = signToken(user);
  setSessionCookie(req, res, token);
  res.json({ token, user });
});

app.post('/api/auth/claim-superadmin', (req, res) => {
  const envPin = (process.env.ADMIN_PIN || '').trim();
  if (envPin || store.superAdminCredential) {
    res.status(409).json({ error: 'Akun Super Admin sudah dikonfigurasi.' });
    return;
  }

  const { username, pin } = (req.body || {}) as {
    username?: string;
    pin?: string;
  };
  const cleanUser = String(username || '').trim();
  const cleanPin = String(pin || '').trim();
  if (cleanUser.length < 3 || cleanPin.length < 4) {
    res.status(400).json({ error: 'Username minimal 3 karakter dan PIN/Password minimal 4 karakter.' });
    return;
  }

  const { hash, salt } = hashPin(cleanPin);
  store.superAdminCredential = {
    username: cleanUser,
    pinHash: hash,
    pinSalt: salt,
    claimedAt: new Date().toISOString(),
  };
  saveStore();

  const user: AuthUser = {
    id: 'superadmin-local',
    name: `Super Admin (${cleanUser})`,
    username: cleanUser,
    role: 'admin',
    prodiId: 'radiologi',
    isSuperAdmin: true,
  };
  const token = signToken(user);
  res.json({ token, user });
});

app.post('/api/auth/superadmin-login', async (req, res) => {
  const { username, password } = (req.body || {}) as {
    username?: string;
    password?: string;
  };
  const cleanUser = String(username || '').trim();
  const cleanPass = String(password || '').trim();

  if (!cleanUser || !cleanPass) {
    res.status(400).json({ error: 'Username dan Password/PIN Super Admin wajib diisi.' });
    return;
  }

  // 1. Always verify against PocketBase _superusers first when available
  const pbSuperuser = await verifyPocketBaseSuperuserCredentials(cleanUser, cleanPass);
  if (pbSuperuser) {
    const emailOrName = String(pbSuperuser.record.email || pbSuperuser.record.username || cleanUser);
    const user: AuthUser = {
      id: `superadmin-pb-${String(pbSuperuser.record.id || 'root')}`,
      name: `Super Admin (${emailOrName})`,
      username: emailOrName,
      role: 'admin',
      prodiId: 'radiologi',
      isSuperAdmin: true,
    };
    const token = signToken(user);
    res.json({
      token,
      user,
      pbAuth: pbSuperuser,
    });
    return;
  }

  // 2. Check environment ADMIN_PIN & ADMIN_USERNAME
  const envPin = (process.env.ADMIN_PIN || '').trim();
  const envUser = (process.env.ADMIN_USERNAME || '').trim();
  if (envPin) {
    const userOk = envUser
      ? timingSafeStringEqual(cleanUser.toLowerCase(), envUser.toLowerCase())
      : true;
    const pinOk = timingSafeStringEqual(cleanPass, envPin);
    if (userOk && pinOk) {
      const user: AuthUser = {
        id: 'superadmin-env',
        name: `Super Admin (${cleanUser})`,
        username: cleanUser,
        role: 'admin',
        prodiId: 'radiologi',
        isSuperAdmin: true,
      };
      const token = signToken(user);
      res.json({ token, user });
      return;
    }
  }

  // 3. Check locally claimed Super Admin credential (if ADMIN_PIN env not set)
  if (store.superAdminCredential) {
    const userOk = timingSafeStringEqual(
      cleanUser.toLowerCase(),
      store.superAdminCredential.username.toLowerCase()
    );
    const pinOk = verifyPin(
      cleanPass,
      store.superAdminCredential.pinSalt,
      store.superAdminCredential.pinHash
    );
    if (userOk && pinOk) {
      const user: AuthUser = {
        id: 'superadmin-local',
        name: `Super Admin (${store.superAdminCredential.username})`,
        username: store.superAdminCredential.username,
        role: 'admin',
        prodiId: 'radiologi',
        isSuperAdmin: true,
      };
      const token = signToken(user);
      res.json({ token, user });
      return;
    }
  }

  res.status(401).json({
    error: 'Username atau Password/PIN Super Admin tidak valid.',
  });
});

app.post('/api/auth/login', async (req, res) => {
  const { prodiId, role, username, pin } = req.body as {
    prodiId?: ProdiId;
    role?: UserRole;
    username?: string;
    pin?: string;
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }
  if (role !== 'admin' && role !== 'examiner' && role !== 'it') {
    res.status(400).json({ error: 'Peran pengguna tidak valid.' });
    return;
  }

  const cleanUser = String(username || '').trim();
  const cleanPin = String(pin || '').trim();
  if (!cleanUser || !cleanPin) {
    res.status(400).json({ error: 'Username dan PIN wajib diisi.' });
    return;
  }

  if (role === 'it') {
    // 1. Check PocketBase / stored IT accounts in `koc_accounts` (role === 'it')
    const syncedAccounts = await syncKocAccountsWithPocketBase();
    const registeredItAccounts = syncedAccounts.filter(
      (acc) => normalizeAccountRole(acc.role) === 'it'
    );

    if (registeredItAccounts.length > 0) {
      const matched = registeredItAccounts.find(
        (acc) => acc.username.toLowerCase() === cleanUser.toLowerCase()
      );
      if (matched) {
        if (!verifyPin(cleanPin, matched.pinSalt, matched.pinHash)) {
          res.status(401).json({ error: 'Username atau PIN Tim IT tidak sesuai.' });
          return;
        }
        if (!matched.active) {
          res.status(403).json({
            error: 'Akun Tim IT ini sedang dinonaktifkan oleh Super Admin.',
          });
          return;
        }
        const scope = normalizeKocProdiScope(matched.prodiScope);
        if (scope !== 'all' && scope !== prodiId) {
          const allowedLabel = scope === 'radiologi' ? 'Prodi Radiologi' : 'Prodi TRP';
          res.status(403).json({
            error: `Akun Tim IT ini hanya terdaftar untuk ${allowedLabel}.`,
          });
          return;
        }
        const user: AuthUser = {
          id: matched.id,
          name: matched.fullName
            ? `${matched.fullName} (${matched.username})`
            : `Tim IT (${matched.username})`,
          username: matched.username,
          role: 'it',
          prodiId,
          isSuperAdmin: false,
        };
        const token = signToken(user);
        setSessionCookie(req, res, token);
        res.json({ token, user });
        return;
      }
    }

    // 2. Check environment variables IT_USERNAME and IT_PIN
    const envItPin = (process.env.IT_PIN || '').trim();
    const envItUser = (process.env.IT_USERNAME || 'it').trim();
    if (envItPin) {
      const userMatches = timingSafeStringEqual(
        cleanUser.toLowerCase(),
        envItUser.toLowerCase()
      );
      const pinMatches = timingSafeStringEqual(cleanPin, envItPin);
      if (!userMatches || !pinMatches) {
        res.status(401).json({ error: 'Username atau PIN Tim IT tidak sesuai.' });
        return;
      }
      const user: AuthUser = {
        id: 'tim-it-env',
        name: `Tim IT (${envItUser})`,
        username: envItUser,
        role: 'it',
        prodiId,
        isSuperAdmin: false,
      };
      const token = signToken(user);
      setSessionCookie(req, res, token);
      res.json({ token, user });
      return;
    }

    // 3. Default IT fallback (username: it / PIN configured via hashed default when neither IT_PIN nor PocketBase IT account exists)
    if (registeredItAccounts.length === 0) {
      const expectedDefaultUser = (process.env.IT_USERNAME || DEFAULT_IT_CREDENTIAL.username).trim();
      const userMatches = timingSafeStringEqual(
        cleanUser.toLowerCase(),
        expectedDefaultUser.toLowerCase()
      );
      const pinMatches = verifyPin(
        cleanPin,
        DEFAULT_IT_CREDENTIAL.pinSalt,
        DEFAULT_IT_CREDENTIAL.pinHash
      );
      if (userMatches && pinMatches) {
        const user: AuthUser = {
          id: 'tim-it-default',
          name: `Tim IT (${expectedDefaultUser})`,
          username: expectedDefaultUser,
          role: 'it',
          prodiId,
          isSuperAdmin: false,
        };
        const token = signToken(user);
        setSessionCookie(req, res, token);
        res.json({ token, user });
        return;
      }
    }

    res.status(401).json({ error: 'Username atau PIN Tim IT tidak sesuai.' });
    return;
  }

  if (role === 'admin') {
    // Sync registered KOC accounts from PocketBase `koc_accounts` when reachable
    const registeredKocAccounts = (await syncKocAccountsWithPocketBase()).filter(
      (acc) => normalizeAccountRole(acc.role) === 'admin'
    );

    if (registeredKocAccounts.length > 0) {
      const matched = registeredKocAccounts.find(
        (acc) => acc.username.toLowerCase() === cleanUser.toLowerCase()
      );
      if (!matched || !verifyPin(cleanPin, matched.pinSalt, matched.pinHash)) {
        res.status(401).json({ error: 'Username atau PIN KOC tidak sesuai.' });
        return;
      }
      if (!matched.active) {
        res.status(403).json({
          error: 'Akun KOC ini sedang dinonaktifkan oleh Super Admin.',
        });
        return;
      }
      const scope = normalizeKocProdiScope(matched.prodiScope);
      if (scope !== 'all' && scope !== prodiId) {
        const allowedLabel = scope === 'radiologi' ? 'Prodi Radiologi' : 'Prodi TRP';
        res.status(403).json({
          error: `Akun KOC ini hanya terdaftar untuk ${allowedLabel}.`,
        });
        return;
      }

      const user: AuthUser = {
        id: matched.id,
        name: matched.fullName ? `${matched.fullName} (${matched.username})` : `KOC (${matched.username})`,
        username: matched.username,
        role: 'admin',
        prodiId,
        isSuperAdmin: false,
      };
      const token = signToken(user);
      setSessionCookie(req, res, token);
      res.json({ token, user });
      return;
    }

    // First-install fallback when koc_accounts collection is still empty
    if (store.adminCredential) {
      const userMatches = timingSafeStringEqual(
        cleanUser.toLowerCase(),
        store.adminCredential.username.toLowerCase()
      );
      const pinMatches = verifyPin(
        cleanPin,
        store.adminCredential.pinSalt,
        store.adminCredential.pinHash
      );
      if (!userMatches || !pinMatches) {
        res.status(401).json({ error: 'Username atau PIN Admin / KOC salah.' });
        return;
      }

      const user: AuthUser = {
        id: 'admin-koc',
        name: `KOC (${store.adminCredential.username})`,
        username: store.adminCredential.username,
        role: 'admin',
        prodiId,
      };
      const token = signToken(user);
      setSessionCookie(req, res, token);
      res.json({ token, user });
      return;
    }

    const envPin = (process.env.ADMIN_PIN || '').trim();
    const envUser = (process.env.ADMIN_USERNAME || '').trim();

    if (envPin) {
      const userMatches = envUser
        ? timingSafeStringEqual(cleanUser.toLowerCase(), envUser.toLowerCase())
        : true;
      const pinMatches = timingSafeStringEqual(cleanPin, envPin);
      if (!userMatches || !pinMatches) {
        res.status(401).json({ error: 'Username atau PIN Admin / KOC salah.' });
        return;
      }
      const user: AuthUser = {
        id: 'admin-koc',
        name: `KOC (${cleanUser})`,
        username: cleanUser,
        role: 'admin',
        prodiId,
      };
      const token = signToken(user);
      setSessionCookie(req, res, token);
      res.json({ token, user });
      return;
    }

    res.status(400).json({ error: 'Admin / KOC belum diaktivasi.' });
    return;
  }

  // Examiner login (supports both individual plotted accounts and the single shared 'dosen' account)
  const examiner = store.examiners.find(
    (e) => e.username.toLowerCase() === cleanUser.toLowerCase()
  );
  if (examiner) {
    if (!verifyPin(cleanPin, examiner.pinSalt, examiner.pinHash)) {
      res.status(401).json({ error: 'Username atau PIN Dosen Penguji tidak sesuai.' });
      return;
    }
    const user: AuthUser = {
      id: examiner.id,
      name: examiner.name,
      username: examiner.username,
      role: 'examiner',
      prodiId,
      isSharedExaminer: false,
    };
    const token = signToken(user);
    setSessionCookie(req, res, token);
    res.json({ token, user });
    return;
  }

  const shared = store.sharedExaminerCredential;
  if (
    timingSafeStringEqual(cleanUser.toLowerCase(), shared.username.toLowerCase()) &&
    verifyPin(cleanPin, shared.pinSalt, shared.pinHash)
  ) {
    const user: AuthUser = {
      id: 'exm-shared-dosen',
      name: shared.name,
      username: shared.username,
      role: 'examiner',
      prodiId,
      isSharedExaminer: true,
    };
    const token = signToken(user);
    setSessionCookie(req, res, token);
    res.json({ token, user });
    return;
  }

  res.status(401).json({ error: 'Username atau PIN Dosen Penguji tidak sesuai.' });
});

app.post('/api/auth/pocketbase-admin-session', async (req, res) => {
  const { pbToken, collectionName } = (req.body || {}) as {
    pbToken?: string;
    collectionName?: string;
  };
  if (!pbToken || typeof pbToken !== 'string') {
    res.status(400).json({ error: 'Token sesi Admin PocketBase wajib disertakan.' });
    return;
  }
  const verified = await verifyPocketBaseAuthToken(pbToken, collectionName);
  if (!verified) {
    res.status(401).json({
      error: 'Sesi Admin PocketBase tidak valid atau server PocketBase belum dapat dijangkau.',
    });
    return;
  }
  const user: AuthUser = {
    id: `pb-admin-${verified.id}`,
    name: `Admin (${verified.email})`,
    username: verified.email,
    role: 'admin',
    prodiId: 'radiologi',
    isSuperAdmin: verified.collectionName === '_superusers',
  };
  const token = signToken(user);
  res.json({ token, user });
});

app.put('/api/admin/koc-credential', requireAuth, requireAdmin, (req, res) => {
  const { username, pin, resetToStandard } = req.body as {
    username?: string;
    pin?: string;
    resetToStandard?: boolean;
  };

  if (resetToStandard) {
    store.adminCredential = { ...DEFAULT_TEMP_ADMIN, claimedAt: new Date().toISOString() };
    saveStore();
    res.json({ ok: true, username: store.adminCredential.username });
    return;
  }

  const cleanUser = String(username || store.adminCredential?.username || 'KOC').trim();
  const cleanPin = String(pin || '').trim();
  if (cleanUser.length < 2) {
    res.status(400).json({ error: 'Username KOC minimal 2 karakter.' });
    return;
  }
  if (cleanPin && cleanPin.length < 4) {
    res.status(400).json({ error: 'PIN KOC minimal 4 karakter.' });
    return;
  }

  const current = store.adminCredential ?? { ...DEFAULT_TEMP_ADMIN };
  const nextCred: AdminCredential = cleanPin
    ? (() => {
        const { hash, salt } = hashPin(cleanPin);
        return {
          username: cleanUser,
          pinHash: hash,
          pinSalt: salt,
          claimedAt: new Date().toISOString(),
        };
      })()
    : {
        ...current,
        username: cleanUser,
      };

  store.adminCredential = nextCred;
  saveStore();
  res.json({ ok: true, username: nextCred.username });
});

// ========================
// SUPER ADMIN: MANAJEMEN AKUN KOC (koc_accounts)
// ========================
app.get('/api/admin/koc-accounts', requireAuth, requireSuperAdmin, async (_req, res) => {
  const synced = await syncKocAccountsWithPocketBase();
  res.json({
    accounts: synced.map(toPublicKocAccount),
  });
});

app.post('/api/admin/koc-accounts', requireAuth, requireSuperAdmin, async (req: AuthedRequest, res) => {
  const { username, fullName, role, prodiScope, pin, active, notes } = (req.body || {}) as {
    username?: string;
    fullName?: string;
    role?: 'admin' | 'it';
    prodiScope?: KocProdiScope;
    pin?: string;
    active?: boolean;
    notes?: string;
  };

  const cleanUser = String(username || '').trim().slice(0, 64);
  const cleanFullName = String(fullName || '').trim().slice(0, 120);
  const cleanPin = String(pin || '').trim();

  if (cleanUser.length < 2) {
    res.status(400).json({ error: 'Username KOC minimal 2 karakter.' });
    return;
  }
  if (!/^[a-zA-Z0-9._-]+$/.test(cleanUser)) {
    res.status(400).json({ error: 'Username KOC hanya boleh berisi huruf, angka, titik, garis bawah, atau tanda hubung.' });
    return;
  }
  if (!cleanFullName) {
    res.status(400).json({ error: 'Nama Lengkap / Keterangan Prodi wajib diisi.' });
    return;
  }
  if (cleanPin.length < 4 || cleanPin.length > 32) {
    res.status(400).json({ error: 'PIN KOC wajib minimal 4 karakter.' });
    return;
  }

  const duplicate = store.kocAccounts.some(
    (a) => a.username.toLowerCase() === cleanUser.toLowerCase()
  );
  if (duplicate) {
    res.status(409).json({ error: `Username "${cleanUser}" sudah terdaftar.` });
    return;
  }

  const { hash, salt } = hashPin(cleanPin);
  const nowIso = new Date().toISOString();
  const safeRole = normalizeAccountRole(role);
  const safeId = `${safeRole === 'it' ? 'it' : 'koc'}_${cleanUser.toLowerCase().replace(/[^a-z0-9_-]+/g, '_')}_${crypto.randomUUID().slice(0, 6)}`;
  const newAcc: StoredKocAccount = {
    id: safeId,
    username: cleanUser,
    fullName: cleanFullName,
    role: safeRole,
    prodiScope: normalizeKocProdiScope(prodiScope),
    active: active !== false,
    pinMask: buildPinMask(cleanPin.length),
    notes: String(notes || '').trim().slice(0, 250),
    pinHash: hash,
    pinSalt: salt,
    createdAt: nowIso,
    updatedAt: nowIso,
  };

  store.kocAccounts.push(newAcc);
  saveStore();
  await upsertKocAccountOnPocketBaseServer(newAcc, req.user);

  res.status(201).json({
    account: toPublicKocAccount(newAcc),
  });
});

app.put('/api/admin/koc-accounts/:id', requireAuth, requireSuperAdmin, async (req: AuthedRequest, res) => {
  const targetId = String(req.params.id || '').trim();
  const idx = store.kocAccounts.findIndex((a) => a.id === targetId);
  if (idx < 0) {
    res.status(404).json({ error: 'Akun KOC tidak ditemukan.' });
    return;
  }

  const { fullName, role, prodiScope, active, pin, notes } = (req.body || {}) as {
    fullName?: string;
    role?: 'admin' | 'it';
    prodiScope?: KocProdiScope;
    active?: boolean;
    pin?: string;
    notes?: string;
  };

  const current = store.kocAccounts[idx];
  const updated: StoredKocAccount = {
    ...current,
    updatedAt: new Date().toISOString(),
  };

  if (typeof fullName === 'string') {
    const cleanFullName = fullName.trim().slice(0, 120);
    if (!cleanFullName) {
      res.status(400).json({ error: 'Nama Lengkap tidak boleh kosong.' });
      return;
    }
    updated.fullName = cleanFullName;
  }

  if (role !== undefined) {
    updated.role = normalizeAccountRole(role);
  }

  if (prodiScope !== undefined) {
    updated.prodiScope = normalizeKocProdiScope(prodiScope);
  }

  if (typeof active === 'boolean') {
    updated.active = active;
  }

  if (typeof notes === 'string') {
    updated.notes = notes.trim().slice(0, 250);
  }

  if (typeof pin === 'string' && pin.trim().length > 0) {
    const cleanPin = pin.trim();
    if (cleanPin.length < 4 || cleanPin.length > 32) {
      res.status(400).json({ error: 'PIN baru wajib minimal 4 karakter.' });
      return;
    }
    const { hash, salt } = hashPin(cleanPin);
    updated.pinHash = hash;
    updated.pinSalt = salt;
    updated.pinMask = buildPinMask(cleanPin.length);
  }

  store.kocAccounts[idx] = updated;
  saveStore();
  await upsertKocAccountOnPocketBaseServer(updated, req.user);

  res.json({
    account: toPublicKocAccount(updated),
  });
});

app.delete('/api/admin/koc-accounts/:id', requireAuth, requireSuperAdmin, async (req, res) => {
  const targetId = String(req.params.id || '').trim();
  const idx = store.kocAccounts.findIndex((a) => a.id === targetId);
  if (idx < 0) {
    res.status(404).json({ error: 'Akun KOC tidak ditemukan.' });
    return;
  }

  const [removed] = store.kocAccounts.splice(idx, 1);
  saveStore();
  await deleteKocAccountOnPocketBaseServer(removed.id);

  res.json({ ok: true, id: removed.id });
});

// ========================
// STATE ROUTE
// ========================
app.get('/api/state', requireAuth, (req: AuthedRequest, res) => {
  res.json(buildStateForUser(req.user!));
});

// ========================
// PUBLIC MONITOR ROUTE (NO LOGIN)
// ========================
app.get('/api/monitor', (_req, res) => {
  res.json(buildPublicMonitorData());
});

// ========================
// PARTICIPANT PORTAL ROUTES
// ========================
app.get('/api/participant/:nim', (req, res) => {
  const nim = String(req.params.nim || '').trim();
  if (!nim) {
    res.status(400).json({ error: 'NIM wajib diisi.' });
    return;
  }
  res.json(buildParticipantPortalData(nim));
});

app.post('/api/participant/:nim/mark-read', (req, res) => {
  const nim = String(req.params.nim || '').trim().toLowerCase();
  let updated = false;
  for (const n of store.notifications) {
    if (n.nim.trim().toLowerCase() === nim && !n.readByStudent) {
      n.readByStudent = true;
      updated = true;
    }
  }
  if (updated) saveStore();
  res.json({ ok: true });
});

// ========================
// ADMIN: PRODI STATION SETTINGS
// ========================
app.put('/api/admin/prodi-config/:prodiId', requireAuth, requireAdmin, (req, res) => {
  const prodiId = req.params.prodiId as ProdiId;
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }

  const body = req.body as Partial<ProdiConfig>;
  const current = store.prodiConfigs[prodiId];

  const stationsInput = Array.isArray(body.stations) ? body.stations : current.stations;
  if (stationsInput.length < 1 || stationsInput.length > 15) {
    res.status(400).json({ error: 'Jumlah stase aktif harus antara 1 dan 15.' });
    return;
  }

  const sanitizedStations: StationConfig[] = stationsInput.map((st, idx) => {
    const cleanAspects = normalizeActiveAspects(
      Array.isArray(st.activeAspects) ? st.activeAspects : [6]
    );

    const stationId = String(st.id || `${prodiId}-stase-${crypto.randomUUID().slice(0, 8)}`);
    const prevStation = current.stations.find((p) => p.id === stationId);
    const cleanName = String(st.name || `Stase ${idx + 1}`).trim() || `Stase ${idx + 1}`;
    const hasSyncedSource = Boolean(prevStation?.syncedFromQuestionId);
    const changedFromPrev =
      prevStation &&
      (prevStation.name !== cleanName ||
        JSON.stringify([...prevStation.activeAspects].sort((a, b) => a - b)) !==
          JSON.stringify(cleanAspects));

    return {
      id: stationId,
      order: idx + 1,
      name: cleanName,
      activeAspects: cleanAspects,
      syncedFromQuestionId: prevStation?.syncedFromQuestionId ?? null,
      syncedQuestionLabel: prevStation?.syncedQuestionLabel ?? null,
      detectedExamTitle: prevStation?.detectedExamTitle ?? null,
      manuallyOverridden: hasSyncedSource
        ? Boolean(prevStation?.manuallyOverridden || changedFromPrev)
        : false,
      liveExaminerId: prevStation?.liveExaminerId ?? null,
      liveExaminerName: prevStation?.liveExaminerName ?? null,
      liveExaminerReason: prevStation?.liveExaminerReason ?? null,
      liveExaminerUpdatedAt: prevStation?.liveExaminerUpdatedAt ?? null,
    };
  });

  const totalRotations = Math.max(
    sanitizedStations.length + 1,
    Number(body.totalRotations ?? sanitizedStations.length + 1)
  );
  const restStationPosition = Math.min(
    Math.max(1, Number(body.restStationPosition ?? current.restStationPosition)),
    totalRotations
  );
  const defaultCapacity = Math.min(
    50,
    Math.max(1, Number(body.defaultCapacity ?? current.defaultCapacity))
  );
  const divisor: 12 | 14 = body.divisor === 14 ? 14 : 12;
  const nblMethod =
    body.nblMethod !== undefined
      ? normalizeNblMethod(body.nblMethod)
      : normalizeNblMethod(current.nblMethod);
  const passingGrade = Math.min(100, Math.max(1, Number(body.passingGrade ?? 75)));
  const minPassStations = Math.min(
    sanitizedStations.length,
    Math.max(1, Number(body.minPassStations ?? current.minPassStations))
  );

  const examDate = isValidIsoDate(body.examDate)
    ? String(body.examDate).trim()
    : current.examDate || getTodayIsoDate();
  const enabledSessions = normalizeEnabledSessions(
    body.enabledSessions ?? current.enabledSessions
  );
  const activeExamDate =
    body.activeExamDate === ''
      ? ''
      : isValidIsoDate(body.activeExamDate)
        ? String(body.activeExamDate).trim()
        : current.activeExamDate === current.examDate || !current.activeExamDate
          ? examDate
          : current.activeExamDate;
  const activeSession =
    typeof body.activeSession === 'number' &&
    Number.isInteger(body.activeSession) &&
    body.activeSession >= 0 &&
    body.activeSession <= 10
      ? body.activeSession
      : typeof current.activeSession === 'number'
        ? current.activeSession
        : enabledSessions[0] ?? 1;

  const activeQuestionPackage =
    body.activeQuestionPackage !== undefined
      ? normalizeQuestionPackage(body.activeQuestionPackage)
      : normalizeQuestionPackage(current.activeQuestionPackage);

  store.prodiConfigs[prodiId] = {
    ...current,
    totalRotations,
    restStationPosition,
    defaultCapacity,
    divisor,
    nblMethod,
    passingGrade,
    minPassStations,
    examDate,
    enabledSessions,
    activeExamDate,
    activeSession,
    activeQuestionPackage,
    stations: sanitizedStations,
  };

  // Sync default rotation count to timer if timer is IDLE or FINISHED
  if (store.timers[prodiId].phase === 'IDLE' || store.timers[prodiId].phase === 'FINISHED') {
    store.timers[prodiId].totalRotations = totalRotations;
  }

  // Recompute existing scores for this prodi if divisor/passingGrade/aspects changed
  for (const sc of store.scores) {
    if (sc.prodiId === prodiId) {
      const station = sanitizedStations.find((s) => s.id === sc.stationId);
      if (station) {
        const effectiveDivisor = getEffectiveStationDivisor(station.activeAspects, divisor);
        const calc = calculateStationScore(
          sc.aspectScores,
          station.activeAspects,
          effectiveDivisor,
          passingGrade
        );
        sc.divisor = effectiveDivisor;
        sc.totalPoints = calc.totalPoints;
        sc.finalScore = calc.finalScore;
        sc.passedStation = calc.passedStation;
      }
    }
  }

  saveStore();
  broadcastStateToAuthed();
  broadcastTimer(prodiId);
  res.json(store.prodiConfigs[prodiId]);
});

app.put('/api/admin/active-schedule/:prodiId', requireAuth, requireAdminOrIt, (req, res) => {
  const prodiId = req.params.prodiId as ProdiId;
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }

  const { activeExamDate, activeSession, activeQuestionPackage } = req.body as {
    activeExamDate?: string;
    activeSession?: number | string;
    activeQuestionPackage?: QuestionPackageMode | string;
  };

  const current = store.prodiConfigs[prodiId];
  const parsedIncomingDate =
    activeExamDate === undefined
      ? undefined
      : activeExamDate === ''
        ? ''
        : parseFlexibleExamDate(activeExamDate);
  const nextDate =
    parsedIncomingDate !== undefined
      ? parsedIncomingDate
      : current.activeExamDate ?? current.examDate ?? getTodayIsoDate();

  let nextSession =
    typeof current.activeSession === 'number' ? current.activeSession : 1;
  if (activeSession !== undefined) {
    if (activeSession === 0 || String(activeSession).trim() === '0') {
      nextSession = 0;
    } else {
      const parsedSes = parseFlexibleSessionNumber(activeSession);
      if (parsedSes !== undefined) {
        nextSession = parsedSes;
      }
    }
  }

  const nextPackage: QuestionPackageMode =
    activeQuestionPackage !== undefined
      ? normalizeQuestionPackage(activeQuestionPackage)
      : normalizeQuestionPackage(current.activeQuestionPackage);

  store.prodiConfigs[prodiId] = {
    ...current,
    activeExamDate: nextDate,
    activeSession: nextSession,
    activeQuestionPackage: nextPackage,
  };

  // Automatically sync active station questions & rubrics when KOC switches Pre/Post Istirahat package
  if (activeQuestionPackage !== undefined && (nextPackage === 'pre' || nextPackage === 'post')) {
    if (!store.activeQuestionIds[prodiId]) {
      store.activeQuestionIds[prodiId] = {};
    }
    for (const st of store.prodiConfigs[prodiId].stations) {
      const matchedQuestion = resolveActiveQuestionForStation({
        prodiId,
        station: st,
        questionBank: store.questionBank,
        activeQuestionIds: store.activeQuestionIds[prodiId],
        activePackage: nextPackage,
      });
      if (matchedQuestion) {
        store.activeQuestionIds[prodiId][st.id] = matchedQuestion.id;
        syncStationFromActiveQuestion(prodiId, st.id, matchedQuestion);
      }
    }
  }

  // Reconcile activeGroupId so Monitor, KOC, and Examiner Tablets highlight a matching group for the selected schedule
  const matchingGroups = sortGroupsChronologically(
    store.groups.filter(
      (g) =>
        normalizeProdiId(g.prodiId) === prodiId &&
        matchesExamSchedule(g, nextDate, nextSession)
    ),
    nextDate
  );
  const currentActiveId = store.activeGroupIds[prodiId];
  const stillValid =
    currentActiveId && matchingGroups.some((g) => g.id === currentActiveId);
  if (!stillValid) {
    const withStudents = matchingGroups.find((g) =>
      store.students.some((s) => s.groupId === g.id)
    );
    store.activeGroupIds[prodiId] = withStudents?.id ?? matchingGroups[0]?.id ?? null;
  }

  if (
    store.timers[prodiId].phase === 'IDLE' ||
    store.timers[prodiId].phase === 'FINISHED'
  ) {
    store.timers[prodiId].totalRotations = Math.max(
      store.prodiConfigs[prodiId].stations.length + 1,
      store.prodiConfigs[prodiId].totalRotations
    );
  }

  saveStore();
  broadcastStateToAuthed();
  broadcastTimer(prodiId);
  res.json({
    prodiConfig: store.prodiConfigs[prodiId],
    activeQuestionIds: store.activeQuestionIds,
    activeGroupIds: store.activeGroupIds,
  });
});

function normalizeGroupNameKey(name: string): string {
  const trimmed = String(name || '').trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^\d+$/.test(trimmed)) return `kelompok ${trimmed}`;
  return trimmed
    .replace(/^klp\.?\s*/i, 'kelompok ')
    .replace(/^kel\.?\s*/i, 'kelompok ')
    .replace(/^group\s*/i, 'kelompok ')
    .replace(/^grup\s*/i, 'kelompok ');
}

function reconcileProdiScheduleAfterGroupMutation(
  prodiId: ProdiId,
  touchedGroups: Group[] = []
): void {
  const cfg = store.prodiConfigs[prodiId];
  if (!cfg) return;

  const prodiGroups = sortGroupsChronologically(
    store.groups.filter((g) => normalizeProdiId(g.prodiId) === prodiId),
    cfg.activeExamDate || cfg.examDate || ''
  );

  // 1. Ensure enabledSessions includes all sessions present in groups of this prodi
  const sessionSet = new Set<number>(normalizeEnabledSessions(cfg.enabledSessions));
  for (const grp of [...prodiGroups, ...touchedGroups]) {
    const sNum = getItemSessionNumber(grp, 0);
    if (sNum >= 1 && sNum <= 10) sessionSet.add(sNum);
  }
  cfg.enabledSessions = Array.from(sessionSet).sort((a, b) => a - b);

  if (prodiGroups.length === 0) return;

  // 2. Check whether current activeExamDate + activeSession matches any existing group
  const currentActiveDate = isValidIsoDate(cfg.activeExamDate)
    ? cfg.activeExamDate!
    : isValidIsoDate(cfg.examDate)
      ? cfg.examDate!
      : '';
  const currentActiveSess =
    typeof cfg.activeSession === 'number' ? cfg.activeSession : 1;

  const currentMatched = prodiGroups.filter((g) =>
    matchesExamSchedule(g, currentActiveDate, currentActiveSess)
  );

  if (currentMatched.length === 0) {
    // Current schedule points to a stale/empty date or session; align to newly touched group or first chronological group
    const sortedTouched = sortGroupsChronologically(touchedGroups, '');
    const anchor = sortedTouched[0] || prodiGroups[0];
    const anchorDate = getItemExamDate(anchor, '');
    const anchorSess = getItemSessionNumber(anchor, 1);
    if (anchorDate) {
      cfg.examDate = anchorDate;
      cfg.activeExamDate = anchorDate;
    }
    cfg.activeSession = anchorSess;
  } else if (!isValidIsoDate(cfg.examDate) && currentActiveDate) {
    cfg.examDate = currentActiveDate;
  }

  // 3. Reconcile activeGroupId so it points to a valid group on the active schedule
  const effectiveDate = cfg.activeExamDate || '';
  const effectiveSess = typeof cfg.activeSession === 'number' ? cfg.activeSession : 0;
  const activeCandidates = prodiGroups.filter((g) =>
    matchesExamSchedule(g, effectiveDate, effectiveSess)
  );
  const currentActiveId = store.activeGroupIds[prodiId];
  const stillValid =
    currentActiveId && activeCandidates.some((g) => g.id === currentActiveId);

  if (!stillValid) {
    const withStudents = activeCandidates.find((g) =>
      store.students.some((s) => s.groupId === g.id)
    );
    store.activeGroupIds[prodiId] =
      withStudents?.id ?? activeCandidates[0]?.id ?? prodiGroups[0]?.id ?? null;
  }
}

function recomputeStationScores(prodiId: ProdiId, station: StationConfig) {
  const cfg = store.prodiConfigs[prodiId];
  const effectiveDivisor = getEffectiveStationDivisor(station.activeAspects, cfg.divisor);
  for (const sc of store.scores) {
    if (sc.prodiId === prodiId && sc.stationId === station.id) {
      const calc = calculateStationScore(
        sc.aspectScores,
        station.activeAspects,
        effectiveDivisor,
        cfg.passingGrade
      );
      sc.divisor = effectiveDivisor;
      sc.totalPoints = calc.totalPoints;
      sc.finalScore = calc.finalScore;
      sc.passedStation = calc.passedStation;
    }
  }
}

function syncStationFromActiveQuestion(
  prodiId: ProdiId,
  stationId: string,
  question: QuestionItem | null
) {
  const cfg = store.prodiConfigs[prodiId];
  const station = cfg.stations.find((s) => s.id === stationId);
  if (!station) return;

  if (!question) {
    station.syncedFromQuestionId = null;
    station.syncedQuestionLabel = null;
    station.detectedExamTitle = null;
    station.manuallyOverridden = false;
    return;
  }

  const detectedTitle = extractExamTitleFromQuestion(question, station.name);
  const hasSavedAspects =
    Array.isArray(question.activeAspects) && question.activeAspects.length >= 1;
  const detectedAspects = hasSavedAspects
    ? normalizeActiveAspects(question.activeAspects)
    : detectActiveAspectsFromQuestion(question);

  station.name = detectedTitle;
  station.activeAspects = detectedAspects;
  station.syncedFromQuestionId = question.id;
  station.syncedQuestionLabel = question.variantLabel;
  station.detectedExamTitle = detectedTitle;
  station.manuallyOverridden = false;

  recomputeStationScores(prodiId, station);
}

app.post(
  '/api/admin/prodi-config/:prodiId/sync-from-questions',
  requireAuth,
  requireAdmin,
  (req, res) => {
    const prodiId = req.params.prodiId as ProdiId;
    if (prodiId !== 'radiologi' && prodiId !== 'trp') {
      res.status(400).json({ error: 'Program Studi tidak valid.' });
      return;
    }
    const { stationId } = (req.body || {}) as { stationId?: string };
    const cfg = store.prodiConfigs[prodiId];
    const activeMap = store.activeQuestionIds[prodiId] || {};
    let syncedCount = 0;

    for (const st of cfg.stations) {
      if (stationId && st.id !== stationId) continue;
      const qId = activeMap[st.id];
      if (!qId) continue;
      const q = store.questionBank.find((item) => item.id === qId && item.prodiId === prodiId);
      if (q) {
        syncStationFromActiveQuestion(prodiId, st.id, q);
        syncedCount++;
      }
    }

    if (
      store.timers[prodiId].phase === 'IDLE' ||
      store.timers[prodiId].phase === 'FINISHED'
    ) {
      store.timers[prodiId].totalRotations = Math.max(
        cfg.stations.length + 1,
        cfg.totalRotations
      );
    }

    saveStore();
    broadcastStateToAuthed();
    broadcastTimer(prodiId);
    res.json({ syncedCount, prodiConfig: store.prodiConfigs[prodiId] });
  }
);

// ========================
// ADMIN: DOWNLOAD STUDENT EXCEL TEMPLATE
// ========================
app.get('/api/admin/template/students', requireAuth, requireAdmin, async (req, res) => {
  const mode = String(req.query.mode || 'raw');
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'ROAD — Radiology OSCE Assessment Dashboard';

  if (mode === 'grouped') {
    // Sheet 1: Full Tabular Multi-Tanggal & Multi-Sesi (Recommended)
    const sheet = workbook.addWorksheet('Template Peserta & Kelompok');
    sheet.getRow(1).values = [
      'Tanggal',
      'Sesi',
      'Kelompok',
      'No',
      'NIM',
      'Nama Mahasiswa',
      'Kelas',
    ];
    sheet.getRow(1).eachCell((cell) => {
      cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = {
        top: { style: 'thin' },
        left: { style: 'thin' },
        bottom: { style: 'thin' },
        right: { style: 'thin' },
      };
    });

    const sampleRows = [
      ['2026-12-03', 'Sesi 1', 'Kelompok 1', 1, '202401001', 'Aulia Rahmawati', 'Kelas A'],
      ['2026-12-03', 'Sesi 1', 'Kelompok 1', 2, '202401002', 'Bima Pratama', 'Kelas A'],
      ['2026-12-03', 'Sesi 1', 'Kelompok 1', 3, '202401003', 'Citra Lestari', 'Kelas A'],
      ['2026-12-03', 'Sesi 2', 'Kelompok 2', 1, '202401004', 'Dimas Saputra', 'Kelas B'],
      ['2026-12-03', 'Sesi 2', 'Kelompok 2', 2, '202401005', 'Eka Putri', 'Kelas B'],
      ['2026-12-03', 'Sesi 2', 'Kelompok 2', 3, '202401006', 'Fajar Nugroho', 'Kelas B'],
      ['2026-12-04', 'Sesi 1', 'Kelompok 3', 1, '202401007', 'Gita Maharani', 'Kelas C'],
      ['2026-12-04', 'Sesi 1', 'Kelompok 3', 2, '202401008', 'Hendra Wijaya', 'Kelas C'],
    ];

    sampleRows.forEach((vals, idx) => {
      const dataRow = sheet.getRow(2 + idx);
      dataRow.values = vals;
      dataRow.eachCell((cell, col) => {
        if (col === 1 || col === 5) cell.numFmt = '@';
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        };
        if (col !== 6) {
          cell.alignment = { horizontal: 'center' };
        }
      });
    });

    sheet.columns = [
      { width: 15 },
      { width: 11 },
      { width: 16 },
      { width: 8 },
      { width: 18 },
      { width: 32 },
      { width: 14 },
    ];

    // Sheet 2: Alternatif Format Blok per Kelompok dengan Tanggal & Sesi
    const blockSheet = workbook.addWorksheet('Contoh Format Blok');
    const blocks = [
      {
        header: ['Kelompok 1', '2026-12-03', 'Sesi 1'],
        rows: [
          [1, '202401001', 'Aulia Rahmawati', 'Kelas A'],
          [2, '202401002', 'Bima Pratama', 'Kelas A'],
          [3, '202401003', 'Citra Lestari', 'Kelas A'],
        ],
      },
      {
        header: ['Kelompok 2', '2026-12-03', 'Sesi 2'],
        rows: [
          [1, '202401004', 'Dimas Saputra', 'Kelas B'],
          [2, '202401005', 'Eka Putri', 'Kelas B'],
          [3, '202401006', 'Fajar Nugroho', 'Kelas B'],
        ],
      },
    ];

    let rIdx = 1;
    for (const blk of blocks) {
      const titleRow = blockSheet.getRow(rIdx++);
      titleRow.values = blk.header;
      titleRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FF0F172A' } };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: 'FFE2E8F0' },
        };
      });

      const hdrRow = blockSheet.getRow(rIdx++);
      hdrRow.values = ['No', 'NIM', 'Nama Mahasiswa', 'Kelas'];
      hdrRow.eachCell((cell) => {
        cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
        cell.alignment = { vertical: 'middle', horizontal: 'center' };
      });

      for (const vals of blk.rows) {
        const dataRow = blockSheet.getRow(rIdx++);
        dataRow.values = vals;
        dataRow.eachCell((cell, col) => {
          if (col === 2) cell.numFmt = '@';
          cell.border = {
            top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
            left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
            bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
            right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          };
        });
      }
      rIdx++;
    }
    blockSheet.columns = [
      { width: 16 },
      { width: 18 },
      { width: 32 },
      { width: 16 },
    ];

    const buffer = await workbook.xlsx.writeBuffer();
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader(
      'Content-Disposition',
      'attachment; filename="Template_Blok_Kelompok_OSCE.xlsx"'
    );
    res.send(Buffer.from(buffer));
    return;
  }

  const sheet = workbook.addWorksheet('Template Peserta');

  sheet.getRow(1).values = ['Tanggal', 'Sesi', 'NO', 'NIM', 'Nama Mahasiswa', 'Kelas'];
  sheet.getRow(1).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    };
  });

  const samples = [
    ['2026-12-03', 'Sesi 1', 1, '202401001', 'Aulia Rahmawati', 'Kelas A'],
    ['2026-12-03', 'Sesi 1', 2, '202401002', 'Bima Pratama', 'Kelas A'],
    ['2026-12-03', 'Sesi 2', 3, '202401003', 'Citra Lestari', 'Kelas B'],
  ];

  samples.forEach((vals, idx) => {
    const row = sheet.getRow(2 + idx);
    row.values = vals;
    row.eachCell((cell, col) => {
      if (col === 1 || col === 4) {
        cell.numFmt = '@';
      }
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
      if (col !== 5) {
        cell.alignment = { horizontal: 'center' };
      }
    });
  });

  sheet.columns = [
    { width: 15 },
    { width: 11 },
    { width: 8 },
    { width: 20 },
    { width: 34 },
    { width: 16 },
  ];

  const buffer = await workbook.xlsx.writeBuffer();
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader(
    'Content-Disposition',
    'attachment; filename="Template_Upload_Peserta_OSCE.xlsx"'
  );
  res.send(Buffer.from(buffer));
});

// ========================
// ADMIN: DOWNLOAD EXAMINER EXCEL TEMPLATE
// ========================
app.get('/api/admin/template/examiners', requireAuth, requireAdmin, async (_req, res) => {
  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'ROAD — Radiology OSCE Assessment Dashboard';

  const sheet = workbook.addWorksheet('Template Dosen Penguji');

  sheet.getRow(1).values = ['NAMA DOSEN PENGUJI', 'USERNAME', 'PIN'];
  sheet.getRow(1).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    };
  });

  const samples = [
    ['dr. Andi Wijaya, Sp.Rad', 'andi_rad', '4321'],
    ['Ahmad Fauzi, S.Tr.Rad', 'ahmad_trp', '5678'],
    ['Siti Nurhaliza, M.Tr.Kes', 'siti_rad', '0123'],
  ];

  samples.forEach((vals, idx) => {
    const row = sheet.getRow(2 + idx);
    row.values = vals;
    row.eachCell((cell, col) => {
      if (col === 3) {
        cell.numFmt = '@';
        cell.alignment = { horizontal: 'center' };
      }
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
    });
  });

  sheet.columns = [
    { width: 34 },
    { width: 22 },
    { width: 14 },
  ];

  const buffer = await workbook.xlsx.writeBuffer();
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader(
    'Content-Disposition',
    'attachment; filename="Template_Upload_Dosen_Penguji_OSCE.xlsx"'
  );
  res.send(Buffer.from(buffer));
});

// ========================
// ADMIN: PARSE EXCEL UPLOAD (.xlsx & .xls)
// ========================
app.post('/api/admin/parse-excel', requireAuth, requireAdmin, async (req, res) => {
  try {
    const { base64, type } = req.body as {
      base64?: string;
      type?: 'students' | 'students_grouped' | 'examiners';
    };
    if (!base64) {
      res.status(400).json({ error: 'File tidak ditemukan.' });
      return;
    }

    const buffer = Buffer.from(base64, 'base64');
    const workbook = XLSX.read(buffer, { type: 'buffer', raw: false });
    const firstSheetName = workbook.SheetNames[0];
    if (!firstSheetName) {
      res.status(400).json({ error: 'Sheet Excel kosong.' });
      return;
    }

    const worksheet = workbook.Sheets[firstSheetName];
    const rawGrid = XLSX.utils.sheet_to_json<unknown[]>(worksheet, {
      header: 1,
      defval: '',
      raw: false,
    });

    const rows: string[][] = rawGrid
      .map((row) =>
        (Array.isArray(row) ? row : []).map((cell) => String(cell ?? '').trim())
      )
      .filter((vals) => vals.some((v) => v.length > 0));

    if (type === 'examiners') {
      const entries: Array<{ name: string; username: string; pin: string }> = [];
      const firstCols = rows[0] || [];
      const hasNoColHeader =
        firstCols.length >= 4 &&
        /^(no|nomor|urut)\.?$/i.test(firstCols[0] || '') &&
        /nama|name|dosen/i.test(firstCols[1] || '');

      rows.forEach((cols, idx) => {
        const useOffset =
          hasNoColHeader || (cols.length >= 4 && /^\d{1,3}$/.test(cols[0] || ''));
        const name = (cols[useOffset ? 1 : 0] || '').trim();
        const username = (cols[useOffset ? 2 : 1] || '').trim();
        const pin = (cols[useOffset ? 3 : 2] || '').trim();
        if (!name || !username || !pin) return;
        if (idx === 0 && /nama|name|dosen/i.test(name) && /user/i.test(username)) return;
        entries.push({ name, username, pin });
      });
      res.json({ entries });
      return;
    }

    if (type === 'students_grouped') {
      const groups = parseGroupedStudentRows(rows);
      res.json({ groups });
      return;
    }

    const entries = parseRawStudentRows(rows);
    res.json({ entries });
  } catch (err) {
    console.error('Excel parse error:', err);
    res.status(400).json({ error: 'Gagal membaca file Excel. Pastikan format .xlsx atau .xls valid.' });
  }
});

// ========================
// ADMIN: STUDENTS & AUTO GROUPING
// ========================
app.post('/api/admin/students/batch', requireAuth, requireAdmin, (req, res) => {
  const {
    prodiId,
    daySession,
    examDate,
    sessionNumber,
    capacity,
    groupPrefix,
    shuffle,
    entries,
  } = req.body as {
    prodiId?: ProdiId;
    daySession?: string;
    examDate?: string;
    sessionNumber?: number;
    capacity?: number;
    groupPrefix?: string;
    shuffle?: boolean;
    entries?: Array<{
      nim: string;
      name: string;
      kelas?: string;
      examDate?: string;
      sessionNumber?: number;
      groupName?: string;
    }>;
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }

  const prodiCfg = store.prodiConfigs[prodiId];
  const fallbackExamDate = isValidIsoDate(examDate)
    ? String(examDate).trim()
    : isValidIsoDate(prodiCfg.examDate)
      ? prodiCfg.examDate!
      : getTodayIsoDate();
  const fallbackSession = normalizeSessionNumber(
    sessionNumber ?? extractSessionFromDaySession(daySession),
    1
  );
  const customDaySession = String(daySession || '').trim();
  const cleanPrefix = String(groupPrefix || 'Kelompok').trim() || 'Kelompok';
  const maxCap = Math.min(50, Math.max(1, Number(capacity || prodiCfg.defaultCapacity)));

  const cleanEntries = (Array.isArray(entries) ? entries : [])
    .map((e) => {
      const parsedDate = e.examDate ? parseFlexibleExamDate(e.examDate) : '';
      const parsedSess = e.sessionNumber
        ? parseFlexibleSessionNumber(e.sessionNumber)
        : undefined;
      return {
        nim: String(e.nim || '').trim(),
        name: String(e.name || '').trim(),
        kelas: String(e.kelas || '').trim(),
        groupName: String(e.groupName || '').trim(),
        examDate: parsedDate || fallbackExamDate,
        sessionNumber: parsedSess || fallbackSession,
        hasExplicitSchedule: Boolean(parsedDate || parsedSess),
      };
    })
    .filter((e) => e.nim && e.name);

  if (cleanEntries.length === 0) {
    res.status(400).json({ error: 'Daftar peserta kosong.' });
    return;
  }

  // Group entries accurately by (examDate, sessionNumber, groupName when present)
  const buckets = new Map<
    string,
    {
      examDate: string;
      sessionNumber: number;
      explicitGroupName: string;
      hasExplicitSchedule: boolean;
      items: ParsedStudentEntry[];
    }
  >();

  for (const entry of cleanEntries) {
    const groupKeyPart = entry.groupName ? normalizeGroupNameKey(entry.groupName) : '__AUTO__';
    const key = `${entry.examDate}::${entry.sessionNumber}::${groupKeyPart}`;
    let bucket = buckets.get(key);
    if (!bucket) {
      bucket = {
        examDate: entry.examDate,
        sessionNumber: entry.sessionNumber,
        explicitGroupName: entry.groupName,
        hasExplicitSchedule: entry.hasExplicitSchedule,
        items: [],
      };
      buckets.set(key, bucket);
    }
    bucket.items.push({
      nim: entry.nim,
      name: entry.name,
      kelas: entry.kelas,
      examDate: entry.examDate,
      sessionNumber: entry.sessionNumber,
      ...(entry.groupName ? { groupName: entry.groupName } : {}),
    });
  }

  const affectedGroupsMap = new Map<string, Group>();
  const createdStudents: Student[] = [];
  const now = new Date().toISOString();

  const sortedBuckets = Array.from(buckets.values()).sort((a, b) => {
    const dCmp = a.examDate.localeCompare(b.examDate);
    if (dCmp !== 0) return dCmp;
    if (a.sessionNumber !== b.sessionNumber) return a.sessionNumber - b.sessionNumber;
    return a.explicitGroupName.localeCompare(b.explicitGroupName, 'id', { numeric: true });
  });

  for (const bucket of sortedBuckets) {
    let ordered: ParsedStudentEntry[];
    if (shuffle) {
      ordered = [...bucket.items];
      for (let i = ordered.length - 1; i > 0; i--) {
        const j = crypto.randomInt(0, i + 1);
        [ordered[i], ordered[j]] = [ordered[j], ordered[i]];
      }
    } else {
      ordered = sortStudentEntries(bucket.items);
    }

    const bucketDaySession =
      !bucket.hasExplicitSchedule && customDaySession
        ? customDaySession
        : formatExamScheduleLabel(bucket.examDate, bucket.sessionNumber);

    if (bucket.explicitGroupName) {
      // Explicit Kelompok column: find existing matching group on (prodiId, examDate, sessionNumber, normalizedGroupName) or create 1 circuit group
      const targetNorm = normalizeGroupNameKey(bucket.explicitGroupName);
      let targetGroup = store.groups.find(
        (g) =>
          g.prodiId === prodiId &&
          matchesExamSchedule(g, bucket.examDate, bucket.sessionNumber) &&
          normalizeGroupNameKey(g.name) === targetNorm
      );

      if (!targetGroup) {
        targetGroup = {
          id: `grp-${prodiId}-${crypto.randomUUID().slice(0, 8)}`,
          name: bucket.explicitGroupName,
          prodiId,
          daySession: bucketDaySession,
          examDate: bucket.examDate,
          sessionNumber: bucket.sessionNumber,
          capacity: Math.min(50, Math.max(1, maxCap, ordered.length)),
          createdAt: now,
        };
        store.groups.push(targetGroup);
      } else {
        targetGroup.capacity = Math.min(
          50,
          Math.max(
            targetGroup.capacity,
            store.students.filter((s) => s.groupId === targetGroup!.id).length + ordered.length
          )
        );
      }
      affectedGroupsMap.set(targetGroup.id, targetGroup);

      const existingNims = new Set(
        store.students
          .filter((s) => s.groupId === targetGroup!.id)
          .map((s) => s.nim.trim().toLowerCase())
      );
      let nextOrder = store.students.filter((s) => s.groupId === targetGroup!.id).length;

      for (const item of ordered) {
        if (existingNims.has(item.nim.trim().toLowerCase())) continue;
        existingNims.add(item.nim.trim().toLowerCase());
        nextOrder += 1;
        const st: Student = {
          id: `stu-${crypto.randomUUID().slice(0, 10)}`,
          nim: item.nim,
          name: item.name,
          kelas: item.kelas || undefined,
          prodiId,
          daySession: bucketDaySession,
          examDate: bucket.examDate,
          sessionNumber: bucket.sessionNumber,
          groupId: targetGroup.id,
          orderInGroup: nextOrder,
          createdAt: now,
        };
        store.students.push(st);
        createdStudents.push(st);
      }
      continue;
    }

    const existingGroupsInSession = store.groups.filter(
      (g) =>
        g.prodiId === prodiId &&
        matchesExamSchedule(g, bucket.examDate, bucket.sessionNumber)
    );
    let groupNumberOffset = existingGroupsInSession.length;

    for (let i = 0; i < ordered.length; i += maxCap) {
      const chunk = ordered.slice(i, i + maxCap);
      groupNumberOffset += 1;
      const groupId = `grp-${prodiId}-${crypto.randomUUID().slice(0, 8)}`;
      const group: Group = {
        id: groupId,
        name: `${cleanPrefix} ${groupNumberOffset}`,
        prodiId,
        daySession: bucketDaySession,
        examDate: bucket.examDate,
        sessionNumber: bucket.sessionNumber,
        capacity: maxCap,
        createdAt: now,
      };
      store.groups.push(group);
      affectedGroupsMap.set(group.id, group);

      chunk.forEach((item, idx) => {
        const st: Student = {
          id: `stu-${crypto.randomUUID().slice(0, 10)}`,
          nim: item.nim,
          name: item.name,
          kelas: item.kelas || undefined,
          prodiId,
          daySession: bucketDaySession,
          examDate: bucket.examDate,
          sessionNumber: bucket.sessionNumber,
          groupId,
          orderInGroup: idx + 1,
          createdAt: now,
        };
        store.students.push(st);
        createdStudents.push(st);
      });
    }
  }

  const touchedGroups = Array.from(affectedGroupsMap.values());
  reconcileProdiScheduleAfterGroupMutation(prodiId, touchedGroups);
  saveStore();
  broadcastStateToAuthed();

  res.json({
    createdGroupsCount: touchedGroups.length,
    createdStudentsCount: createdStudents.length,
    groups: touchedGroups,
    students: createdStudents,
    prodiConfig: store.prodiConfigs[prodiId],
    activeGroupIds: store.activeGroupIds,
  });
});

app.post('/api/admin/students/batch-grouped', requireAuth, requireAdmin, (req, res) => {
  const { prodiId, daySession, examDate, sessionNumber, groups } = req.body as {
    prodiId?: ProdiId;
    daySession?: string;
    examDate?: string;
    sessionNumber?: number;
    groups?: ParsedGroupedBlock[];
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }

  const prodiCfg = store.prodiConfigs[prodiId];
  const fallbackExamDate = isValidIsoDate(examDate)
    ? String(examDate).trim()
    : isValidIsoDate(prodiCfg.examDate)
      ? prodiCfg.examDate!
      : getTodayIsoDate();
  const fallbackSession = normalizeSessionNumber(
    sessionNumber ?? extractSessionFromDaySession(daySession),
    1
  );
  const customDaySession = String(daySession || '').trim();
  const rawBlocks = Array.isArray(groups) ? groups : [];
  const defaultCap = prodiCfg.defaultCapacity;

  // Normalize and merge blocks that share the exact same (examDate, sessionNumber, normalized groupName)
  const mergedBlocksMap = new Map<
    string,
    {
      groupName: string;
      examDate: string;
      sessionNumber: number;
      hasExplicitSchedule: boolean;
      members: Array<{
        orderInGroup: number;
        nim: string;
        name: string;
        kelas: string;
        examDate: string;
        sessionNumber?: number;
      }>;
    }
  >();

  rawBlocks.forEach((blk, blkIdx) => {
    const groupName = String(blk.groupName || '').trim() || `Kelompok ${blkIdx + 1}`;
    const rawMembers = Array.isArray(blk.members) ? blk.members : [];
    const parsedBlkDate = blk.examDate ? parseFlexibleExamDate(blk.examDate) : '';
    const parsedBlkSess = blk.sessionNumber
      ? parseFlexibleSessionNumber(blk.sessionNumber)
      : undefined;

    const members = rawMembers
      .map((m, idx) => ({
        orderInGroup:
          typeof m.orderInGroup === 'number' && m.orderInGroup > 0
            ? Math.round(m.orderInGroup)
            : idx + 1,
        nim: String(m.nim || '').trim(),
        name: String(m.name || '').trim(),
        kelas: String(m.kelas || '').trim(),
        examDate: m.examDate ? parseFlexibleExamDate(m.examDate) : '',
        sessionNumber: m.sessionNumber
          ? parseFlexibleSessionNumber(m.sessionNumber)
          : undefined,
      }))
      .filter((m) => m.nim && m.name)
      .sort((a, b) => a.orderInGroup - b.orderInGroup);

    if (members.length === 0) return;

    const firstMemberDate = members.find((m) => m.examDate)?.examDate || '';
    const firstMemberSess = members.find((m) => m.sessionNumber)?.sessionNumber;

    const resolvedBlkDate = parsedBlkDate || firstMemberDate || fallbackExamDate;
    const resolvedBlkSess = parsedBlkSess || firstMemberSess || fallbackSession;
    const hasExplicitSchedule = Boolean(
      parsedBlkDate || firstMemberDate || parsedBlkSess || firstMemberSess
    );

    const mergeKey = `${resolvedBlkDate}::${resolvedBlkSess}::${normalizeGroupNameKey(groupName)}`;
    const existingBlock = mergedBlocksMap.get(mergeKey);
    if (existingBlock) {
      const seenNims = new Set(existingBlock.members.map((m) => m.nim.trim().toLowerCase()));
      for (const m of members) {
        if (!seenNims.has(m.nim.trim().toLowerCase())) {
          seenNims.add(m.nim.trim().toLowerCase());
          existingBlock.members.push(m);
        }
      }
      if (hasExplicitSchedule) existingBlock.hasExplicitSchedule = true;
    } else {
      mergedBlocksMap.set(mergeKey, {
        groupName,
        examDate: resolvedBlkDate,
        sessionNumber: resolvedBlkSess,
        hasExplicitSchedule,
        members,
      });
    }
  });

  const cleanBlocks = Array.from(mergedBlocksMap.values());
  if (cleanBlocks.length === 0) {
    res.status(400).json({ error: 'Tidak ada blok kelompok peserta yang valid.' });
    return;
  }

  const affectedGroups: Group[] = [];
  const createdStudents: Student[] = [];
  const now = new Date().toISOString();

  for (const blk of cleanBlocks) {
    const blkDaySession =
      !blk.hasExplicitSchedule && customDaySession
        ? customDaySession
        : formatExamScheduleLabel(blk.examDate, blk.sessionNumber);

    const targetNorm = normalizeGroupNameKey(blk.groupName);
    let group = store.groups.find(
      (g) =>
        g.prodiId === prodiId &&
        matchesExamSchedule(g, blk.examDate, blk.sessionNumber) &&
        normalizeGroupNameKey(g.name) === targetNorm
    );

    if (!group) {
      group = {
        id: `grp-${prodiId}-${crypto.randomUUID().slice(0, 8)}`,
        name: blk.groupName,
        prodiId,
        daySession: blkDaySession,
        examDate: blk.examDate,
        sessionNumber: blk.sessionNumber,
        capacity: Math.min(50, Math.max(1, defaultCap, blk.members.length)),
        createdAt: now,
      };
      store.groups.push(group);
    } else {
      const existingCount = store.students.filter((s) => s.groupId === group!.id).length;
      group.capacity = Math.min(
        50,
        Math.max(group.capacity, defaultCap, existingCount + blk.members.length)
      );
      group.examDate = blk.examDate;
      group.sessionNumber = blk.sessionNumber;
      group.daySession = blkDaySession;
    }
    affectedGroups.push(group);

    const existingNimsInGroup = new Set(
      store.students
        .filter((s) => s.groupId === group!.id)
        .map((s) => s.nim.trim().toLowerCase())
    );
    let maxOrder = store.students
      .filter((s) => s.groupId === group!.id)
      .reduce((max, s) => Math.max(max, s.orderInGroup), 0);

    blk.members.forEach((m, idx) => {
      if (existingNimsInGroup.has(m.nim.trim().toLowerCase())) return;
      existingNimsInGroup.add(m.nim.trim().toLowerCase());
      const order = maxOrder > 0 ? ++maxOrder : m.orderInGroup > 0 ? m.orderInGroup : idx + 1;
      const st: Student = {
        id: `stu-${crypto.randomUUID().slice(0, 10)}`,
        nim: m.nim,
        name: m.name,
        kelas: m.kelas || undefined,
        prodiId,
        daySession: blkDaySession,
        examDate: blk.examDate,
        sessionNumber: blk.sessionNumber,
        groupId: group!.id,
        orderInGroup: order,
        createdAt: now,
      };
      store.students.push(st);
      createdStudents.push(st);
    });
  }

  reconcileProdiScheduleAfterGroupMutation(prodiId, affectedGroups);
  saveStore();
  broadcastStateToAuthed();

  res.json({
    createdGroupsCount: affectedGroups.length,
    createdStudentsCount: createdStudents.length,
    groups: affectedGroups,
    students: createdStudents,
    prodiConfig: store.prodiConfigs[prodiId],
    activeGroupIds: store.activeGroupIds,
  });
});

app.delete('/api/admin/students/:id', requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const deleteScores = req.query.deleteScores !== 'false';
  const deletedScores = deleteScores ? store.scores.filter((sc) => sc.studentId === id) : [];
  const deletedNotificationIds = deleteScores
    ? store.notifications.filter((n) => n.studentId === id).map((n) => n.id)
    : [];

  store.students = store.students.filter((s) => s.id !== id);
  if (deleteScores) {
    store.scores = store.scores.filter((sc) => sc.studentId !== id);
    store.notifications = store.notifications.filter((n) => n.studentId !== id);
  }
  saveStore();
  broadcastStateToAuthed();
  res.json({
    ok: true,
    deletedStudentId: id,
    deletedScores,
    deletedNotificationIds,
  });
});

app.delete('/api/admin/groups/:id', requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const deleteScores = req.query.deleteScores !== 'false';
  const deletedStudentIds = store.students.filter((s) => s.groupId === id).map((s) => s.id);
  const studentIdSet = new Set(deletedStudentIds);
  const deletedPlottingIds = store.plotting.filter((p) => p.groupId === id).map((p) => p.id);
  const deletedScores = deleteScores
    ? store.scores.filter((sc) => sc.groupId === id || studentIdSet.has(sc.studentId))
    : [];
  const deletedNotificationIds = deleteScores
    ? store.notifications.filter((n) => studentIdSet.has(n.studentId)).map((n) => n.id)
    : [];

  store.groups = store.groups.filter((g) => g.id !== id);
  store.students = store.students.filter((s) => s.groupId !== id);
  store.plotting = store.plotting.filter((p) => p.groupId !== id);
  if (deleteScores) {
    store.scores = store.scores.filter((sc) => sc.groupId !== id && !studentIdSet.has(sc.studentId));
    store.notifications = store.notifications.filter((n) => !studentIdSet.has(n.studentId));
  }
  if (store.activeGroupIds.radiologi === id) store.activeGroupIds.radiologi = null;
  if (store.activeGroupIds.trp === id) store.activeGroupIds.trp = null;
  saveStore();
  broadcastStateToAuthed();
  res.json({
    ok: true,
    deletedGroupId: id,
    deletedStudentIds,
    deletedPlottingIds,
    deletedScores,
    deletedNotificationIds,
  });
});

app.post('/api/admin/sessions/cleanup', requireAuth, requireAdmin, (req, res) => {
  const {
    prodiId,
    examDate,
    sessionNumber,
    groupIds,
    studentIds,
    deleteScores = true,
  } = req.body as {
    prodiId?: ProdiId;
    examDate?: string;
    sessionNumber?: number | 'ALL';
    groupIds?: string[];
    studentIds?: string[];
    deleteScores?: boolean;
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }

  const targetGroupIdSet = new Set<string>();
  const targetStudentIdSet = new Set<string>();

  if (Array.isArray(groupIds) && groupIds.length > 0) {
    for (const gid of groupIds) {
      if (store.groups.some((g) => g.id === gid && g.prodiId === prodiId)) {
        targetGroupIdSet.add(gid);
      }
    }
  } else if (Array.isArray(studentIds) && studentIds.length > 0) {
    for (const sid of studentIds) {
      if (store.students.some((s) => s.id === sid && s.prodiId === prodiId)) {
        targetStudentIdSet.add(sid);
      }
    }
  } else {
    const filterDate = String(examDate || '').trim();
    const filterSession =
      sessionNumber === 'ALL' || sessionNumber === undefined || sessionNumber === null
        ? 'ALL'
        : Number(sessionNumber);

    for (const g of store.groups) {
      if (g.prodiId !== prodiId) continue;
      const gDate = getItemExamDate(g, '');
      const gSession = getItemSessionNumber(g, 1);
      const matchDate = !filterDate || filterDate === 'ALL' || gDate === filterDate;
      const matchSession = filterSession === 'ALL' || gSession === filterSession;
      if (matchDate && matchSession) {
        targetGroupIdSet.add(g.id);
      }
    }
  }

  // Include all students belonging to target groups
  for (const s of store.students) {
    if (s.prodiId === prodiId && targetGroupIdSet.has(s.groupId)) {
      targetStudentIdSet.add(s.id);
    }
  }

  const deletedGroupIds = Array.from(targetGroupIdSet);
  const deletedStudentIds = Array.from(targetStudentIdSet);
  const deletedPlottingIds = store.plotting
    .filter((p) => p.prodiId === prodiId && targetGroupIdSet.has(p.groupId))
    .map((p) => p.id);

  const deletedScores = deleteScores
    ? store.scores.filter(
        (sc) =>
          sc.prodiId === prodiId &&
          (targetGroupIdSet.has(sc.groupId) || targetStudentIdSet.has(sc.studentId))
      )
    : [];
  const deletedScoreIdSet = new Set(deletedScores.map((sc) => sc.id));

  const deletedNotificationIds = deleteScores
    ? store.notifications
        .filter((n) => n.prodiId === prodiId && targetStudentIdSet.has(n.studentId))
        .map((n) => n.id)
    : [];
  const deletedNotifIdSet = new Set(deletedNotificationIds);

  store.groups = store.groups.filter((g) => !targetGroupIdSet.has(g.id));
  store.students = store.students.filter((s) => !targetStudentIdSet.has(s.id));
  store.plotting = store.plotting.filter(
    (p) => !(p.prodiId === prodiId && targetGroupIdSet.has(p.groupId))
  );
  if (deleteScores) {
    store.scores = store.scores.filter((sc) => !deletedScoreIdSet.has(sc.id));
    store.notifications = store.notifications.filter((n) => !deletedNotifIdSet.has(n.id));
  }

  if (store.activeGroupIds[prodiId] && targetGroupIdSet.has(store.activeGroupIds[prodiId]!)) {
    store.activeGroupIds[prodiId] = null;
  }

  saveStore();
  broadcastStateToAuthed();
  res.json({
    ok: true,
    deletedGroupIds,
    deletedStudentIds,
    deletedPlottingIds,
    deletedScores,
    deletedNotificationIds,
  });
});

app.delete('/api/admin/scores/:id', requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const feedbackOnly = req.query.feedbackOnly === 'true';
  const target = store.scores.find((sc) => sc.id === id);

  if (!target) {
    res.json({ ok: true, deletedScores: [], deletedNotificationIds: [] });
    return;
  }

  if (feedbackOnly) {
    target.questionFeedback = '';
    target.updatedAt = new Date().toISOString();
    store.questionEvaluations = (store.questionEvaluations || []).filter(
      (qe) => qe.scoreId !== id
    );
    saveStore();
    broadcastStateToAuthed();
    res.json({ ok: true, updatedScore: target, deletedScores: [], deletedNotificationIds: [] });
    return;
  }

  store.scores = store.scores.filter((sc) => sc.id !== id);
  store.questionEvaluations = (store.questionEvaluations || []).filter(
    (qe) => qe.scoreId !== id
  );
  const deletedNotificationIds = store.notifications
    .filter(
      (n) =>
        n.prodiId === target.prodiId &&
        n.studentId === target.studentId &&
        n.stationId === target.stationId
    )
    .map((n) => n.id);
  const deletedNotifSet = new Set(deletedNotificationIds);
  store.notifications = store.notifications.filter((n) => !deletedNotifSet.has(n.id));

  saveStore();
  broadcastStateToAuthed();
  res.json({
    ok: true,
    deletedScores: [target],
    deletedNotificationIds,
  });
});

app.post('/api/admin/scores/bulk-delete', requireAuth, requireAdmin, (req, res) => {
  const { prodiId, scoreIds, studentIds, examDate, sessionNumber, groupId } = req.body as {
    prodiId?: ProdiId;
    scoreIds?: string[];
    studentIds?: string[];
    examDate?: string;
    sessionNumber?: number | 'ALL';
    groupId?: string;
  };

  const scoreIdSet = new Set(Array.isArray(scoreIds) ? scoreIds : []);
  const studentIdSet = new Set(Array.isArray(studentIds) ? studentIds : []);
  const studentMap = new Map(store.students.map((s) => [s.id, s]));
  const groupMap = new Map(store.groups.map((g) => [g.id, g]));

  const deletedScores = store.scores.filter((sc) => {
    if (prodiId && sc.prodiId !== prodiId) return false;
    if (scoreIdSet.size > 0) return scoreIdSet.has(sc.id);
    if (studentIdSet.size > 0) return studentIdSet.has(sc.studentId);
    if (groupId && groupId !== 'ALL') {
      if (sc.groupId !== groupId) return false;
    }
    const filterDate = String(examDate || '').trim();
    if (filterDate && filterDate !== 'ALL') {
      const st = studentMap.get(sc.studentId);
      const grp = groupMap.get(sc.groupId);
      const scDate =
        sc.examDate ||
        (st ? getItemExamDate(st, '') : '') ||
        (grp ? getItemExamDate(grp, '') : '');
      if (scDate !== filterDate) return false;
    }
    if (sessionNumber !== undefined && sessionNumber !== null && sessionNumber !== 'ALL') {
      const st = studentMap.get(sc.studentId);
      const grp = groupMap.get(sc.groupId);
      const scSess =
        sc.sessionNumber ??
        (st ? getItemSessionNumber(st, 1) : grp ? getItemSessionNumber(grp, 1) : 1);
      if (Number(scSess) !== Number(sessionNumber)) return false;
    }
    return true;
  });

  const removedIds = new Set(deletedScores.map((sc) => sc.id));
  const removedPairKeys = new Set(
    deletedScores.map((sc) => `${sc.prodiId}::${sc.studentId}::${sc.stationId}`)
  );

  store.scores = store.scores.filter((sc) => !removedIds.has(sc.id));
  const deletedNotificationIds = store.notifications
    .filter((n) => removedPairKeys.has(`${n.prodiId}::${n.studentId}::${n.stationId}`))
    .map((n) => n.id);
  const removedNotifSet = new Set(deletedNotificationIds);
  store.notifications = store.notifications.filter((n) => !removedNotifSet.has(n.id));

  saveStore();
  broadcastStateToAuthed();
  res.json({
    ok: true,
    deletedScores,
    deletedNotificationIds,
  });
});

app.put('/api/admin/groups/:id/schedule', requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const group = store.groups.find((g) => g.id === id);
  if (!group) {
    res.status(404).json({ error: 'Kelompok tidak ditemukan.' });
    return;
  }

  const { examDate, sessionNumber } = req.body as {
    examDate?: string;
    sessionNumber?: number;
  };

  const resolvedExamDate = isValidIsoDate(examDate)
    ? String(examDate).trim()
    : group.examDate || store.prodiConfigs[group.prodiId]?.examDate || getTodayIsoDate();
  const resolvedSession = normalizeSessionNumber(
    sessionNumber ?? group.sessionNumber,
    1
  );
  const resolvedDaySession = formatExamScheduleLabel(resolvedExamDate, resolvedSession);

  group.examDate = resolvedExamDate;
  group.sessionNumber = resolvedSession;
  group.daySession = resolvedDaySession;

  store.students = store.students.map((st) =>
    st.groupId === id
      ? {
          ...st,
          examDate: resolvedExamDate,
          sessionNumber: resolvedSession,
          daySession: resolvedDaySession,
        }
      : st
  );

  reconcileProdiScheduleAfterGroupMutation(group.prodiId, [group]);
  saveStore();
  broadcastStateToAuthed();
  res.json({ group });
});

// ========================
// ADMIN: LIVE EXAMINER SUBSTITUTION & PARTICIPANT ADJUSTMENTS
// ========================
app.put(
  '/api/admin/stations/:prodiId/:stationId/live-examiner',
  requireAuth,
  requireAdminOrIt,
  (req, res) => {
    const prodiId = req.params.prodiId as ProdiId;
    const stationId = String(req.params.stationId || '');
    if (prodiId !== 'radiologi' && prodiId !== 'trp') {
      res.status(400).json({ error: 'Program Studi tidak valid.' });
      return;
    }

    const station = store.prodiConfigs[prodiId]?.stations.find((s) => s.id === stationId);
    if (!station) {
      res.status(404).json({ error: 'Stase tidak ditemukan.' });
      return;
    }

    const { examinerId, examinerName, reason, reset } = (req.body || {}) as {
      examinerId?: string | null;
      examinerName?: string | null;
      reason?: string | null;
      reset?: boolean;
    };

    const rawName = String(examinerName || '').trim().slice(0, 140);
    const rawExaminerId = String(examinerId || '').trim().slice(0, 128);

    if (reset || (!rawName && (!rawExaminerId || rawExaminerId === 'manual'))) {
      station.liveExaminerId = null;
      station.liveExaminerName = null;
      station.liveExaminerReason = null;
      station.liveExaminerUpdatedAt = null;
    } else {
      let resolvedName = rawName;
      let resolvedId = '';

      if (rawExaminerId && rawExaminerId !== 'manual') {
        const matched =
          rawExaminerId === 'exm-shared-dosen'
            ? { id: 'exm-shared-dosen', name: rawName || 'Dosen Penguji' }
            : store.examiners.find((e) => e.id === rawExaminerId);
        if (matched) {
          resolvedId = matched.id;
          if (!resolvedName) resolvedName = matched.name;
        }
      }

      if (!resolvedName) {
        res.status(400).json({ error: 'Nama lengkap & gelar penguji pengganti wajib diisi.' });
        return;
      }

      if (!resolvedId) {
        const slug = resolvedName
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, '_')
          .replace(/^_+|_+$/g, '')
          .slice(0, 48);
        resolvedId = `sub_${prodiId}_${station.order}_${slug || 'pengganti'}`;
      }

      station.liveExaminerId = resolvedId;
      station.liveExaminerName = resolvedName;
      station.liveExaminerReason = String(reason || '').trim().slice(0, 200) || null;
      station.liveExaminerUpdatedAt = new Date().toISOString();
    }

    saveStore();
    broadcastStateToAuthed();
    res.json({ station });
  }
);

app.post('/api/admin/students/reorder', requireAuth, requireAdminOrIt, (req, res) => {
  const { groupId, studentIdA, studentIdB, orderedStudentIds } = (req.body || {}) as {
    groupId?: string;
    studentIdA?: string;
    studentIdB?: string;
    orderedStudentIds?: string[];
  };

  if (!groupId) {
    res.status(400).json({ error: 'ID kelompok wajib disertakan.' });
    return;
  }

  const group = store.groups.find((g) => g.id === groupId);
  if (!group) {
    res.status(404).json({ error: 'Kelompok tidak ditemukan.' });
    return;
  }

  const groupStudents = store.students
    .filter((s) => s.groupId === groupId)
    .sort((a, b) => a.orderInGroup - b.orderInGroup);

  if (groupStudents.length === 0) {
    res.status(400).json({ error: 'Kelompok tidak memiliki peserta.' });
    return;
  }

  let nextList = [...groupStudents];

  if (Array.isArray(orderedStudentIds) && orderedStudentIds.length > 0) {
    const byId = new Map(groupStudents.map((s) => [s.id, s]));
    const reordered: Student[] = [];
    const seen = new Set<string>();
    for (const id of orderedStudentIds) {
      const st = byId.get(id);
      if (st && !seen.has(id)) {
        reordered.push(st);
        seen.add(id);
      }
    }
    for (const st of groupStudents) {
      if (!seen.has(st.id)) reordered.push(st);
    }
    nextList = reordered;
  } else if (studentIdA && studentIdB) {
    const idxA = nextList.findIndex((s) => s.id === studentIdA);
    const idxB = nextList.findIndex((s) => s.id === studentIdB);
    if (idxA < 0 || idxB < 0) {
      res.status(404).json({ error: 'Peserta yang akan ditukar tidak ditemukan di kelompok ini.' });
      return;
    }
    const temp = nextList[idxA];
    nextList[idxA] = nextList[idxB];
    nextList[idxB] = temp;
  } else {
    res.status(400).json({ error: 'Parameter pertukaran urutan peserta tidak lengkap.' });
    return;
  }

  const orderMap = new Map<string, number>();
  nextList.forEach((st, idx) => {
    orderMap.set(st.id, idx + 1);
  });

  const updatedStudents: Student[] = [];
  store.students = store.students.map((st) => {
    if (st.groupId !== groupId) return st;
    const nextOrder = orderMap.get(st.id) ?? st.orderInGroup;
    const updated = { ...st, orderInGroup: nextOrder };
    if (nextOrder !== st.orderInGroup) {
      updatedStudents.push(updated);
    }
    return updated;
  });

  saveStore();
  broadcastStateToAuthed();
  res.json({
    groupId,
    updatedStudents,
    students: store.students
      .filter((s) => s.groupId === groupId)
      .sort((a, b) => a.orderInGroup - b.orderInGroup),
  });
});

app.put('/api/admin/students/:id/replace', requireAuth, requireAdminOrIt, (req, res) => {
  const id = req.params.id;
  const student = store.students.find((s) => s.id === id);
  if (!student) {
    res.status(404).json({ error: 'Peserta tidak ditemukan.' });
    return;
  }

  const { nim, name, kelas, reason } = (req.body || {}) as {
    nim?: string;
    name?: string;
    kelas?: string;
    reason?: string;
  };

  const cleanNim = String(nim || '').trim().slice(0, 40);
  const cleanName = String(name || '').trim().slice(0, 140);
  const cleanKelas = kelas !== undefined ? String(kelas).trim().slice(0, 60) : student.kelas || '';
  const cleanReason = String(reason || '').trim().slice(0, 240);

  if (!cleanNim || !cleanName) {
    res.status(400).json({ error: 'NIM dan Nama Lengkap peserta pengganti wajib diisi.' });
    return;
  }

  const duplicateNim = store.students.find(
    (s) =>
      s.id !== student.id &&
      s.prodiId === student.prodiId &&
      s.nim.trim().toLowerCase() === cleanNim.toLowerCase()
  );
  if (duplicateNim) {
    res.status(409).json({
      error: `NIM ${cleanNim} sudah terdaftar atas nama ${duplicateNim.name} pada prodi ini.`,
    });
    return;
  }

  student.replacedFromNim = student.replacedFromNim || student.nim;
  student.replacedFromName = student.replacedFromName || student.name;
  if (cleanReason) {
    student.replacementReason = cleanReason;
  }
  student.nim = cleanNim;
  student.name = cleanName;
  student.kelas = cleanKelas;
  student.attendanceStatus = 'Hadir';
  student.attendanceNote = '';

  saveStore();
  broadcastStateToAuthed();
  res.json({ student });
});

app.put('/api/admin/students/:id/attendance', requireAuth, requireAdminOrIt, (req, res) => {
  const id = req.params.id;
  const student = store.students.find((s) => s.id === id);
  if (!student) {
    res.status(404).json({ error: 'Peserta tidak ditemukan.' });
    return;
  }

  const { attendanceStatus, attendanceNote } = (req.body || {}) as {
    attendanceStatus?: AttendanceStatus;
    attendanceNote?: string;
  };

  if (!attendanceStatus || !ATTENDANCE_STATUS_OPTIONS.includes(attendanceStatus)) {
    res.status(400).json({ error: 'Status kehadiran tidak valid.' });
    return;
  }

  student.attendanceStatus = attendanceStatus;
  student.attendanceNote =
    attendanceStatus === 'Hadir'
      ? String(attendanceNote || '').trim().slice(0, 240)
      : String(attendanceNote || '').trim().slice(0, 240);

  saveStore();
  broadcastStateToAuthed();
  res.json({ student });
});

// ========================
// ADMIN: ACTIVE GROUP & QUESTION BANK
// ========================
app.put('/api/admin/active-group/:prodiId', requireAuth, requireAdminOrIt, (req, res) => {
  const prodiId = req.params.prodiId as ProdiId;
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }
  const { groupId } = req.body as { groupId?: string | null };
  if (groupId) {
    const exists = store.groups.some((g) => g.id === groupId && g.prodiId === prodiId);
    if (!exists) {
      res.status(404).json({ error: 'Kelompok tidak ditemukan pada Prodi ini.' });
      return;
    }
    store.activeGroupIds[prodiId] = groupId;
  } else {
    store.activeGroupIds[prodiId] = null;
  }
  saveStore();
  broadcastStateToAuthed();
  broadcastTimer(prodiId);
  res.json({ activeGroupIds: store.activeGroupIds });
});

app.post('/api/admin/questions/batch', requireAuth, requireAdmin, (req, res) => {
  const { prodiId, entries, replaceExisting } = req.body as {
    prodiId?: ProdiId;
    replaceExisting?: boolean;
    entries?: Array<{
      stationOrder: number;
      variantLabel: string;
      scenario: string;
      tasks: string[];
    }>;
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }

  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) {
    res.status(400).json({ error: 'Daftar soal kosong.' });
    return;
  }

  const config = store.prodiConfigs[prodiId];
  if (replaceExisting) {
    store.questionBank = store.questionBank.filter((q) => q.prodiId !== prodiId);
    store.activeQuestionIds[prodiId] = {};
  }

  const now = new Date().toISOString();
  let added = 0;
  const skipped: string[] = [];

  for (const item of list) {
    const order = Number(item.stationOrder);
    const station = config.stations.find((s) => s.order === order);
    if (!station) {
      skipped.push(`STASE ${order} (tidak ada di konfigurasi ${config.shortName})`);
      continue;
    }
    const scenario = String(item.scenario || '').trim();
    const tasks = Array.isArray(item.tasks)
      ? item.tasks.map((t) => String(t).trim()).filter(Boolean)
      : [];
    const variantLabel = String(item.variantLabel || 'Paket A').trim() || 'Paket A';

    const newQuestion: QuestionItem = {
      id: `qst-${prodiId}-${crypto.randomUUID().slice(0, 8)}`,
      prodiId,
      stationId: station.id,
      stationOrder: station.order,
      variantLabel,
      scenario,
      tasks,
      activeAspects: detectActiveAspectsFromQuestion({ scenario, tasks }),
      updatedAt: now,
    };
    store.questionBank.push(newQuestion);

    // Auto-activate if station has no active question yet and sync station settings
    if (!store.activeQuestionIds[prodiId][station.id]) {
      store.activeQuestionIds[prodiId][station.id] = newQuestion.id;
      syncStationFromActiveQuestion(prodiId, station.id, newQuestion);
    }
    added++;
  }

  saveStore();
  broadcastStateToAuthed();
  res.json({ added, skipped });
});

app.post('/api/admin/questions', requireAuth, requireAdmin, (req, res) => {
  const { prodiId, stationId, variantLabel, scenario, tasks, activeAspects } = req.body as {
    prodiId?: ProdiId;
    stationId?: string;
    variantLabel?: string;
    scenario?: string;
    tasks?: string[];
    activeAspects?: number[];
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }
  const station = store.prodiConfigs[prodiId].stations.find((s) => s.id === stationId);
  if (!station) {
    res.status(404).json({ error: 'Stase tidak ditemukan.' });
    return;
  }

  const cleanScenario = String(scenario || '').trim();
  const cleanTasks = Array.isArray(tasks)
    ? tasks.map((t) => String(t).trim()).filter(Boolean)
    : [];
  if (!cleanScenario && cleanTasks.length === 0) {
    res.status(400).json({ error: 'Skenario atau daftar tugas wajib diisi.' });
    return;
  }

  let resolvedAspects: number[];
  if (activeAspects !== undefined) {
    resolvedAspects = normalizeActiveAspects(activeAspects);
  } else {
    resolvedAspects = detectActiveAspectsFromQuestion({
      scenario: cleanScenario,
      tasks: cleanTasks,
    });
  }

  const item: QuestionItem = {
    id: `qst-${prodiId}-${crypto.randomUUID().slice(0, 8)}`,
    prodiId,
    stationId: station.id,
    stationOrder: station.order,
    variantLabel: String(variantLabel || 'Paket A').trim() || 'Paket A',
    scenario: cleanScenario,
    tasks: cleanTasks,
    activeAspects: resolvedAspects,
    updatedAt: new Date().toISOString(),
  };

  store.questionBank.push(item);
  if (!store.activeQuestionIds[prodiId][station.id]) {
    store.activeQuestionIds[prodiId][station.id] = item.id;
    syncStationFromActiveQuestion(prodiId, station.id, item);
  }

  saveStore();
  broadcastStateToAuthed();
  res.json(item);
});

app.put('/api/admin/questions/activate', requireAuth, requireAdmin, (req, res) => {
  const { prodiId, stationId, questionId } = req.body as {
    prodiId?: ProdiId;
    stationId?: string;
    questionId?: string;
  };
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }
  if (!stationId || !questionId) {
    res.status(400).json({ error: 'Stase dan paket soal wajib dipilih.' });
    return;
  }
  const found = store.questionBank.find(
    (q) => q.id === questionId && q.prodiId === prodiId && q.stationId === stationId
  );
  if (!found) {
    res.status(404).json({ error: 'Paket soal tidak ditemukan.' });
    return;
  }
  store.activeQuestionIds[prodiId][stationId] = questionId;
  syncStationFromActiveQuestion(prodiId, stationId, found);
  saveStore();
  broadcastStateToAuthed();
  res.json({
    activeQuestionIds: store.activeQuestionIds,
    prodiConfig: store.prodiConfigs[prodiId],
  });
});

app.put('/api/admin/questions/:id', requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const target = store.questionBank.find((q) => q.id === id);
  if (!target) {
    res.status(404).json({ error: 'Soal tidak ditemukan.' });
    return;
  }
  const { variantLabel, scenario, tasks, activeAspects } = req.body as {
    variantLabel?: string;
    scenario?: string;
    tasks?: string[];
    activeAspects?: number[];
  };

  if (activeAspects !== undefined) {
    target.activeAspects = normalizeActiveAspects(activeAspects);
  }

  if (variantLabel !== undefined && variantLabel.trim()) {
    target.variantLabel = variantLabel.trim();
  }
  if (scenario !== undefined) {
    target.scenario = String(scenario).trim();
  }
  if (Array.isArray(tasks)) {
    target.tasks = tasks.map((t) => String(t).trim()).filter(Boolean);
  }
  target.updatedAt = new Date().toISOString();
  if (store.activeQuestionIds[target.prodiId][target.stationId] === target.id) {
    syncStationFromActiveQuestion(target.prodiId, target.stationId, target);
  }
  saveStore();
  broadcastStateToAuthed();
  res.json(target);
});

app.delete('/api/admin/questions/:id', requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const target = store.questionBank.find((q) => q.id === id);
  store.questionBank = store.questionBank.filter((q) => q.id !== id);
  if (target && store.activeQuestionIds[target.prodiId][target.stationId] === id) {
    const nextFallback = store.questionBank.find(
      (q) => q.prodiId === target.prodiId && q.stationId === target.stationId
    );
    if (nextFallback) {
      store.activeQuestionIds[target.prodiId][target.stationId] = nextFallback.id;
      syncStationFromActiveQuestion(target.prodiId, target.stationId, nextFallback);
    } else {
      delete store.activeQuestionIds[target.prodiId][target.stationId];
      syncStationFromActiveQuestion(target.prodiId, target.stationId, null);
    }
  }
  saveStore();
  broadcastStateToAuthed();
  res.json({ ok: true, deletedQuestionId: id });
});

app.post('/api/admin/questions/bulk-delete', requireAuth, requireAdmin, (req, res) => {
  const { ids } = req.body as { ids?: string[] };
  if (!Array.isArray(ids) || ids.length === 0) {
    res.status(400).json({ error: 'Daftar ID soal wajib diisi.' });
    return;
  }
  const idSet = new Set(ids.map((x) => String(x)));
  const targets = store.questionBank.filter((q) => idSet.has(q.id));
  const deletedQuestionIds = targets.map((q) => q.id);

  store.questionBank = store.questionBank.filter((q) => !idSet.has(q.id));

  const affectedStations = new Map<string, { prodiId: ProdiId; stationId: string }>();
  for (const t of targets) {
    if (store.activeQuestionIds[t.prodiId][t.stationId] === t.id) {
      affectedStations.set(`${t.prodiId}::${t.stationId}`, {
        prodiId: t.prodiId,
        stationId: t.stationId,
      });
    }
  }

  for (const { prodiId, stationId } of affectedStations.values()) {
    const nextFallback = store.questionBank.find(
      (q) => q.prodiId === prodiId && q.stationId === stationId
    );
    if (nextFallback) {
      store.activeQuestionIds[prodiId][stationId] = nextFallback.id;
      syncStationFromActiveQuestion(prodiId, stationId, nextFallback);
    } else {
      delete store.activeQuestionIds[prodiId][stationId];
      syncStationFromActiveQuestion(prodiId, stationId, null);
    }
  }

  saveStore();
  broadcastStateToAuthed();
  res.json({ ok: true, deletedQuestionIds });
});

// ========================
// ADMIN: EXAMINERS & PLOTTING
// ========================
app.post('/api/admin/examiners', requireAuth, requireAdmin, (req, res) => {
  const { name, username, pin } = req.body as {
    name?: string;
    username?: string;
    pin?: string;
  };
  const cleanName = String(name || '').trim();
  const cleanUser = String(username || '').trim();
  const cleanPin = String(pin || '').trim();

  if (!cleanName || cleanUser.length < 3 || cleanPin.length < 4) {
    res.status(400).json({
      error: 'Nama wajib diisi, username minimal 3 karakter, dan PIN minimal 4 karakter.',
    });
    return;
  }

  if (store.examiners.some((e) => e.username.toLowerCase() === cleanUser.toLowerCase())) {
    res.status(409).json({ error: `Username "${cleanUser}" sudah digunakan.` });
    return;
  }

  const { hash, salt } = hashPin(cleanPin);
  const examiner: StoredExaminer = {
    id: `exm-${crypto.randomUUID().slice(0, 8)}`,
    name: cleanName,
    username: cleanUser,
    pinHash: hash,
    pinSalt: salt,
    createdAt: new Date().toISOString(),
  };
  store.examiners.push(examiner);
  saveStore();
  broadcastStateToAuthed();

  res.json({
    id: examiner.id,
    name: examiner.name,
    username: examiner.username,
    createdAt: examiner.createdAt,
  });
});

app.post('/api/admin/examiners/batch', requireAuth, requireAdmin, (req, res) => {
  const { entries } = req.body as {
    entries?: Array<{ name: string; username: string; pin: string }>;
  };
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) {
    res.status(400).json({ error: 'Daftar penguji kosong.' });
    return;
  }

  const existingUsernames = new Set(store.examiners.map((e) => e.username.toLowerCase()));
  let added = 0;
  const skipped: string[] = [];

  for (const item of list) {
    const cleanName = String(item.name || '').trim();
    const cleanUser = String(item.username || '').trim();
    const cleanPin = String(item.pin || '').trim();
    if (!cleanName || cleanUser.length < 3 || cleanPin.length < 4) {
      skipped.push(cleanUser || cleanName || 'Baris tidak valid');
      continue;
    }
    if (existingUsernames.has(cleanUser.toLowerCase())) {
      skipped.push(`${cleanUser} (duplikat)`);
      continue;
    }
    existingUsernames.add(cleanUser.toLowerCase());
    const { hash, salt } = hashPin(cleanPin);
    store.examiners.push({
      id: `exm-${crypto.randomUUID().slice(0, 8)}`,
      name: cleanName,
      username: cleanUser,
      pinHash: hash,
      pinSalt: salt,
      createdAt: new Date().toISOString(),
    });
    added++;
  }

  saveStore();
  broadcastStateToAuthed();
  res.json({ added, skipped });
});

app.put('/api/admin/examiners/:id', requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const target = store.examiners.find((e) => e.id === id);
  if (!target) {
    res.status(404).json({ error: 'Penguji tidak ditemukan.' });
    return;
  }

  const { name, username, pin } = req.body as {
    name?: string;
    username?: string;
    pin?: string;
  };
  if (name && name.trim()) target.name = name.trim();
  if (username && username.trim()) {
    const cleanUser = username.trim();
    const dup = store.examiners.find(
      (e) => e.id !== id && e.username.toLowerCase() === cleanUser.toLowerCase()
    );
    if (dup) {
      res.status(409).json({ error: 'Username sudah dipakai penguji lain.' });
      return;
    }
    target.username = cleanUser;
  }
  if (pin && pin.trim().length >= 4) {
    const { hash, salt } = hashPin(pin.trim());
    target.pinHash = hash;
    target.pinSalt = salt;
  }

  saveStore();
  broadcastStateToAuthed();
  res.json({ ok: true });
});

app.delete('/api/admin/examiners/:id', requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const deletedPlottingIds = store.plotting.filter((p) => p.examinerId === id).map((p) => p.id);
  const deletedScheduleIds = (store.examinerSchedules || [])
    .filter((s) => s.examinerId === id)
    .map((s) => s.id);

  store.examiners = store.examiners.filter((e) => e.id !== id);
  store.plotting = store.plotting.filter((p) => p.examinerId !== id);
  if (Array.isArray(store.examinerSchedules)) {
    store.examinerSchedules = store.examinerSchedules.filter((s) => s.examinerId !== id);
  }
  saveStore();
  broadcastStateToAuthed();
  res.json({
    ok: true,
    deletedExaminerId: id,
    deletedPlottingIds,
    deletedScheduleIds,
  });
});

app.post('/api/admin/plotting/clear-examiner', requireAuth, requireAdmin, (req, res) => {
  const { prodiId, examinerId } = req.body as {
    prodiId?: ProdiId;
    examinerId?: string;
  };
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }
  if (!examinerId) {
    res.status(400).json({ error: 'Penguji wajib dipilih.' });
    return;
  }

  const scheduleId = `${prodiId}__${examinerId}`;
  const deletedPlottingIds = store.plotting
    .filter((p) => p.prodiId === prodiId && p.examinerId === examinerId)
    .map((p) => p.id);
  const deletedScheduleIds = (store.examinerSchedules || [])
    .filter((s) => s.id === scheduleId || (s.prodiId === prodiId && s.examinerId === examinerId))
    .map((s) => s.id);

  store.plotting = store.plotting.filter(
    (p) => !(p.prodiId === prodiId && p.examinerId === examinerId)
  );
  if (Array.isArray(store.examinerSchedules)) {
    store.examinerSchedules = store.examinerSchedules.filter(
      (s) => !(s.id === scheduleId || (s.prodiId === prodiId && s.examinerId === examinerId))
    );
  }

  saveStore();
  broadcastStateToAuthed();
  res.json({
    ok: true,
    deletedPlottingIds,
    deletedScheduleIds: deletedScheduleIds.length > 0 ? deletedScheduleIds : [scheduleId],
  });
});

app.put('/api/admin/plotting', requireAuth, requireAdmin, (req, res) => {
  const { prodiId, groupId, stationId, examinerId } = req.body as {
    prodiId?: ProdiId;
    groupId?: string;
    stationId?: string;
    examinerId?: string;
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }
  if (!groupId || !stationId) {
    res.status(400).json({ error: 'Kelompok dan Stase wajib dipilih.' });
    return;
  }

  const removedPlottingIds = store.plotting
    .filter((p) => p.prodiId === prodiId && p.groupId === groupId && p.stationId === stationId)
    .map((p) => p.id);

  // Remove existing plotting for this (prodiId, groupId, stationId)
  store.plotting = store.plotting.filter(
    (p) => !(p.prodiId === prodiId && p.groupId === groupId && p.stationId === stationId)
  );

  let createdPlottingId: string | null = null;
  if (examinerId) {
    createdPlottingId = `plt-${crypto.randomUUID().slice(0, 8)}`;
    store.plotting.push({
      id: createdPlottingId,
      prodiId,
      groupId,
      stationId,
      examinerId,
    });
  }

  saveStore();
  broadcastStateToAuthed();
  res.json({
    ok: true,
    deletedPlottingIds: removedPlottingIds,
    createdPlottingId,
  });
});

app.post('/api/admin/plotting/bulk-import', requireAuth, requireAdmin, (req, res) => {
  const { prodiId, rows } = req.body as {
    prodiId?: ProdiId;
    rows?: Array<{
      examDate: string;
      sessionNumber: number;
      groupName?: string;
      stationOrder?: number;
      stationId?: string;
      examinerName: string;
      username?: string;
      pin?: string;
    }>;
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }

  const inputRows = Array.isArray(rows) ? rows : [];
  if (inputRows.length === 0) {
    res.status(400).json({ error: 'Tidak ada baris plotting yang dikirim.' });
    return;
  }

  const prodiCfg = store.prodiConfigs[prodiId];
  const activeStations = prodiCfg.stations;
  if (!Array.isArray(store.examinerSchedules)) {
    store.examinerSchedules = [];
  }

  const makeUniqueUsername = (baseName: string, preferred?: string): string => {
    const existingSet = new Set(store.examiners.map((e) => e.username.toLowerCase()));
    const cleanPreferred = String(preferred || '')
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9._-]/g, '');
    if (cleanPreferred.length >= 3 && !existingSet.has(cleanPreferred)) {
      return cleanPreferred;
    }

    const stripped = baseName
      .toLowerCase()
      .replace(/\b(drg?|prof|ir|ns|apt|hj|h|s\.?tr\.?rad|s\.?ked|sp\.?rad|m\.?kes|m\.?tr\.?kes|m\.?sc|m\.?pd|ph\.?d|s\.?st|s\.?si|s\.?km|m\.?km|m\.?biomed|skm|sst)\b/gi, ' ')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim();
    const parts = stripped.split(/\s+/).filter(Boolean);
    const baseSlug = (parts.slice(0, 2).join('_') || 'penguji').slice(0, 24);
    let candidate = baseSlug.length >= 3 ? baseSlug : `${baseSlug}_osce`;
    let suffix = 2;
    while (existingSet.has(candidate.toLowerCase())) {
      candidate = `${baseSlug}_${suffix}`;
      suffix += 1;
    }
    return candidate;
  };

  const normalizeGroupKey = (name: string): string => {
    const trimmed = name.trim().toLowerCase().replace(/\s+/g, ' ');
    if (/^\d+$/.test(trimmed)) return `kelompok ${trimmed}`;
    return trimmed
      .replace(/^klp\.?\s*/i, 'kelompok ')
      .replace(/^kel\.?\s*/i, 'kelompok ')
      .replace(/^group\s*/i, 'kelompok ')
      .replace(/^grup\s*/i, 'kelompok ');
  };

  const createdExaminers: Array<{ id: string; name: string; username: string }> = [];
  const updatedExaminersMap = new Map<string, { id: string; name: string; username: string }>();
  const affectedSchedulesMap = new Map<string, ExaminerPlottingSchedule>();
  const affectedPlottingMap = new Map<string, PlottingAssignment>();
  const deletedPlottingIdsSet = new Set<string>();
  const generatedCredentials: Array<{ name: string; username: string; pin: string; isNew: boolean }> =
    [];

  let matchedSlotsCount = 0;
  let unmatchedGroupsCount = 0;
  let skippedRowsCount = 0;
  const now = new Date().toISOString();

  for (const raw of inputRows) {
    const examDate = parseFlexibleExamDate(raw.examDate);
    const sessionNumber = parseFlexibleSessionNumber(raw.sessionNumber);
    const examinerName = String(raw.examinerName || '').trim();
    const preferredUsername = String(raw.username || '').trim();
    const providedPin = String(raw.pin || '').trim();
    const groupName = String(raw.groupName || '').trim();

    if (!examDate || !sessionNumber || !examinerName) {
      skippedRowsCount += 1;
      continue;
    }

    const station =
      (raw.stationId ? activeStations.find((s) => s.id === raw.stationId) : undefined) ||
      (raw.stationOrder
        ? activeStations.find((s) => s.order === Number(raw.stationOrder))
        : undefined);

    // Strictly reject Stase Istirahat or stations outside active configuration
    if (!station) {
      skippedRowsCount += 1;
      continue;
    }

    // 1. Find or create examiner account without duplicate username
    let examiner =
      (preferredUsername
        ? store.examiners.find(
            (e) => e.username.toLowerCase() === preferredUsername.toLowerCase()
          )
        : undefined) ||
      store.examiners.find(
        (e) => e.name.trim().toLowerCase() === examinerName.toLowerCase()
      );

    if (!examiner) {
      const username = makeUniqueUsername(examinerName, preferredUsername);
      const pinToUse =
        /^\d{4,6}$/.test(providedPin) || providedPin.length >= 4
          ? providedPin.slice(0, 12)
          : String(1000 + crypto.randomInt(0, 9000));
      const { hash, salt } = hashPin(pinToUse);
      examiner = {
        id: `exm-${crypto.randomUUID().slice(0, 8)}`,
        name: examinerName,
        username,
        pinHash: hash,
        pinSalt: salt,
        createdAt: now,
      };
      store.examiners.push(examiner);
      createdExaminers.push({
        id: examiner.id,
        name: examiner.name,
        username: examiner.username,
      });
      generatedCredentials.push({
        name: examiner.name,
        username: examiner.username,
        pin: pinToUse,
        isNew: true,
      });
    } else {
      let changed = false;
      if (providedPin.length >= 4) {
        const { hash, salt } = hashPin(providedPin.slice(0, 12));
        examiner.pinHash = hash;
        examiner.pinSalt = salt;
        generatedCredentials.push({
          name: examiner.name,
          username: examiner.username,
          pin: providedPin.slice(0, 12),
          isNew: false,
        });
      }
      if (examinerName && examiner.name !== examinerName) {
        examiner.name = examinerName;
        changed = true;
      }
      if (
        changed &&
        !createdExaminers.some((c) => c.id === examiner!.id)
      ) {
        updatedExaminersMap.set(examiner.id, {
          id: examiner.id,
          name: examiner.name,
          username: examiner.username,
        });
      }
    }

    // 2. Upsert ExaminerPlottingSchedule key: `${examDate}|${sessionNumber}|${station.id}`
    const scheduleId = `${prodiId}__${examiner.id}`;
    const baseKey = `${examDate}|${sessionNumber}`;
    const encodedKey = `${baseKey}|${station.id}`.slice(0, 40);

    let sched = store.examinerSchedules.find((s) => s.id === scheduleId);
    if (!sched) {
      sched = {
        id: scheduleId,
        prodiId,
        examinerId: examiner.id,
        examinerName: examiner.name,
        stationId: station.id,
        stationOrder: station.order,
        stationName: station.name,
        scheduleKeys: [encodedKey],
        updatedAt: now,
      };
      store.examinerSchedules.push(sched);
    } else {
      const nextKeys = (sched.scheduleKeys || []).filter((k) => !k.startsWith(`${baseKey}|`) && k !== baseKey);
      nextKeys.push(encodedKey);
      sched.examinerName = examiner.name;
      sched.stationId = station.id;
      sched.stationOrder = station.order;
      sched.stationName = station.name;
      sched.scheduleKeys = nextKeys.slice(0, 100);
      sched.updatedAt = now;
    }
    affectedSchedulesMap.set(sched.id, sched);

    // 3. Match Group on (prodiId, examDate, sessionNumber, groupName) and assign plotting slot
    let matchedGroups: Group[] = [];
    if (groupName) {
      const targetNorm = normalizeGroupKey(groupName);
      const exactGroup = store.groups.find(
        (g) =>
          g.prodiId === prodiId &&
          matchesExamSchedule(g, examDate, sessionNumber) &&
          normalizeGroupKey(g.name) === targetNorm
      );
      if (exactGroup) {
        matchedGroups = [exactGroup];
      }
    } else {
      matchedGroups = store.groups.filter(
        (g) => g.prodiId === prodiId && matchesExamSchedule(g, examDate, sessionNumber)
      );
    }

    if (matchedGroups.length === 0) {
      unmatchedGroupsCount += 1;
      continue;
    }

    for (const grp of matchedGroups) {
      const existingPlts = store.plotting.filter(
        (p) => p.prodiId === prodiId && p.groupId === grp.id && p.stationId === station.id
      );
      for (const oldPlt of existingPlts) {
        deletedPlottingIdsSet.add(oldPlt.id);
        affectedPlottingMap.delete(oldPlt.id);
      }
      store.plotting = store.plotting.filter(
        (p) => !(p.prodiId === prodiId && p.groupId === grp.id && p.stationId === station.id)
      );

      const newPlt: PlottingAssignment = {
        id: `plt-${crypto.randomUUID().slice(0, 8)}`,
        prodiId,
        groupId: grp.id,
        stationId: station.id,
        examinerId: examiner.id,
      };
      store.plotting.push(newPlt);
      affectedPlottingMap.set(newPlt.id, newPlt);
      matchedSlotsCount += 1;
    }
  }

  saveStore();
  broadcastStateToAuthed();

  res.json({
    ok: true,
    createdExaminers,
    updatedExaminers: Array.from(updatedExaminersMap.values()),
    affectedSchedules: Array.from(affectedSchedulesMap.values()),
    affectedPlotting: Array.from(affectedPlottingMap.values()),
    deletedPlottingIds: Array.from(deletedPlottingIdsSet),
    matchedSlotsCount,
    unmatchedGroupsCount,
    skippedRowsCount,
    generatedCredentials,
  });
});

app.put('/api/admin/plotting/examiner-schedule', requireAuth, requireAdmin, (req, res) => {
  const { prodiId, examinerId, stationId, scheduleKeys, assignments } = req.body as {
    prodiId?: ProdiId;
    examinerId?: string;
    stationId?: string;
    scheduleKeys?: string[];
    assignments?: Array<{ groupId: string; stationId?: string }>;
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }
  if (!examinerId) {
    res.status(400).json({ error: 'Penguji wajib dipilih.' });
    return;
  }

  const prodiCfg = store.prodiConfigs[prodiId];
  const station = prodiCfg.stations.find((s) => s.id === stationId);
  if (!station) {
    res.status(400).json({ error: 'Stase bertugas tidak valid untuk prodi ini.' });
    return;
  }

  const examinerName =
    examinerId === 'exm-shared-dosen'
      ? store.sharedExaminerCredential.name
      : store.examiners.find((e) => e.id === examinerId)?.name || 'Dosen Penguji';

  const validStationIds = new Set(prodiCfg.stations.map((s) => s.id));
  const parsedEntries: Array<{
    raw: string;
    baseKey: string;
    examDate: string;
    sessionNumber: number;
    stationId: string;
  }> = [];
  const seenBaseKeys = new Set<string>();

  for (const rawItem of Array.isArray(scheduleKeys) ? scheduleKeys : []) {
    const trimmed = String(rawItem || '').trim();
    const match = trimmed.match(/^(\d{4}-\d{2}-\d{2}|)\|(10|[1-9])(?:\|([a-zA-Z0-9_-]{1,28}))?$/);
    if (!match) continue;
    const examDate = match[1] || '';
    const sessionNumber = Number(match[2]);
    const baseKey = `${examDate}|${sessionNumber}`;
    if (seenBaseKeys.has(baseKey)) continue;
    seenBaseKeys.add(baseKey);
    const candidateStationId = match[3] && validStationIds.has(match[3]) ? match[3] : station.id;
    const encoded = `${baseKey}|${candidateStationId}`.slice(0, 40);
    parsedEntries.push({
      raw: encoded,
      baseKey,
      examDate,
      sessionNumber,
      stationId: candidateStationId,
    });
    if (parsedEntries.length >= 100) break;
  }

  // Resolve explicit per-group circuit assignments when supplied (1 Kelompok = 1 Sirkuit Stase)
  const matchedAssignments: Array<{ group: Group; stationId: string }> = [];
  if (Array.isArray(assignments)) {
    const seenSessionForExaminer = new Set<string>();
    const groupById = new Map(
      store.groups.filter((g) => g.prodiId === prodiId).map((g) => [g.id, g])
    );
    for (const item of assignments) {
      const grp = groupById.get(String(item?.groupId || '').trim());
      if (!grp) continue;
      const gDate = getItemExamDate(grp, '');
      const gSess = getItemSessionNumber(grp, 1);
      const sessionKey = `${gDate}|${gSess}`;
      // Enforce 1 examiner = max 1 group circuit per Date+Session
      if (seenSessionForExaminer.has(sessionKey)) continue;
      seenSessionForExaminer.add(sessionKey);
      const slotStId =
        item?.stationId && validStationIds.has(item.stationId) ? item.stationId : station.id;
      matchedAssignments.push({ group: grp, stationId: slotStId });
    }
  } else {
    // Legacy fallback when explicit assignments array is omitted
    const stationByBaseKey = new Map<string, string>();
    for (const entry of parsedEntries) {
      stationByBaseKey.set(entry.baseKey, entry.stationId);
    }
    for (const grp of store.groups) {
      if (grp.prodiId !== prodiId) continue;
      const gDate = getItemExamDate(grp, '');
      const gSession = getItemSessionNumber(grp, 1);
      const exactKey = `${gDate}|${gSession}`;
      const fallbackSessionKey = `|${gSession}`;
      const assignedStationId =
        stationByBaseKey.get(exactKey) || stationByBaseKey.get(fallbackSessionKey);
      if (assignedStationId) {
        matchedAssignments.push({ group: grp, stationId: assignedStationId });
      }
    }
  }

  // Keep scheduleKeys synchronized with matched group circuits when explicit assignments exist
  let cleanKeys = parsedEntries.map((e) => e.raw);
  if (Array.isArray(assignments) && matchedAssignments.length > 0) {
    const derivedKeys: string[] = [];
    const seenDerived = new Set<string>();
    for (const { group: grp, stationId: slotStId } of matchedAssignments) {
      const gDate = getItemExamDate(grp, '');
      const gSess = getItemSessionNumber(grp, 1);
      const base = `${gDate}|${gSess}`;
      if (seenDerived.has(base)) continue;
      seenDerived.add(base);
      derivedKeys.push(`${base}|${slotStId}`.slice(0, 40));
    }
    cleanKeys = derivedKeys;
  } else if (Array.isArray(assignments) && assignments.length === 0) {
    cleanKeys = [];
  }

  const primaryStation =
    (matchedAssignments[0]
      ? prodiCfg.stations.find((s) => s.id === matchedAssignments[0].stationId)
      : undefined) || station;

  const scheduleId = `${prodiId}__${examinerId}`;
  const updatedSchedule: ExaminerPlottingSchedule = {
    id: scheduleId,
    prodiId,
    examinerId,
    examinerName,
    stationId: primaryStation.id,
    stationOrder: primaryStation.order,
    stationName: primaryStation.name,
    scheduleKeys: cleanKeys,
    updatedAt: new Date().toISOString(),
  };

  if (!Array.isArray(store.examinerSchedules)) {
    store.examinerSchedules = [];
  }
  const existingIdx = store.examinerSchedules.findIndex((item) => item.id === scheduleId);
  if (existingIdx >= 0) {
    store.examinerSchedules[existingIdx] = updatedSchedule;
  } else {
    store.examinerSchedules.push(updatedSchedule);
  }

  const matchingGroupIdSet = new Set(matchedAssignments.map((item) => item.group.id));

  // Remove old plotting entries belonging specifically to this examiner in this prodi
  store.plotting = store.plotting.filter(
    (p) => !(p.prodiId === prodiId && p.examinerId === examinerId)
  );

  // Assign this examiner to the chosen station for every matching group (replacing any conflicting assignment on the exact same group+station slot)
  const createdPlottings: PlottingAssignment[] = [];
  for (const { group: grp, stationId: slotStationId } of matchedAssignments) {
    store.plotting = store.plotting.filter(
      (p) => !(p.prodiId === prodiId && p.groupId === grp.id && p.stationId === slotStationId)
    );
    const nextPlot: PlottingAssignment = {
      id: `plt_${prodiId}_${grp.id}_${slotStationId}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120),
      prodiId,
      groupId: grp.id,
      stationId: slotStationId,
      examinerId,
    };
    store.plotting.push(nextPlot);
    createdPlottings.push(nextPlot);
  }

  saveStore();
  broadcastStateToAuthed();
  res.json({
    ok: true,
    schedule: updatedSchedule,
    matchedGroupIds: Array.from(matchingGroupIdSet),
    assignments: createdPlottings.map((p) => ({ groupId: p.groupId, stationId: p.stationId })),
    plottingCount: createdPlottings.length,
  });
});

// ========================
// TIMER CONTROL ROUTES
// ========================
app.post('/api/admin/timer/:prodiId/config', requireAuth, requireAdminOrIt, (req, res) => {
  const prodiId = req.params.prodiId as ProdiId;
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Prodi tidak valid.' });
    return;
  }

  const {
    readDuration,
    examDuration,
    transitionDuration,
    totalRotations,
    autoAdvanceRotation,
    voiceAnnouncementMode,
    voiceLanguage,
  } = req.body as Partial<TimerState>;
  const timer = store.timers[prodiId];

  if (typeof readDuration === 'number' && Number.isFinite(readDuration) && readDuration >= 5 && readDuration <= 600) {
    timer.readDuration = Math.round(readDuration);
  }
  if (typeof examDuration === 'number' && Number.isFinite(examDuration) && examDuration >= 10 && examDuration <= 3600) {
    timer.examDuration = Math.round(examDuration);
  }
  if (
    typeof transitionDuration === 'number' &&
    Number.isFinite(transitionDuration) &&
    transitionDuration >= 3 &&
    transitionDuration <= 300
  ) {
    timer.transitionDuration = Math.round(transitionDuration);
  }
  if (typeof totalRotations === 'number' && Number.isFinite(totalRotations) && totalRotations >= 1 && totalRotations <= 20) {
    timer.totalRotations = Math.round(totalRotations);
  }
  if (typeof autoAdvanceRotation === 'boolean') {
    timer.autoAdvanceRotation = autoAdvanceRotation;
  }
  if (
    voiceAnnouncementMode === 'central_only' ||
    voiceAnnouncementMode === 'all_devices' ||
    voiceAnnouncementMode === 'off'
  ) {
    timer.voiceAnnouncementMode = voiceAnnouncementMode;
  }
  if (voiceLanguage === 'id' || voiceLanguage === 'en') {
    timer.voiceLanguage = voiceLanguage;
  }

  if (timer.phase === 'IDLE') {
    anchorStoppedPhase(timer, 'IDLE', timer.readDuration);
  } else {
    timer.lastUpdatedAt = Date.now();
  }
  saveStore();
  broadcastTimer(prodiId);
  res.json(timer);
});

function resolveActivePauseLogsForProdi(
  prodiId: ProdiId,
  resolvedBy: string,
  nowIso: string
): PauseIncidentLog[] {
  const resolved: PauseIncidentLog[] = [];
  if (!Array.isArray(store.pauseLogs)) {
    store.pauseLogs = [];
    return resolved;
  }
  for (const log of store.pauseLogs) {
    if (normalizeProdiId(log.prodiId) === prodiId && log.status === 'ACTIVE') {
      log.status = 'RESOLVED';
      log.resolvedAt = nowIso;
      log.resolvedBy = resolvedBy;
      log.updatedAt = nowIso;
      resolved.push(log);
    }
  }
  return resolved;
}

app.post('/api/admin/timer/:prodiId/action', requireAuth, requireAdminOrIt, (req: AuthedRequest, res) => {
  const prodiId = req.params.prodiId as ProdiId;
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Prodi tidak valid.' });
    return;
  }

  const actorRole = req.user?.role === 'it' ? 'it' : 'admin';
  const actorLabel = req.user?.name || (actorRole === 'it' ? 'Tim IT' : 'Admin / KOC');

  const { action, rotation } = req.body as {
    action?:
      | 'start'
      | 'pause'
      | 'resume'
      | 'reset'
      | 'next_rotation'
      | 'set_rotation'
      | 'announce_prep';
    rotation?: number;
  };
  const timer = store.timers[prodiId];
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  let resolvedPauseLogs: PauseIncidentLog[] = [];

  if (action === 'announce_prep') {
    timer.lastUpdatedAt = nowMs;
    emitBell(timer, 'SESSION_PREP');
  } else if (action === 'start') {
    const prodiCfg = store.prodiConfigs[prodiId];
    if (prodiCfg) {
      timer.totalRotations = Math.max(prodiCfg.stations.length + 1, prodiCfg.totalRotations);
      reconcileProdiScheduleAfterGroupMutation(prodiId);
    }
    warning1mEmittedByProdi[prodiId] = '';
    timer.currentRotation = 1;
    timer.phase = 'READING';
    timer.previousPhase = null;
    timer.pausedBy = null;
    anchorRunningPhase(timer, timer.readDuration, nowMs);
    emitBell(timer, 'START_READ');
  } else if (action === 'pause') {
    if (
      timer.phase === 'READING' ||
      timer.phase === 'EXAM' ||
      timer.phase === 'WARNING' ||
      timer.phase === 'TRANSITION'
    ) {
      const frozenRemaining = getCurrentServerRemainingSeconds(timer, nowMs);
      timer.previousPhase = timer.phase;
      timer.phase = 'PAUSED';
      timer.pausedBy = {
        examinerId: actorRole === 'it' ? 'tim-it' : 'admin-koc',
        examinerName: actorLabel,
        stationId: '-',
        stationName: actorRole === 'it' ? 'Kontrol Tim IT' : 'Kontrol Pusat',
        groupName: '-',
        pausedAt: nowIso,
      };
      anchorStoppedPhase(timer, 'PAUSED', frozenRemaining, nowMs);
    }
  } else if (action === 'resume') {
    if (timer.phase === 'PAUSED') {
      if (timer.previousPhase) {
        const resumeFrom = Math.max(
          0,
          Math.round(timer.remainingSecondsOnPause ?? timer.remainingSeconds)
        );
        timer.phase = timer.previousPhase;
        anchorRunningPhase(timer, resumeFrom, nowMs);
      } else {
        // Resuming after manual rotation stop
        if (timer.currentRotation < timer.totalRotations) {
          timer.currentRotation += 1;
          warning1mEmittedByProdi[prodiId] = '';
          timer.phase = 'READING';
          anchorRunningPhase(timer, timer.readDuration, nowMs);
          emitBell(timer, 'START_READ');
        } else {
          timer.phase = 'FINISHED';
          anchorStoppedPhase(timer, 'FINISHED', 0, nowMs);
        }
      }
      timer.previousPhase = null;
      timer.pausedBy = null;
    }
    resolvedPauseLogs = resolveActivePauseLogsForProdi(
      prodiId,
      actorLabel,
      nowIso
    );
  } else if (action === 'reset') {
    const prodiCfg = store.prodiConfigs[prodiId];
    if (prodiCfg) {
      timer.totalRotations = Math.max(prodiCfg.stations.length + 1, prodiCfg.totalRotations);
    }
    warning1mEmittedByProdi[prodiId] = '';
    timer.currentRotation = 1;
    timer.phase = 'IDLE';
    timer.previousPhase = null;
    timer.pausedBy = null;
    anchorStoppedPhase(timer, 'IDLE', timer.readDuration, nowMs);
    timer.lastBellEvent = null;
    resolvedPauseLogs = resolveActivePauseLogsForProdi(
      prodiId,
      actorLabel,
      nowIso
    );
  } else if (action === 'next_rotation') {
    warning1mEmittedByProdi[prodiId] = '';
    if (timer.currentRotation < timer.totalRotations) {
      timer.currentRotation += 1;
      timer.phase = 'READING';
      timer.previousPhase = null;
      timer.pausedBy = null;
      anchorRunningPhase(timer, timer.readDuration, nowMs);
      emitBell(timer, 'START_READ');
    } else {
      timer.phase = 'FINISHED';
      anchorStoppedPhase(timer, 'FINISHED', 0, nowMs);
      emitBell(timer, 'ALL_DONE');
    }
    resolvedPauseLogs = resolveActivePauseLogsForProdi(
      prodiId,
      req.user?.name || 'Admin / KOC',
      nowIso
    );
  } else if (action === 'set_rotation' && typeof rotation === 'number') {
    warning1mEmittedByProdi[prodiId] = '';
    timer.currentRotation = Math.min(timer.totalRotations, Math.max(1, Math.round(rotation)));
    timer.phase = 'IDLE';
    timer.previousPhase = null;
    timer.pausedBy = null;
    anchorStoppedPhase(timer, 'IDLE', timer.readDuration, nowMs);
  }

  saveStore();
  broadcastTimer(prodiId);
  for (const resolvedLog of resolvedPauseLogs) {
    broadcastPauseLog(resolvedLog);
  }
  if (action === 'start' || action === 'reset') {
    broadcastStateToAuthed();
  }
  res.json({ ...timer, resolvedPauseLogs });
});

app.post('/api/timer/:prodiId/emergency-pause', requireAuth, (req: AuthedRequest, res) => {
  const prodiId = req.params.prodiId as ProdiId;
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Prodi tidak valid.' });
    return;
  }

  const user = req.user!;
  const { stationId, groupId, assessorName, reason } = req.body as {
    stationId?: string;
    groupId?: string;
    assessorName?: string;
    reason?: string;
  };

  const trimmedReason = String(reason || '').trim().slice(0, 500);
  if (trimmedReason.length < 3) {
    res.status(400).json({
      error: 'Alasan pause wajib diisi (minimal 3 karakter) sebelum menghentikan ujian.',
    });
    return;
  }

  if (user.role === 'examiner') {
    if (normalizeProdiId(user.prodiId) !== prodiId) {
      res.status(403).json({ error: 'Prodi tidak sesuai dengan sesi login.' });
      return;
    }
    const prodiGroups = store.groups.filter((g) => normalizeProdiId(g.prodiId) === prodiId);
    const prodiStudents = store.students.filter((s) => normalizeProdiId(s.prodiId) === prodiId);
    const prodiPlotting = store.plotting.filter((p) => normalizeProdiId(p.prodiId) === prodiId);
    const prodiSchedules = (store.examinerSchedules || []).filter(
      (es) => normalizeProdiId(es.prodiId) === prodiId
    );
    const assigned = resolveExaminerAssignedSlots({
      user,
      prodiConfig: store.prodiConfigs[prodiId],
      groups: prodiGroups,
      students: prodiStudents,
      examiners: toPublicExaminers(store.examiners),
      plotting: prodiPlotting,
      examinerSchedules: prodiSchedules,
      activeGroupId: store.activeGroupIds[prodiId] ?? null,
    });
    const isAllowedStation = stationId
      ? assigned.allMatchedStationIds.has(stationId)
      : assigned.allMatchedStationIds.size > 0;
    const isLegacyPlotted = prodiPlotting.some(
      (p) =>
        p.examinerId === user.id &&
        (!stationId || p.stationId === stationId) &&
        (!groupId || p.groupId === groupId)
    );
    if (!isAllowedStation && !isLegacyPlotted) {
      res.status(403).json({ error: 'Anda tidak di-plot pada stase/kelompok ini.' });
      return;
    }
  }

  const timer = store.timers[prodiId];
  if (
    timer.phase !== 'READING' &&
    timer.phase !== 'EXAM' &&
    timer.phase !== 'WARNING' &&
    timer.phase !== 'TRANSITION'
  ) {
    res.status(400).json({ error: 'Timer sedang tidak berjalan.' });
    return;
  }

  const prodiCfg = store.prodiConfigs[prodiId];
  const station = prodiCfg.stations.find((s) => s.id === stationId);
  const group = store.groups.find((g) => g.id === groupId);
  const plottedAssign =
    stationId && groupId
      ? store.plotting.find(
          (p) => p.prodiId === prodiId && p.stationId === stationId && p.groupId === groupId
        )
      : undefined;
  const plottedExaminer = plottedAssign
    ? store.examiners.find((e) => e.id === plottedAssign.examinerId)
    : undefined;
  const effectiveName =
    user.isSharedExaminer
      ? String(assessorName || '').trim() || plottedExaminer?.name || user.name
      : user.name;

  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const frozenRemaining = getCurrentServerRemainingSeconds(timer, nowMs);
  const stationOrder = station?.order || 0;
  const stationLabel = station ? `Stase ${station.order}: ${station.name}` : 'Bilik Penguji';
  const pauseLog: PauseIncidentLog = {
    id: `pause-${nowMs}-${crypto.randomBytes(3).toString('hex')}`,
    prodiId,
    prodiName: prodiCfg.name || (prodiId === 'radiologi' ? 'Prodi Radiologi' : 'Prodi TRP'),
    stationId: stationId || '-',
    stationOrder,
    stationName: stationLabel,
    groupId: groupId || '-',
    groupName: group?.name || '-',
    examinerId: user.id,
    examinerName: effectiveName,
    reason: trimmedReason,
    pausedAt: nowIso,
    status: 'ACTIVE',
    kocReply: undefined,
    kocReplyBy: undefined,
    kocRepliedAt: null,
    replies: [],
    resolvedAt: null,
    resolvedBy: null,
    updatedAt: nowIso,
  };

  if (!Array.isArray(store.pauseLogs)) {
    store.pauseLogs = [];
  }
  store.pauseLogs.unshift(pauseLog);
  if (store.pauseLogs.length > 200) {
    store.pauseLogs = store.pauseLogs.slice(0, 200);
  }

  timer.previousPhase = timer.phase;
  timer.phase = 'PAUSED';
  timer.pausedBy = {
    examinerId: user.id,
    examinerName: effectiveName,
    stationId: stationId || '-',
    stationName: stationLabel,
    groupName: group?.name || '-',
    pausedAt: nowIso,
    reason: trimmedReason,
    pauseLogId: pauseLog.id,
  };
  anchorStoppedPhase(timer, 'PAUSED', frozenRemaining, nowMs);
  emitBell(timer, 'EMERGENCY_PAUSE');

  saveStore();
  broadcastTimer(prodiId);
  broadcastPauseLog(pauseLog);
  res.json({ ...timer, activePauseLog: pauseLog });
});

app.post('/api/admin/pause-logs/:logId/reply', requireAuth, requireAdminOrIt, (req: AuthedRequest, res) => {
  const { logId } = req.params;
  const message = String((req.body as { message?: string })?.message || '')
    .trim()
    .slice(0, 1000);
  if (!message) {
    res.status(400).json({ error: 'Isi balasan/instruksi tidak boleh kosong.' });
    return;
  }

  if (!Array.isArray(store.pauseLogs)) {
    store.pauseLogs = [];
  }
  const target = store.pauseLogs.find((item) => item.id === logId);
  if (!target) {
    res.status(404).json({ error: 'Log notifikasi pause tidak ditemukan.' });
    return;
  }

  const nowIso = new Date().toISOString();
  const senderName = req.user?.name || (req.user?.role === 'it' ? 'Tim IT' : 'Admin / KOC');
  const replyItem: PauseLogReply = {
    id: `reply-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
    senderName,
    senderRole: 'admin',
    message,
    createdAt: nowIso,
  };

  target.kocReply = message;
  target.kocReplyBy = senderName;
  target.kocRepliedAt = nowIso;
  target.replies = [...(Array.isArray(target.replies) ? target.replies : []), replyItem];
  target.updatedAt = nowIso;

  saveStore();
  broadcastPauseLog(target);
  res.json({ pauseLog: target });
});

app.post('/api/admin/pause-logs/:logId/resolve', requireAuth, requireAdminOrIt, (req: AuthedRequest, res) => {
  const { logId } = req.params;
  const target = (store.pauseLogs || []).find((item) => item.id === logId);
  if (!target) {
    res.status(404).json({ error: 'Log notifikasi pause tidak ditemukan.' });
    return;
  }
  const nowIso = new Date().toISOString();
  target.status = 'RESOLVED';
  target.resolvedAt = nowIso;
  target.resolvedBy = req.user?.name || (req.user?.role === 'it' ? 'Tim IT' : 'Admin / KOC');
  target.updatedAt = nowIso;

  saveStore();
  broadcastPauseLog(target);
  res.json({ pauseLog: target });
});

// ========================
// SCORING & VALIDATION + AUTO NOTIFICATION
// ========================
app.post('/api/scores', requireAuth, (req: AuthedRequest, res) => {
  const user = req.user!;
  if (user.role === 'it') {
    res.status(403).json({ error: 'Akses ditolak. Akun Tim IT hanya untuk Timer & Monitoring.' });
    return;
  }
  const {
    prodiId,
    studentId,
    stationId,
    groupId,
    aspectScores,
    globalRating,
    quickTags,
    notes,
    questionFeedback,
    questionId,
    questionVariant,
    questionTitle,
    validated,
    assessorName,
  } = req.body as {
    prodiId?: ProdiId;
    studentId?: string;
    stationId?: string;
    groupId?: string;
    aspectScores?: Record<number, number>;
    globalRating?: GlobalRatingCode | null;
    quickTags?: string[];
    notes?: string;
    questionFeedback?: string;
    questionId?: string;
    questionVariant?: string;
    questionTitle?: string;
    validated?: boolean;
    assessorName?: string;
  };

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }
  if (!studentId || !stationId || !groupId) {
    res.status(400).json({ error: 'Data peserta, stase, dan kelompok wajib lengkap.' });
    return;
  }

  const config = store.prodiConfigs[prodiId];
  const station = config.stations.find((s) => s.id === stationId);
  const student = store.students.find(
    (s) => s.id === studentId && normalizeProdiId(s.prodiId) === prodiId
  );
  const groupObjForAuth = store.groups.find(
    (g) => g.id === groupId && normalizeProdiId(g.prodiId) === prodiId
  );
  if (!station || !student) {
    res.status(404).json({ error: 'Stase atau mahasiswa tidak ditemukan.' });
    return;
  }

  if (user.role === 'examiner') {
    if (normalizeProdiId(user.prodiId) !== prodiId) {
      res.status(403).json({ error: 'Prodi tidak sesuai dengan sesi Anda.' });
      return;
    }
    const isLiveSubstituted = doesExaminerIdentityMatch(
      user,
      station.liveExaminerId,
      station.liveExaminerName
    );
    const hasOtherLiveSubstitute =
      Boolean(
        String(station.liveExaminerId || '').trim() ||
          String(station.liveExaminerName || '').trim()
      ) && !isLiveSubstituted;

    const examinerById = new Map(store.examiners.map((e) => [e.id, e]));
    const groupMatchesKoc = groupObjForAuth
      ? matchesExamSchedule(groupObjForAuth, config.activeExamDate, config.activeSession)
      : false;

    const isPlotted =
      !hasOtherLiveSubstitute &&
      groupMatchesKoc &&
      store.plotting.some((p) => {
        if (normalizeProdiId(p.prodiId) !== prodiId) return false;
        if (p.stationId !== stationId || p.groupId !== groupId) return false;
        const ex = examinerById.get(p.examinerId);
        return doesExaminerIdentityMatch(user, p.examinerId, ex?.name);
      });

    const isSchedulePlotted =
      !hasOtherLiveSubstitute &&
      groupMatchesKoc &&
      (store.examinerSchedules || []).some((es) => {
        if (normalizeProdiId(es.prodiId) !== prodiId) return false;
        if (!doesExaminerIdentityMatch(user, es.examinerId, es.examinerName)) return false;
        const rawKeys = Array.isArray(es.scheduleKeys) ? es.scheduleKeys : [];
        if (rawKeys.length === 0) return false;
        const gDate = groupObjForAuth ? getItemExamDate(groupObjForAuth, '') : '';
        const gSes = groupObjForAuth ? getItemSessionNumber(groupObjForAuth, 1) : 0;
        const matchingKeys = rawKeys.filter((rk) => {
          const [dPartRaw = '', sPartRaw = ''] = String(rk || '').split('|');
          const dNorm = parseFlexibleExamDate(dPartRaw);
          const sNorm = Number(sPartRaw) || 0;
          const dateOk = !dNorm || !gDate || dNorm === gDate;
          const sesOk = sNorm === 0 || gSes === 0 || sNorm === gSes;
          return dateOk && sesOk;
        });
        if (matchingKeys.length === 0) return false;
        const resolvedStId =
          matchingKeys.map((rk) => String(rk || '').split('|')[2]).find(Boolean) || es.stationId;
        return resolvedStId === stationId;
      });

    if (!isLiveSubstituted && !isPlotted && !isSchedulePlotted) {
      res.status(403).json({
        error:
          'Akun Anda tidak memiliki jadwal menguji pada stase & sesi aktif ini. Silakan hubungi KOC.',
      });
      return;
    }
  }

  if (isStudentAbsent(student)) {
    res.status(400).json({
      error: `Peserta "${student.name}" berstatus ${student.attendanceStatus}. Penilaian dinonaktifkan oleh KOC.`,
    });
    return;
  }

  const plottedAssign = store.plotting.find(
    (p) =>
      normalizeProdiId(p.prodiId) === prodiId &&
      p.stationId === stationId &&
      p.groupId === groupId
  );
  const plottedExaminer = plottedAssign
    ? plottedAssign.examinerId === 'exm-shared-dosen'
      ? { id: 'exm-shared-dosen', name: store.sharedExaminerCredential.name }
      : store.examiners.find((e) => e.id === plottedAssign.examinerId)
    : undefined;
  const liveSubName = String(station.liveExaminerName || '').trim().slice(0, 140);
  const liveSubId = String(station.liveExaminerId || '').trim().slice(0, 128);
  const effectiveExaminerId = liveSubName
    ? liveSubId && /^[a-zA-Z0-9_-]+$/.test(liveSubId)
      ? liveSubId
      : user.id
    : user.id;
  const effectiveExaminerName = liveSubName
    ? liveSubName
    : user.isSharedExaminer
      ? String(assessorName || '').trim().slice(0, 120) || plottedExaminer?.name || user.name
      : user.name;

  const stationAspects = normalizeActiveAspects(station.activeAspects);
  const cleanAspectScores: Record<number, number> = {};
  for (const aspectId of stationAspects) {
    const rawVal = aspectScores?.[aspectId];
    if (rawVal === undefined || rawVal === null || Number.isNaN(Number(rawVal))) {
      res.status(400).json({
        error: `Seluruh ${stationAspects.length} aspek aktif harus diberi nilai (0–3).`,
      });
      return;
    }
    cleanAspectScores[aspectId] = Math.min(3, Math.max(0, Math.round(Number(rawVal))));
  }

  const isValidGlobal =
    globalRating === 'S' ||
    globalRating === 'L' ||
    globalRating === 'B' ||
    globalRating === 'TL';

  if (!isValidGlobal) {
    res.status(400).json({
      error: 'Predikat Global Rating Scale (S, L, B, atau TL) wajib dipilih sebelum menyimpan.',
    });
    return;
  }

  const resolvedGlobalRating: GlobalRatingCode = globalRating;
  const resolvedGlobalScore: 4 | 3 | 2 | 1 = GLOBAL_RATING_WEIGHT[resolvedGlobalRating];

  const effectiveDivisor = getEffectiveStationDivisor(stationAspects, config.divisor);
  const calc = calculateStationScore(
    cleanAspectScores,
    stationAspects,
    effectiveDivisor,
    config.passingGrade
  );

  const compositeId = `${prodiId}::${studentId}::${stationId}`;
  const now = new Date().toISOString();
  const isValidated = Boolean(validated);
  const groupObj = store.groups.find((g) => g.id === groupId);
  const resolvedExamDate =
    getItemExamDate(student, '') ||
    (groupObj ? getItemExamDate(groupObj, '') : '') ||
    (isValidIsoDate(config.activeExamDate) ? String(config.activeExamDate) : '');
  const resolvedSessionNumber = getItemSessionNumber(
    student,
    groupObj ? getItemSessionNumber(groupObj, 1) : 1
  );
  const deterministicDocId = buildDeterministicScoreDocId({
    prodiId,
    examDate: resolvedExamDate,
    sessionNumber: resolvedSessionNumber,
    nim: student.nim,
    studentId: student.id,
    stationOrder: station.order,
    stationId: station.id,
  });

  const resolvedActiveQuestion =
    (questionId ? store.questionBank.find((q) => q.id === questionId) : undefined) ||
    resolveActiveQuestionForStation({
      prodiId,
      station,
      questionBank: store.questionBank,
      activeQuestionIds: store.activeQuestionIds[prodiId] || {},
      activePackage: config.activeQuestionPackage,
    }) ||
    (station.syncedFromQuestionId
      ? store.questionBank.find((q) => q.id === station.syncedFromQuestionId)
      : undefined);

  const resolvedQuestionId =
    String(questionId || resolvedActiveQuestion?.id || '').trim().slice(0, 160) || undefined;
  const resolvedQuestionVariant =
    String(
      questionVariant || resolvedActiveQuestion?.variantLabel || station.syncedQuestionLabel || ''
    )
      .trim()
      .slice(0, 120) || undefined;
  const resolvedQuestionTitle =
    String(
      questionTitle ||
        (resolvedActiveQuestion
          ? extractExamTitleFromQuestion(resolvedActiveQuestion) ||
            resolvedActiveQuestion.scenario.slice(0, 160)
          : station.detectedExamTitle || station.name)
    )
      .trim()
      .slice(0, 300) || undefined;

  const cleanNotes = String(notes || '').trim().slice(0, 5000);
  const cleanQuestionFeedback = String(questionFeedback || '').trim().slice(0, 5000);

  const record: ScoreRecord = {
    id: compositeId,
    prodiId,
    studentId,
    stationId,
    groupId,
    examinerId: effectiveExaminerId,
    examinerName: effectiveExaminerName,
    aspectScores: cleanAspectScores,
    totalPoints: calc.totalPoints,
    divisor: effectiveDivisor,
    finalScore: calc.finalScore,
    passedStation: calc.passedStation,
    globalRating: resolvedGlobalRating,
    globalScore: resolvedGlobalScore,
    quickTags: Array.isArray(quickTags) ? quickTags.map(String).slice(0, 12) : [],
    notes: cleanNotes,
    questionFeedback: cleanQuestionFeedback,
    questionId: resolvedQuestionId,
    questionVariant: resolvedQuestionVariant,
    questionTitle: resolvedQuestionTitle,
    validated: isValidated,
    validatedAt: isValidated ? now : null,
    updatedAt: now,
    examDate: resolvedExamDate || undefined,
    sessionNumber: resolvedSessionNumber,
    stationOrder: station.order,
    studentNim: student.nim,
    pbDocId: deterministicDocId,
  };

  const existingIdx = store.scores.findIndex((s) => s.id === compositeId);
  if (existingIdx >= 0) {
    store.scores[existingIdx] = record;
  } else {
    store.scores.push(record);
  }

  // Mirror examiner qualitative question feedback into store.questionEvaluations
  if (!Array.isArray(store.questionEvaluations)) {
    store.questionEvaluations = [];
  }
  const mirroredEvalId = `score::${deterministicDocId}`;
  const evalIdx = store.questionEvaluations.findIndex(
    (qe) => qe.id === mirroredEvalId || qe.scoreId === compositeId
  );
  if (cleanQuestionFeedback) {
    const mirroredEval: QuestionEvaluationNote = {
      id: mirroredEvalId,
      pbDocId: mirroredEvalId,
      scoreId: compositeId,
      prodiId,
      prodiName: config.name,
      stationId: station.id,
      stationOrder: station.order,
      stationName: station.name,
      questionId: resolvedQuestionId,
      questionCode: resolvedQuestionVariant,
      questionVariant: resolvedQuestionVariant,
      questionTitle: resolvedQuestionTitle,
      examDate: resolvedExamDate,
      sessionNumber: resolvedSessionNumber,
      groupId,
      examinerId: effectiveExaminerId,
      examinerName: effectiveExaminerName,
      studentId: student.id,
      studentNim: student.nim,
      studentName: student.name,
      feedback: cleanQuestionFeedback,
      notes: cleanNotes || undefined,
      updatedAt: now,
    };
    if (evalIdx >= 0) {
      store.questionEvaluations[evalIdx] = mirroredEval;
    } else {
      store.questionEvaluations.unshift(mirroredEval);
    }
  } else if (evalIdx >= 0) {
    store.questionEvaluations.splice(evalIdx, 1);
  }

  let createdNotification: ParticipantNotification | null = null;
  if (isValidated) {
    const group = store.groups.find((g) => g.id === groupId);
    const recap = evaluateStudentGraduation(student, group?.name || '-', config, store.scores);

    const statusText = record.passedStation ? 'LULUS STASE' : 'BELUM LULUS STASE';
    const overallText =
      recap.status === 'PROSES' || recap.status === 'TIDAK HADIR'
        ? `Progres: ${recap.validatedCount}/${recap.totalActiveStations} stase tervalidasi.`
        : `Hasil Akhir OSCE: ${recap.status} (Rata-rata ${recap.averageScore}, Lulus ${recap.passedStationsCount}/${recap.totalActiveStations} stase).`;

    createdNotification = {
      id: `notif-${crypto.randomUUID().slice(0, 10)}`,
      prodiId,
      studentId: student.id,
      nim: student.nim,
      studentName: student.name,
      stationId: station.id,
      stationName: `Stase ${station.order}: ${station.name}`,
      examinerName: effectiveExaminerName,
      finalScore: record.finalScore,
      passedStation: record.passedStation,
      globalRating: record.globalRating,
      globalScore: record.globalScore,
      overallStatus: recap.status === 'TIDAK HADIR' ? 'PROSES' : recap.status,
      overallAverage: recap.averageScore,
      passedStationsCount: recap.passedStationsCount,
      totalActiveStations: recap.totalActiveStations,
      message: `Nilai ${station.name} divalidasi oleh ${effectiveExaminerName}: Skor ${record.finalScore} (${statusText}) · Global Rating: ${resolvedGlobalRating} (${resolvedGlobalScore}). ${overallText}`,
      createdAt: now,
      readByStudent: false,
    };

    store.notifications.unshift(createdNotification);
    if (store.notifications.length > 500) {
      store.notifications = store.notifications.slice(0, 500);
    }
  }

  saveStore();
  broadcastStateToAuthed();
  if (createdNotification) {
    broadcastNotification(createdNotification);
  }

  res.json({ record, notification: createdNotification });
});

// ========================
// QUESTION EVALUATION NOTES (STANDALONE EXAMINER FEEDBACK)
// ========================
app.post('/api/question-evaluations', requireAuth, (req: AuthedRequest, res) => {
  const user = req.user!;
  if (user.role === 'it') {
    res.status(403).json({ error: 'Akses ditolak. Akun Tim IT hanya untuk Timer & Monitoring.' });
    return;
  }
  const body = req.body as {
    evaluationId?: string;
    prodiId?: ProdiId;
    stationId?: string;
    questionId?: string;
    questionCode?: string;
    questionVariant?: string;
    questionTitle?: string;
    examDate?: string;
    sessionNumber?: number;
    groupId?: string;
    studentId?: string;
    studentNim?: string;
    studentName?: string;
    examinerName?: string;
    feedback?: string;
    notes?: string;
  };

  const prodiId = body.prodiId;
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Program Studi tidak valid.' });
    return;
  }
  const stationId = String(body.stationId || '').trim();
  const feedback = String(body.feedback || '').trim().slice(0, 5000);
  if (!stationId || !feedback) {
    res.status(400).json({ error: 'Stase dan isi catatan evaluasi soal wajib diisi.' });
    return;
  }

  const config = store.prodiConfigs[prodiId];
  const station = config.stations.find((s) => s.id === stationId);
  if (!station) {
    res.status(404).json({ error: 'Stase tidak ditemukan.' });
    return;
  }

  if (user.role === 'examiner' && normalizeProdiId(user.prodiId) !== prodiId) {
    res.status(403).json({ error: 'Prodi tidak sesuai dengan sesi Anda.' });
    return;
  }

  const resolvedQuestion =
    (body.questionId ? store.questionBank.find((q) => q.id === body.questionId) : undefined) ||
    resolveActiveQuestionForStation({
      prodiId,
      station,
      questionBank: store.questionBank,
      activeQuestionIds: store.activeQuestionIds[prodiId] || {},
      activePackage: config.activeQuestionPackage,
    });

  const resolvedExamDate =
    (isValidIsoDate(body.examDate) ? String(body.examDate).trim() : '') ||
    (isValidIsoDate(config.activeExamDate) ? String(config.activeExamDate).trim() : '') ||
    (isValidIsoDate(config.examDate) ? String(config.examDate).trim() : '') ||
    getTodayIsoDate();

  const resolvedSession = normalizeSessionNumber(
    body.sessionNumber ?? config.activeSession ?? 1,
    1
  );
  const now = new Date().toISOString();
  const customId = String(body.evaluationId || '')
    .trim()
    .replace(/[^a-zA-Z0-9_:-]/g, '')
    .slice(0, 120);
  const id = customId || `qeval-${crypto.randomUUID().slice(0, 12)}`;
  const effectiveExaminerName =
    String(body.examinerName || station.liveExaminerName || user.name || 'Dosen Penguji')
      .trim()
      .slice(0, 180);

  const note: QuestionEvaluationNote = {
    id,
    pbDocId: id,
    prodiId,
    prodiName: config.name,
    stationId: station.id,
    stationOrder: station.order,
    stationName: station.name,
    questionId: String(body.questionId || resolvedQuestion?.id || '').trim() || undefined,
    questionCode:
      String(
        body.questionCode ||
          body.questionVariant ||
          resolvedQuestion?.variantLabel ||
          station.syncedQuestionLabel ||
          ''
      ).trim() || undefined,
    questionVariant:
      String(
        body.questionVariant ||
          resolvedQuestion?.variantLabel ||
          station.syncedQuestionLabel ||
          ''
      ).trim() || undefined,
    questionTitle:
      String(
        body.questionTitle ||
          (resolvedQuestion
            ? extractExamTitleFromQuestion(resolvedQuestion) ||
              resolvedQuestion.scenario.slice(0, 160)
            : station.detectedExamTitle || station.name)
      )
        .trim()
        .slice(0, 300) || undefined,
    examDate: resolvedExamDate,
    sessionNumber: resolvedSession,
    groupId: body.groupId ? String(body.groupId).trim() : undefined,
    examinerId: user.id,
    examinerName: effectiveExaminerName,
    studentId: body.studentId ? String(body.studentId).trim() : undefined,
    studentNim: body.studentNim ? String(body.studentNim).trim().slice(0, 80) : undefined,
    studentName: body.studentName ? String(body.studentName).trim().slice(0, 180) : undefined,
    feedback,
    notes: body.notes ? String(body.notes).trim().slice(0, 5000) : undefined,
    updatedAt: now,
  };

  if (!Array.isArray(store.questionEvaluations)) {
    store.questionEvaluations = [];
  }
  const existingEvalIdx = store.questionEvaluations.findIndex((item) => item.id === id);
  if (existingEvalIdx >= 0) {
    store.questionEvaluations[existingEvalIdx] = note;
  } else {
    store.questionEvaluations.unshift(note);
  }
  saveStore();
  broadcastStateToAuthed();
  res.json({ evaluation: note });
});

app.delete('/api/admin/question-evaluations/:id', requireAuth, requireAdmin, (req, res) => {
  const id = req.params.id;
  const before = (store.questionEvaluations || []).length;
  store.questionEvaluations = (store.questionEvaluations || []).filter(
    (qe) => qe.id !== id && qe.pbDocId !== id
  );
  if (store.questionEvaluations.length !== before) {
    saveStore();
    broadcastStateToAuthed();
  }
  res.json({ ok: true });
});

// ========================
// ADMIN: RESET DATA (CLEAN STATE)
// ========================
app.post('/api/admin/reset-data', requireAuth, requireAdmin, (req, res) => {
  const { scope } = req.body as { scope?: 'all' | 'scores' };
  if (scope === 'scores') {
    store.scores = [];
    store.questionEvaluations = [];
    store.notifications = [];
  } else {
    store.students = [];
    store.groups = [];
    store.examiners = [];
    store.plotting = [];
    store.scores = [];
    store.questionEvaluations = [];
    store.notifications = [];
    store.pauseLogs = [];
    store.questionBank = [];
    store.activeQuestionIds = { radiologi: {}, trp: {} };
    store.activeGroupIds = { radiologi: null, trp: null };
    store.prodiConfigs.radiologi.stations = createDefaultStations('radiologi', 6);
    store.prodiConfigs.trp.stations = createDefaultStations('trp', 7);
  }
  saveStore();
  cloudSyncMeta.hydratedFromCloud = true;
  cloudSyncMeta.lastCloudSyncAt = new Date().toISOString();
  broadcastStateToAuthed();
  res.json({ ok: true });
});

app.get('/api/admin/cloud-sync-meta', requireAuth, requireAdmin, (_req, res) => {
  res.json(cloudSyncMeta);
});

app.post('/api/admin/mark-cloud-synced', requireAuth, requireAdmin, (_req, res) => {
  cloudSyncMeta.hydratedFromCloud = true;
  cloudSyncMeta.lastCloudSyncAt = new Date().toISOString();
  res.json(cloudSyncMeta);
});

// ========================
// ADMIN: RESTORE STATE FROM POCKETBASE LOKAL
// ========================
app.post('/api/admin/cloud-restore', requireAuth, requireAdmin, (req, res) => {
  const body = req.body as Partial<AppStatePayload>;

  const sanitizeProdi = (prodiId: ProdiId): ProdiConfig => {
    const fallback = store.prodiConfigs[prodiId];
    const incomingCfg = body.prodiConfigs?.[prodiId];
    if (!incomingCfg || !Array.isArray(incomingCfg.stations) || incomingCfg.stations.length === 0) {
      return fallback;
    }
    const stations: StationConfig[] = incomingCfg.stations
      .slice(0, 15)
      .map((st, idx) => ({
        id: String(st.id || `${prodiId}-stase-${idx + 1}`),
        order: Number(st.order) || idx + 1,
        name: String(st.name || `Stase ${idx + 1}`).trim().slice(0, 160) || `Stase ${idx + 1}`,
        activeAspects: normalizeActiveAspects(st.activeAspects),
        syncedFromQuestionId: st.syncedFromQuestionId || null,
        syncedQuestionLabel: st.syncedQuestionLabel || null,
        detectedExamTitle: st.detectedExamTitle || null,
        manuallyOverridden: Boolean(st.manuallyOverridden),
        liveExaminerId: st.liveExaminerId ? String(st.liveExaminerId).slice(0, 128) : null,
        liveExaminerName: st.liveExaminerName ? String(st.liveExaminerName).slice(0, 140) : null,
        liveExaminerReason: st.liveExaminerReason ? String(st.liveExaminerReason).slice(0, 200) : null,
        liveExaminerUpdatedAt: st.liveExaminerUpdatedAt ? String(st.liveExaminerUpdatedAt).slice(0, 40) : null,
      }))
      .sort((a, b) => a.order - b.order);

    const totalRotations = Math.max(
      stations.length + 1,
      Number(incomingCfg.totalRotations || fallback.totalRotations)
    );
    const restoredExamDate = isValidIsoDate(incomingCfg.examDate)
      ? String(incomingCfg.examDate).trim()
      : fallback.examDate || getTodayIsoDate();
    const restoredEnabledSessions = normalizeEnabledSessions(
      incomingCfg.enabledSessions ?? fallback.enabledSessions
    );
    const restoredActiveExamDate =
      incomingCfg.activeExamDate === ''
        ? ''
        : isValidIsoDate(incomingCfg.activeExamDate)
          ? String(incomingCfg.activeExamDate).trim()
          : restoredExamDate;
    const restoredActiveSession =
      typeof incomingCfg.activeSession === 'number' &&
      Number.isInteger(incomingCfg.activeSession) &&
      incomingCfg.activeSession >= 0 &&
      incomingCfg.activeSession <= 10
        ? incomingCfg.activeSession
        : restoredEnabledSessions[0] ?? 1;

    return {
      prodiId,
      name: String(incomingCfg.name || fallback.name).slice(0, 120),
      shortName: String(incomingCfg.shortName || fallback.shortName).slice(0, 40),
      totalRotations,
      restStationPosition: Math.min(
        Math.max(1, Number(incomingCfg.restStationPosition || fallback.restStationPosition)),
        totalRotations
      ),
      defaultCapacity: Math.min(
        50,
        Math.max(1, Number(incomingCfg.defaultCapacity || fallback.defaultCapacity))
      ),
      divisor: incomingCfg.divisor === 14 ? 14 : 12,
      passingGrade: Math.min(100, Math.max(1, Number(incomingCfg.passingGrade || 75))),
      minPassStations: Math.min(
        stations.length,
        Math.max(1, Number(incomingCfg.minPassStations || fallback.minPassStations))
      ),
      examDate: restoredExamDate,
      enabledSessions: restoredEnabledSessions,
      activeExamDate: restoredActiveExamDate,
      activeSession: restoredActiveSession,
      stations,
    };
  };

  store.prodiConfigs = {
    radiologi: sanitizeProdi('radiologi'),
    trp: sanitizeProdi('trp'),
  };

  if (Array.isArray(body.groups)) {
    store.groups = body.groups
      .filter((g) => g && (g.prodiId === 'radiologi' || g.prodiId === 'trp'))
      .map((g) => {
        const cfgDate = store.prodiConfigs[g.prodiId].examDate || getTodayIsoDate();
        const examDateVal = getItemExamDate(g, cfgDate);
        const sessionVal = getItemSessionNumber(g, 1);
        return {
          id: String(g.id),
          name: String(g.name || 'Kelompok').slice(0, 100),
          prodiId: g.prodiId,
          daySession: String(g.daySession || formatExamScheduleLabel(examDateVal, sessionVal)).slice(0, 120),
          examDate: examDateVal,
          sessionNumber: sessionVal,
          capacity: Math.min(50, Math.max(1, Number(g.capacity || 7))),
          createdAt: String(g.createdAt || new Date().toISOString()),
        };
      });
  }

  if (Array.isArray(body.students)) {
    store.students = body.students
      .filter((s) => s && (s.prodiId === 'radiologi' || s.prodiId === 'trp'))
      .map((s) => {
        const cfgDate = store.prodiConfigs[s.prodiId].examDate || getTodayIsoDate();
        const examDateVal = getItemExamDate(s, cfgDate);
        const sessionVal = getItemSessionNumber(s, 1);
        const attendanceRaw = String(s.attendanceStatus || '').trim();
        const attendanceStatus: AttendanceStatus = ATTENDANCE_STATUS_OPTIONS.includes(
          attendanceRaw as AttendanceStatus
        )
          ? (attendanceRaw as AttendanceStatus)
          : 'Hadir';
        return {
          id: String(s.id),
          nim: String(s.nim || '').slice(0, 40),
          name: String(s.name || '').slice(0, 140),
          kelas: String(s.kelas || '').slice(0, 60),
          prodiId: s.prodiId,
          daySession: String(s.daySession || formatExamScheduleLabel(examDateVal, sessionVal)).slice(0, 120),
          examDate: examDateVal,
          sessionNumber: sessionVal,
          groupId: String(s.groupId || ''),
          orderInGroup: Math.min(50, Math.max(1, Number(s.orderInGroup || 1))),
          attendanceStatus,
          attendanceNote: s.attendanceNote ? String(s.attendanceNote).slice(0, 240) : undefined,
          replacedFromNim: s.replacedFromNim ? String(s.replacedFromNim).slice(0, 40) : undefined,
          replacedFromName: s.replacedFromName ? String(s.replacedFromName).slice(0, 140) : undefined,
          replacementReason: s.replacementReason ? String(s.replacementReason).slice(0, 240) : undefined,
          createdAt: String(s.createdAt || new Date().toISOString()),
        };
      });
  }

  let defaultPinAssignedCount = 0;
  if (Array.isArray(body.examiners)) {
    const prevById = new Map(store.examiners.map((e) => [e.id, e]));
    store.examiners = body.examiners
      .filter((ex) => ex && ex.id && ex.username)
      .map((ex) => {
        const prev = prevById.get(String(ex.id));
        if (prev) {
          return {
            ...prev,
            name: String(ex.name || prev.name).slice(0, 140),
            username: String(ex.username || prev.username).slice(0, 64),
          };
        }
        defaultPinAssignedCount++;
        const { hash, salt } = hashPin('1234');
        return {
          id: String(ex.id),
          name: String(ex.name || ex.username).slice(0, 140),
          username: String(ex.username).slice(0, 64),
          pinHash: hash,
          pinSalt: salt,
          createdAt: String(ex.createdAt || new Date().toISOString()),
        };
      });
  }

  if (Array.isArray(body.questionBank)) {
    store.questionBank = body.questionBank
      .filter((q) => q && (q.prodiId === 'radiologi' || q.prodiId === 'trp'))
      .map((q) => ({
        id: String(q.id),
        prodiId: q.prodiId,
        stationId: String(q.stationId || ''),
        stationOrder: Math.max(1, Number(q.stationOrder || 1)),
        variantLabel: String(q.variantLabel || 'Paket A').slice(0, 100),
        scenario: String(q.scenario || '').slice(0, 8000),
        tasks: Array.isArray(q.tasks) ? q.tasks.map(String).slice(0, 30) : [],
        activeAspects: normalizeActiveAspects(q.activeAspects),
        updatedAt: String(q.updatedAt || new Date().toISOString()),
      }));
  }

  if (Array.isArray(body.plotting)) {
    store.plotting = body.plotting
      .filter((p) => p && (p.prodiId === 'radiologi' || p.prodiId === 'trp'))
      .map((p) => ({
        id: String(p.id),
        prodiId: p.prodiId,
        groupId: String(p.groupId),
        stationId: String(p.stationId),
        examinerId: String(p.examinerId),
      }));
  }

  if (Array.isArray(body.examinerSchedules)) {
    store.examinerSchedules = body.examinerSchedules
      .filter((s) => s && (s.prodiId === 'radiologi' || s.prodiId === 'trp') && s.examinerId && s.stationId)
      .map((s) => ({
        id: String(s.id || `${s.prodiId}__${s.examinerId}`),
        prodiId: s.prodiId,
        examinerId: String(s.examinerId),
        examinerName: String(s.examinerName || 'Dosen Penguji').slice(0, 140),
        stationId: String(s.stationId),
        stationOrder: Math.max(1, Number(s.stationOrder || 1)),
        stationName: String(s.stationName || 'Stase').slice(0, 160),
        scheduleKeys: Array.isArray(s.scheduleKeys)
          ? s.scheduleKeys.map(String).slice(0, 100)
          : [],
        updatedAt: String(s.updatedAt || new Date().toISOString()),
      }));
  }

  if (Array.isArray(body.scores)) {
    store.scores = body.scores
      .filter((sc) => sc && (sc.prodiId === 'radiologi' || sc.prodiId === 'trp'))
      .map((sc) => ({
        id: `${sc.prodiId}::${sc.studentId}::${sc.stationId}`,
        prodiId: sc.prodiId,
        studentId: String(sc.studentId),
        stationId: String(sc.stationId),
        groupId: String(sc.groupId),
        examinerId: String(sc.examinerId),
        examinerName: String(sc.examinerName || '').slice(0, 140),
        aspectScores: sc.aspectScores || {},
        totalPoints: Number(sc.totalPoints || 0),
        divisor: Number(sc.divisor || 12),
        finalScore: Number(sc.finalScore || 0),
        passedStation: Boolean(sc.passedStation),
        globalRating: sc.globalRating ?? null,
        globalScore: sc.globalScore ?? null,
        quickTags: Array.isArray(sc.quickTags) ? sc.quickTags.map(String).slice(0, 12) : [],
        notes: String(sc.notes || '').slice(0, 5000),
        questionFeedback: String(sc.questionFeedback || '').slice(0, 5000),
        questionId: sc.questionId ? String(sc.questionId).slice(0, 160) : undefined,
        questionVariant: sc.questionVariant ? String(sc.questionVariant).slice(0, 120) : undefined,
        questionTitle: sc.questionTitle ? String(sc.questionTitle).slice(0, 300) : undefined,
        validated: Boolean(sc.validated),
        validatedAt: sc.validatedAt || null,
        updatedAt: String(sc.updatedAt || new Date().toISOString()),
        examDate: isValidIsoDate(sc.examDate) ? String(sc.examDate).trim() : undefined,
        sessionNumber:
          typeof sc.sessionNumber === 'number' && sc.sessionNumber >= 1
            ? sc.sessionNumber
            : undefined,
        stationOrder:
          typeof sc.stationOrder === 'number' && sc.stationOrder >= 1
            ? sc.stationOrder
            : undefined,
        studentNim: sc.studentNim ? String(sc.studentNim).slice(0, 80) : undefined,
        pbDocId: sc.pbDocId ? String(sc.pbDocId).slice(0, 200) : undefined,
      }));
  }

  if (Array.isArray(body.questionEvaluations)) {
    store.questionEvaluations = body.questionEvaluations
      .filter((qe) => qe && (qe.prodiId === 'radiologi' || qe.prodiId === 'trp') && qe.feedback)
      .map((qe) => ({
        id: String(qe.id || `qeval-${crypto.randomUUID().slice(0, 10)}`),
        pbDocId: qe.pbDocId ? String(qe.pbDocId) : undefined,
        scoreId: qe.scoreId ? String(qe.scoreId) : undefined,
        prodiId: qe.prodiId,
        prodiName: qe.prodiName ? String(qe.prodiName).slice(0, 160) : undefined,
        stationId: String(qe.stationId || ''),
        stationOrder: Math.max(1, Number(qe.stationOrder || 1)),
        stationName: String(qe.stationName || '').slice(0, 180),
        questionId: qe.questionId ? String(qe.questionId).slice(0, 160) : undefined,
        questionCode: qe.questionCode ? String(qe.questionCode).slice(0, 120) : undefined,
        questionVariant: qe.questionVariant ? String(qe.questionVariant).slice(0, 120) : undefined,
        questionTitle: qe.questionTitle ? String(qe.questionTitle).slice(0, 300) : undefined,
        examDate: isValidIsoDate(qe.examDate) ? String(qe.examDate).trim() : '',
        sessionNumber:
          typeof qe.sessionNumber === 'number' && qe.sessionNumber >= 1
            ? qe.sessionNumber
            : undefined,
        groupId: qe.groupId ? String(qe.groupId) : undefined,
        examinerId: qe.examinerId ? String(qe.examinerId) : undefined,
        examinerName: String(qe.examinerName || '').slice(0, 180),
        studentId: qe.studentId ? String(qe.studentId) : undefined,
        studentNim: qe.studentNim ? String(qe.studentNim).slice(0, 80) : undefined,
        studentName: qe.studentName ? String(qe.studentName).slice(0, 180) : undefined,
        feedback: String(qe.feedback || '').slice(0, 5000),
        notes: qe.notes ? String(qe.notes).slice(0, 5000) : undefined,
        updatedAt: String(qe.updatedAt || new Date().toISOString()),
      }));
  }

  if (Array.isArray(body.notifications)) {
    store.notifications = body.notifications
      .filter((n) => n && (n.prodiId === 'radiologi' || n.prodiId === 'trp'))
      .slice(0, 500);
  }

  if (body.activeQuestionIds) {
    store.activeQuestionIds = {
      radiologi: { ...(body.activeQuestionIds.radiologi || {}) },
      trp: { ...(body.activeQuestionIds.trp || {}) },
    };
  }

  if (body.activeGroupIds) {
    store.activeGroupIds = {
      radiologi: body.activeGroupIds.radiologi ?? null,
      trp: body.activeGroupIds.trp ?? null,
    };
  }

  saveStore();
  cloudSyncMeta.hydratedFromCloud = true;
  cloudSyncMeta.lastCloudSyncAt = new Date().toISOString();
  broadcastStateToAuthed();
  broadcastTimer('radiologi');
  broadcastTimer('trp');
  res.json({ ok: true, defaultPinAssignedCount });
});

// ========================
// EXCEL EXPORTS (.xlsx)
// ========================
app.get('/api/admin/export/announcement/:prodiId', requireAuth, requireAdmin, async (req, res) => {
  const prodiId = req.params.prodiId as ProdiId;
  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Prodi tidak valid.' });
    return;
  }

  const config = store.prodiConfigs[prodiId];
  const fallbackDate = isValidIsoDate(config.examDate) ? config.examDate! : '';
  const groups = sortGroupsChronologically(
    store.groups.filter((g) => g.prodiId === prodiId),
    fallbackDate
  );
  const students = store.students.filter((s) => s.prodiId === prodiId);
  const plotting = store.plotting.filter((p) => p.prodiId === prodiId);
  const examinerMap = new Map(store.examiners.map((e) => [e.id, e.name]));
  examinerMap.set('exm-shared-dosen', store.sharedExaminerCredential.name);

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'ROAD — Radiology OSCE Assessment Dashboard';
  workbook.created = new Date();

  // Sheet 1: Pembagian Kelompok Peserta
  const sheet1 = workbook.addWorksheet('Pembagian Kelompok');
  sheet1.mergeCells('A1:G1');
  sheet1.getCell('A1').value = `PENGUMUMAN PEMBAGIAN KELOMPOK OSCE — ${config.name.toUpperCase()}`;
  sheet1.getCell('A1').font = { name: 'Calibri', size: 13, bold: true, color: { argb: 'FF0F172A' } };
  sheet1.getCell('A2').value = `Dicetak: ${new Date().toLocaleString('id-ID')}`;
  sheet1.getCell('A2').font = { size: 10, italic: true, color: { argb: 'FF475569' } };

  sheet1.getRow(4).values = [
    'No',
    'Hari / Sesi',
    'Kelompok',
    'No. Urut',
    'NIM',
    'Nama Mahasiswa',
    'Kelas',
  ];
  sheet1.getRow(4).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center' };
    cell.border = {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    };
  });

  let rowIdx = 5;
  let globalNo = 1;
  for (const grp of groups) {
    const grpStudents = students
      .filter((s) => s.groupId === grp.id)
      .sort((a, b) => a.orderInGroup - b.orderInGroup);

    for (const st of grpStudents) {
      const row = sheet1.getRow(rowIdx++);
      row.values = [
        globalNo++,
        grp.daySession,
        grp.name,
        st.orderInGroup,
        st.nim,
        st.name,
        st.kelas || '-',
      ];
      row.eachCell((cell, col) => {
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
          right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        };
        if (col === 1 || col === 4 || col === 5 || col === 7) {
          cell.alignment = { horizontal: 'center' };
        }
      });
    }
  }

  sheet1.columns = [
    { width: 6 },
    { width: 22 },
    { width: 18 },
    { width: 10 },
    { width: 18 },
    { width: 34 },
    { width: 16 },
  ];

  // Sheet 2: Plotting Penguji per Kelompok & Stase
  const sheet2 = workbook.addWorksheet('Plotting Penguji');
  const rotationSlots = buildRotationSequence(config);
  const totalCols = 3 + rotationSlots.length;
  sheet2.mergeCells(1, 1, 1, totalCols);
  sheet2.getCell('A1').value = `JADWAL & PLOTTING PENGUJI STASE — ${config.name.toUpperCase()}`;
  sheet2.getCell('A1').font = { name: 'Calibri', size: 13, bold: true, color: { argb: 'FF0F172A' } };

  const headers = [
    'No',
    'Hari / Sesi',
    'Kelompok',
    ...rotationSlots.map((slot) =>
      slot.type === 'REST'
        ? `Rotasi ${slot.rotationNumber}: ISTIRAHAT`
        : `Rotasi ${slot.rotationNumber}: ${slot.station?.name}`
    ),
  ];
  sheet2.getRow(3).values = headers;
  sheet2.getRow(3).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    };
  });

  groups.forEach((grp, idx) => {
    const row = sheet2.getRow(4 + idx);
    const vals: (string | number)[] = [idx + 1, grp.daySession, grp.name];
    for (const slot of rotationSlots) {
      if (slot.type === 'REST') {
        vals.push('STASE ISTIRAHAT');
      } else if (slot.station) {
        const assign = plotting.find(
          (p) => p.groupId === grp.id && p.stationId === slot.station!.id
        );
        vals.push(assign ? examinerMap.get(assign.examinerId) || '-' : '(Belum Di-plot)');
      }
    }
    row.values = vals;
    row.eachCell((cell, col) => {
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
      if (col === 1) cell.alignment = { horizontal: 'center' };
      else cell.alignment = { horizontal: 'left', wrapText: true };
    });
  });

  sheet2.columns = [
    { width: 6 },
    { width: 20 },
    { width: 16 },
    ...rotationSlots.map(() => ({ width: 26 })),
  ];

  const buffer = await workbook.xlsx.writeBuffer();
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader(
    'Content-Disposition',
    `attachment; filename="Pengumuman_Kelompok_Plotting_${prodiId}.xlsx"`
  );
  res.send(Buffer.from(buffer));
});

app.get('/api/admin/export/recap', requireAuth, requireAdmin, async (req, res) => {
  const prodiId = (req.query.prodiId as ProdiId) || 'radiologi';
  const daySession = String(req.query.daySession || 'ALL');
  const groupId = String(req.query.groupId || 'ALL');
  const rawExamDates = String(req.query.examDates || req.query.examDate || '').trim();
  const selectedDates = normalizeExamDatesList(rawExamDates);
  const rawSessions = String(req.query.sessions || req.query.session || '').trim();
  const selectedSessions = normalizeSessionsList(rawSessions);
  const format = String(req.query.format || 'xlsx').toLowerCase() === 'csv' ? 'csv' : 'xlsx';

  if (prodiId !== 'radiologi' && prodiId !== 'trp') {
    res.status(400).json({ error: 'Prodi tidak valid.' });
    return;
  }

  const config = store.prodiConfigs[prodiId];
  const fallbackDate = isValidIsoDate(config.examDate) ? config.examDate! : '';
  const groupMap = new Map(store.groups.map((g) => [g.id, g]));

  const filteredStudents = store.students
    .filter((s) => s.prodiId === prodiId)
    .filter((s) => (daySession === 'ALL' ? true : s.daySession === daySession))
    .filter((s) => (groupId === 'ALL' ? true : s.groupId === groupId))
    .filter((s) => {
      if (selectedDates.length === 0 && selectedSessions.length === 0) return true;
      const grp = groupMap.get(s.groupId);
      const itemDate =
        getItemExamDate(s, '') || (grp ? getItemExamDate(grp, '') : '') || fallbackDate;
      const itemSession = getItemSessionNumber(s, grp ? getItemSessionNumber(grp, 1) : 1);
      if (selectedDates.length > 0 && !selectedDates.includes(itemDate)) return false;
      if (selectedSessions.length > 0 && !selectedSessions.includes(itemSession)) return false;
      return true;
    })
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
      return a.orderInGroup - b.orderInGroup || a.nim.localeCompare(b.nim, 'id', { numeric: true });
    });

  const filteredStudentIdSet = new Set(filteredStudents.map((s) => s.id));

  // Restrict scores strictly to the selected dates & sessions (automatically covering ALL active stations)
  const relevantScores = store.scores.filter((sc) => {
    if (sc.prodiId !== prodiId) return false;
    const scDate = sc.examDate && isValidIsoDate(sc.examDate) ? sc.examDate : '';
    if (selectedDates.length > 0) {
      if (scDate && !selectedDates.includes(scDate)) return false;
      if (!scDate && !filteredStudentIdSet.has(sc.studentId)) return false;
    }
    if (selectedSessions.length > 0) {
      if (typeof sc.sessionNumber === 'number' && sc.sessionNumber >= 1) {
        if (!selectedSessions.includes(sc.sessionNumber)) return false;
      } else if (!filteredStudentIdSet.has(sc.studentId)) {
        return false;
      }
    }
    return true;
  });

  const effectiveNblMethod = normalizeNblMethod(req.query.nblMethod ?? config.nblMethod);
  const stationNblMap = computeAllStationsNbl(config, relevantScores, effectiveNblMethod);
  const totalNbl = computeTotalNbl(config, stationNblMap);

  const recaps = filteredStudents.map((st) =>
    evaluateStudentGraduation(
      st,
      groupMap.get(st.groupId)?.name || '-',
      config,
      relevantScores,
      stationNblMap
    )
  );

  const dateLabel = formatMultiExamDatesLabel(selectedDates, 10);
  const sessionLabel = formatMultiSessionsLabel(selectedSessions);
  const groupObj = groupId !== 'ALL' ? groupMap.get(groupId) : null;
  const datePart = formatMultiExamDatesFilenamePart(selectedDates);
  const prodiPart = prodiId === 'trp' ? 'TRP' : 'Radiologi';
  const sessPart = formatMultiSessionsFilenamePart(selectedSessions);
  const groupPart = groupObj ? `_${groupObj.name.replace(/[^a-zA-Z0-9_-]+/g, '_')}` : '';

  const stationHeaders = config.stations.flatMap((s) => {
    const cutoff = stationNblMap[s.id]?.cutoffScore ?? config.passingGrade;
    return [
      `Stase ${s.order}: ${s.name} (NBL: ${cutoff.toFixed(2)})`,
      `Stase ${s.order} Status & Global`,
    ];
  });

  const headers = [
    'No',
    'NIM',
    'Nama Mahasiswa',
    'Kelas',
    'Tanggal Ujian',
    'Hari / Sesi',
    'Kelompok',
    ...stationHeaders,
    `Total AM Peserta (NBL Total: ${totalNbl.toFixed(2)})`,
    'Total Stase Lulus',
    'Rata-Rata Nilai',
    'Rata-Rata Global',
    'Status Kelulusan Akhir',
  ];

  const rowsData = recaps.map((rec, idx) => {
    const grp = groupMap.get(rec.student.groupId);
    const stuDate =
      getItemExamDate(rec.student, '') ||
      (grp ? getItemExamDate(grp, '') : '') ||
      selectedDates[0] ||
      '-';
    const stationValues = config.stations.flatMap((st) => {
      const sc = rec.stationScores[st.id];
      if (!sc) return ['-', '-'];
      const scoreVal = rec.stationScoreValues?.[st.id] ?? getStandardChecklistScore(sc, st);
      const cutoff = stationNblMap[st.id]?.cutoffScore ?? config.passingGrade;
      const passedByNbl = rec.stationPassedMap?.[st.id] ?? scoreVal >= cutoff;
      const passLabel = passedByNbl ? 'Lulus' : 'Tidak Lulus';
      const grText =
        sc.globalRating && sc.globalScore
          ? `${passLabel} · ${sc.globalRating} (${sc.globalScore})`
          : passLabel;
      return [scoreVal, grText];
    });
    const statusDisplay =
      rec.status === 'TIDAK HADIR'
        ? `TIDAK HADIR (${getAttendanceShortLabel(rec.student.attendanceStatus)})`
        : rec.status;
    return [
      idx + 1,
      rec.student.nim,
      rec.student.name,
      rec.student.kelas || '-',
      stuDate,
      rec.student.daySession,
      rec.groupName,
      ...stationValues,
      rec.validatedCount > 0 ? rec.totalActualMark : '-',
      `${rec.passedStationsCount} / ${rec.totalActiveStations} Stase`,
      rec.validatedCount > 0 ? rec.averageScore : '-',
      rec.averageGlobalScore !== null ? rec.averageGlobalScore : '-',
      statusDisplay,
    ];
  });

  const nblSummaryRow: Array<string | number> = [
    '',
    '',
    'RINGKASAN NBL PER STASE & NBL TOTAL',
    '',
    '',
    '',
    '',
    ...config.stations.flatMap((st) => {
      const cutoff = stationNblMap[st.id]?.cutoffScore ?? config.passingGrade;
      return [Number(cutoff.toFixed(2)), 'NBL Stase'];
    }),
    Number(totalNbl.toFixed(2)),
    `${config.stations.length} Stase Aktif`,
    '',
    '',
    `LULUS jika Total AM >= ${totalNbl.toFixed(2)}`,
  ];

  if (format === 'csv') {
    const escapeCsv = (val: string | number): string => {
      const s = String(val ?? '');
      if (/[",\r\n;]/.test(s)) {
        return `"${s.replace(/"/g, '""')}"`;
      }
      return s;
    };
    const csvLines: string[] = [
      escapeCsv(
        `LAPORAN NILAI MAHASISWA OSCE — ${config.name.toUpperCase()} — TANGGAL ${dateLabel.toUpperCase()} — ${sessionLabel.toUpperCase()}`
      ),
      escapeCsv(
        `Tanggal Ujian Terpilih: ${dateLabel} | Sesi Terpilih: ${sessionLabel} | Metode NBL: ${getNblMethodLabel(effectiveNblMethod)} | NBL Total (${config.stations.length} Stase): ${totalNbl.toFixed(2)} | Syarat LULUS: Total AM Peserta >= NBL Total${groupObj ? ` | Kelompok: ${groupObj.name}` : ''}`
      ),
      '',
      headers.map(escapeCsv).join(','),
      nblSummaryRow.map(escapeCsv).join(','),
      ...rowsData.map((r) => r.map(escapeCsv).join(',')),
    ];
    const csvContent = '\uFEFF' + csvLines.join('\r\n');
    const csvFilename = `Laporan_Nilai_OSCE_${datePart}_${prodiPart}${sessPart}${groupPart}.csv`;
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${csvFilename}"`);
    res.send(Buffer.from(csvContent, 'utf8'));
    return;
  }

  const workbook = new ExcelJS.Workbook();
  workbook.creator = 'ROAD — Radiology OSCE Assessment Dashboard';
  const sheet = workbook.addWorksheet('Laporan Nilai Mahasiswa');

  const totalCols = headers.length;
  sheet.mergeCells(1, 1, 1, totalCols);
  sheet.getCell('A1').value =
    `LAPORAN NILAI MAHASISWA OSCE — ${config.name.toUpperCase()} — TANGGAL ${dateLabel.toUpperCase()} (${sessionLabel.toUpperCase()})`;
  sheet.getCell('A1').font = { size: 13, bold: true, color: { argb: 'FF0F172A' } };

  sheet.mergeCells(2, 1, 2, totalCols);
  sheet.getCell('A2').value =
    `Tanggal Ujian: ${dateLabel} | Sesi: ${sessionLabel} | Metode NBL: ${getNblMethodLabel(effectiveNblMethod)} | NBL Total (${config.stations.length} Stase Aktif): ${totalNbl.toFixed(2)} | Ketentuan Kelulusan: LULUS jika Total AM Peserta ≥ NBL Total (${totalNbl.toFixed(2)})${groupObj ? ` | Kelompok: ${groupObj.name}` : ''} | Global Rating: S=4, L=3, B=2, TL=1`;
  sheet.getCell('A2').font = { size: 10, italic: true, color: { argb: 'FF475569' } };

  sheet.getRow(4).values = headers;
  sheet.getRow(4).height = 32;
  sheet.getRow(4).eachCell((cell) => {
    cell.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
    cell.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    cell.border = {
      top: { style: 'thin' },
      left: { style: 'thin' },
      bottom: { style: 'thin' },
      right: { style: 'thin' },
    };
  });

  // Row 5: Ringkasan NBL per Stase & NBL Total
  const nblRow = sheet.getRow(5);
  nblRow.values = nblSummaryRow;
  nblRow.eachCell((cell, col) => {
    cell.font = { bold: true, color: { argb: 'FF92400E' } };
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
    cell.alignment = { vertical: 'middle', horizontal: col === 3 ? 'left' : 'center' };
    cell.border = {
      top: { style: 'thin', color: { argb: 'FFF59E0B' } },
      left: { style: 'thin', color: { argb: 'FFF59E0B' } },
      bottom: { style: 'medium', color: { argb: 'FFF59E0B' } },
      right: { style: 'thin', color: { argb: 'FFF59E0B' } },
    };
  });

  const stationColStart = 8; // 1-indexed Excel col after Kelompok (col 7)
  const stationEndCol = stationColStart + config.stations.length * 2 - 1;
  const totalAmCol = stationEndCol + 1;

  recaps.forEach((rec, idx) => {
    const row = sheet.getRow(6 + idx);
    row.values = rowsData[idx];

    row.eachCell((cell, col) => {
      cell.border = {
        top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
        right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
      };
      if (col === 1 || col === 2 || col === 4 || col === 5 || col >= 8) {
        cell.alignment = { horizontal: 'center' };
      }

      // Color-code each station's score & status cells based on station NBL
      if (col >= stationColStart && col <= stationEndCol) {
        const stIdx = Math.floor((col - stationColStart) / 2);
        const st = config.stations[stIdx];
        const sc = st ? rec.stationScores[st.id] : undefined;
        if (st && sc) {
          const scoreVal = rec.stationScoreValues?.[st.id] ?? getStandardChecklistScore(sc, st);
          const cutoff = stationNblMap[st.id]?.cutoffScore ?? config.passingGrade;
          const passedByNbl = rec.stationPassedMap?.[st.id] ?? scoreVal >= cutoff;
          if (passedByNbl) {
            cell.font = { bold: (col - stationColStart) % 2 === 0, color: { argb: 'FF047857' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0FDF4' } };
          } else {
            cell.font = { bold: (col - stationColStart) % 2 === 0, color: { argb: 'FFB91C1C' } };
            cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF2F2' } };
          }
        }
      }

      if (col === totalAmCol && rec.validatedCount === rec.totalActiveStations && rec.totalActiveStations > 0) {
        const passedTotal = rec.totalActualMark >= rec.totalNbl;
        cell.font = { bold: true, color: { argb: passedTotal ? 'FF047857' : 'FFB91C1C' } };
        cell.fill = {
          type: 'pattern',
          pattern: 'solid',
          fgColor: { argb: passedTotal ? 'FFECFDF5' : 'FFFEF2F2' },
        };
      }

      if (col === totalCols) {
        if (rec.status === 'LULUS') {
          cell.font = { bold: true, color: { argb: 'FF047857' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
        } else if (rec.status === 'TIDAK LULUS') {
          cell.font = { bold: true, color: { argb: 'FFB91C1C' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEE2E2' } };
        } else if (rec.status === 'TIDAK HADIR') {
          cell.font = { bold: true, color: { argb: 'FF9F1239' } };
          cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE4E6' } };
        }
      }
    });
  });

  sheet.columns = [
    { width: 6 },
    { width: 16 },
    { width: 28 },
    { width: 14 },
    { width: 14 },
    { width: 20 },
    { width: 15 },
    ...config.stations.flatMap(() => [{ width: 22 }, { width: 20 }]),
    { width: 24 },
    { width: 18 },
    { width: 15 },
    { width: 16 },
    { width: 20 },
  ];

  const buffer = await workbook.xlsx.writeBuffer();
  const xlsxFilename = `Laporan_Nilai_OSCE_${datePart}_${prodiPart}${sessPart}${groupPart}.xlsx`;
  res.setHeader(
    'Content-Type',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
  );
  res.setHeader('Content-Disposition', `attachment; filename="${xlsxFilename}"`);
  res.send(Buffer.from(buffer));
});

// ========================
// VITE / STATIC SERVING
// ========================
async function startServer() {
  if (process.env.NODE_ENV === 'production') {
    const distPath = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distPath, 'index.html'));
    });
  } else {
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: false,
        ws: {
          server,
          path: '/__vite_ws',
        },
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  }

  server.listen(PORT, '0.0.0.0', () => {
    console.log(`ROAD (Radiology OSCE Assessment Dashboard) Server listening on http://localhost:${PORT}`);
  });
}

startServer();
