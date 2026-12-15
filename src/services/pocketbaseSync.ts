import { ClientResponseError, RecordModel, UnsubscribeFunc } from 'pocketbase';
import {
  getCurrentPbAuthUser,
  pb,
  PbAuthUser,
  toPbId,
} from '../pocketbase';
import {
  estimatePayloadBytes,
  recordDatabaseRead,
  recordDatabaseWrite,
} from './pocketbaseTelemetry';
import {
  AppStatePayload,
  ATTENDANCE_STATUS_OPTIONS,
  AttendanceStatus,
  ExaminerPlottingSchedule,
  ExaminerPublic,
  GlobalRatingCode,
  Group,
  KocAccount,
  ParticipantNotification,
  PausedByInfo,
  PauseIncidentLog,
  PauseLogReply,
  PlottingAssignment,
  ProdiConfig,
  ProdiId,
  QuestionEvaluationNote,
  QuestionItem,
  ScoreRecord,
  StationConfig,
  Student,
  TimerRunStatus,
  TimerState,
} from '../types/osce';
import {
  buildDeterministicScoreDocId,
  computeLocalRemainingSeconds,
  derivePhaseDurationSeconds,
  deriveTimerStatus,
  formatExamScheduleLabel,
  getItemExamDate,
  getItemSessionNumber,
  getTodayIsoDate,
  isValidIsoDate,
  matchesExamSchedule,
  normalizeEnabledSessions,
  normalizeQuestionPackage,
} from '../utils/osceHelpers';

export interface ProdiBreakdownCounts {
  students: number;
  questions: number;
  scores: number;
}

export interface CloudCounts {
  questions: number;
  groups: number;
  students: number;
  examiners: number;
  plotting: number;
  scores: number;
  notifications: number;
  byProdi?: Record<ProdiId, ProdiBreakdownCounts>;
}

export interface CloudSyncResult {
  syncedAt: string;
  counts: CloudCounts;
  writtenCount: number;
  deletedCount: number;
}

export interface CloudClearResult {
  clearedAt: string;
  deletedCount: number;
}

export interface KocAccountRecord {
  id: string;
  username: string;
  displayName: string;
  fullName?: string;
  role?: 'admin' | 'it';
  prodiScope: 'all' | 'radiologi' | 'trp';
  active: boolean;
  pinMask?: string;
  notes: string;
  createdAt?: string;
  updatedAt?: string;
}

export interface AdminProfileRecord {
  uid: string;
  email: string;
  displayName: string;
  updatedAt?: string;
}

export type AdminMonitorScoreRow = ScoreRecord & {
  pbDocId: string;
  pbRecordId?: string;
};

export interface AdminMonitorSnapshot {
  admins: AdminProfileRecord[];
  kocAccounts: KocAccountRecord[];
  questions: QuestionItem[];
  groups: Group[];
  students: Student[];
  examiners: ExaminerPublic[];
  scores: AdminMonitorScoreRow[];
  notifications: ParticipantNotification[];
  counts: CloudCounts & { kocAccounts: number };
}

export interface HardDeleteResult {
  ok: boolean;
  deletedCount: number;
  batchCount: number;
  error?: string;
}

export interface BatchSaveResult {
  written: number;
  deleted: number;
  batches: number;
  failed: number;
}

const trimStr = (val: unknown, maxLen: number, fallback = ''): string => {
  const s = String(val ?? fallback).trim();
  return s.slice(0, maxLen);
};

const nonEmptyStr = (val: unknown, maxLen: number, fallback: string): string => {
  const s = trimStr(val, maxLen, fallback);
  return s.length > 0 ? s : fallback.slice(0, maxLen);
};

const normalizeDocKey = (raw: string, fallback = 'item_1'): string => {
  const cleaned = trimStr(raw, 190);
  return cleaned || fallback;
};

const normalizeOptionalDocKey = (raw: string | null | undefined): string => {
  if (!raw) return '';
  return trimStr(raw, 190);
};

const normalizeAspects = (raw: unknown): number[] => {
  const arr = Array.isArray(raw)
    ? raw
        .map((n) => Math.trunc(Number(n)))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 6)
    : [];
  const set = new Set<number>(arr);
  set.add(6); // Aspek 6 (Sikap Profesional) wajib selalu aktif
  return Array.from(set).sort((a, b) => a - b);
};

const clampInt = (val: unknown, min: number, max: number, fallback: number): number => {
  const n = Math.trunc(Number(val));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const clampNum = (val: unknown, min: number, max: number, fallback: number): number => {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
};

const parseAttendanceStatus = (val: unknown): AttendanceStatus => {
  const s = String(val || '').trim();
  return ATTENDANCE_STATUS_OPTIONS.includes(s as AttendanceStatus)
    ? (s as AttendanceStatus)
    : 'Hadir';
};

function timestampToIso(val: unknown): string {
  if (typeof val === 'string' && val.trim()) {
    return val.trim();
  }
  return new Date().toISOString();
}

function getLogicalKey(rec: RecordModel): string {
  const docKey = typeof rec.docKey === 'string' ? rec.docKey.trim() : '';
  return docKey || rec.id;
}

function hasDataDiff(
  existingData: Record<string, unknown> | undefined,
  nextFields: Record<string, unknown>
): boolean {
  if (!existingData) return true;
  for (const [key, nextVal] of Object.entries(nextFields)) {
    const prevVal = existingData[key];
    if (Array.isArray(nextVal) || (nextVal !== null && typeof nextVal === 'object')) {
      if (JSON.stringify(prevVal ?? null) !== JSON.stringify(nextVal)) {
        return true;
      }
    } else if (prevVal !== nextVal) {
      return true;
    }
  }
  return false;
}

async function runChunked<T>(
  items: T[],
  concurrency: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  for (let i = 0; i < items.length; i += concurrency) {
    const chunk = items.slice(i, i + concurrency);
    await Promise.all(chunk.map(worker));
  }
}

async function upsertByDocKey(
  collectionName: string,
  docKey: string,
  data: Record<string, unknown>,
  existingRecord?: RecordModel
): Promise<RecordModel> {
  const safeKey = normalizeDocKey(docKey);
  const pbId = existingRecord?.id || toPbId(collectionName, safeKey);
  const payload: Record<string, unknown> = {
    ...data,
    docKey: safeKey,
  };
  const started = performance.now();

  if (existingRecord) {
    const updated = await pb
      .collection(collectionName)
      .update(existingRecord.id, payload, { requestKey: null });
    recordDatabaseWrite(1, estimatePayloadBytes(payload), performance.now() - started);
    return updated;
  }

  try {
    const updated = await pb
      .collection(collectionName)
      .update(pbId, payload, { requestKey: null });
    recordDatabaseWrite(1, estimatePayloadBytes(payload), performance.now() - started);
    return updated;
  } catch (err) {
    const status = err instanceof ClientResponseError ? err.status : 0;
    if (status === 404) {
      try {
        const created = await pb
          .collection(collectionName)
          .create({ id: pbId, ...payload }, { requestKey: null });
        recordDatabaseWrite(1, estimatePayloadBytes(payload), performance.now() - started);
        return created;
      } catch (createErr) {
        const createStatus = createErr instanceof ClientResponseError ? createErr.status : 0;
        if (createStatus === 400) {
          // Record may already exist with a custom PocketBase ID matching unique docKey index
          const found = await pb
            .collection(collectionName)
            .getFirstListItem(pb.filter('docKey = {:docKey}', { docKey: safeKey }), {
              requestKey: null,
            })
            .catch(() => null);
          if (found) {
            const updated = await pb
              .collection(collectionName)
              .update(found.id, payload, { requestKey: null });
            recordDatabaseWrite(1, estimatePayloadBytes(payload), performance.now() - started);
            return updated;
          }
        }
        throw createErr;
      }
    }
    throw err;
  }
}

async function deleteByDocKey(collectionName: string, docKey: string): Promise<boolean> {
  const safeKey = trimStr(docKey, 200);
  if (!safeKey) return false;
  const pbId = toPbId(collectionName, safeKey);

  try {
    await pb.collection(collectionName).delete(pbId, { requestKey: null });
    recordDatabaseWrite(1, 64);
    return true;
  } catch (err) {
    const status = err instanceof ClientResponseError ? err.status : 0;
    if (status === 404) {
      // Fallback: check if record exists with custom PocketBase id or docKey equals raw safeKey
      const found = await pb
        .collection(collectionName)
        .getFirstListItem(pb.filter('docKey = {:docKey}', { docKey: safeKey }), {
          requestKey: null,
        })
        .catch(() => null);
      if (found) {
        await pb.collection(collectionName).delete(found.id, { requestKey: null });
        recordDatabaseWrite(1, 64);
        return true;
      }
      if (/^[a-z0-9]{15}$/.test(safeKey) && safeKey !== pbId) {
        try {
          await pb.collection(collectionName).delete(safeKey, { requestKey: null });
          recordDatabaseWrite(1, 64);
          return true;
        } catch (directErr) {
          if (directErr instanceof ClientResponseError && directErr.status === 404) {
            return false;
          }
          throw directErr;
        }
      }
      return false;
    }
    throw err;
  }
}

async function fetchCollectionList(
  collectionName: string,
  filter?: string
): Promise<RecordModel[]> {
  const started = performance.now();
  const list = await pb.collection(collectionName).getFullList({
    ...(filter ? { filter } : {}),
    requestKey: null,
  });
  recordDatabaseRead(
    Math.max(1, list.length),
    list.length * 420 + 64,
    performance.now() - started
  );
  return list;
}

function createSafeRealtimeSub(
  collectionName: string,
  handler: (data: { action: string; record: RecordModel }) => void,
  onError?: (err: Error) => void
): () => void {
  let disposed = false;
  let unsub: UnsubscribeFunc | null = null;

  pb.collection(collectionName)
    .subscribe('*', (ev) => {
      if (disposed) return;
      recordDatabaseRead(1, 320);
      handler(ev);
    })
    .then((fn) => {
      if (disposed) {
        fn().catch(() => {});
      } else {
        unsub = fn;
      }
    })
    .catch((err) => {
      if (!disposed && onError) {
        onError(err instanceof Error ? err : new Error(String(err)));
      }
    });

  return () => {
    disposed = true;
    if (unsub) {
      unsub().catch(() => {});
      unsub = null;
    }
  };
}

export async function fetchCloudCounts(): Promise<CloudCounts> {
  const started = performance.now();
  const collectionsToCheck = [
    'questions',
    'groups',
    'students',
    'examiners',
    'plotting',
    'scores',
    'notifications',
  ] as const;

  const counts: Record<string, number> = {
    questions: 0,
    groups: 0,
    students: 0,
    examiners: 0,
    plotting: 0,
    scores: 0,
    notifications: 0,
  };

  const byProdi: Record<ProdiId, ProdiBreakdownCounts> = {
    radiologi: { students: 0, questions: 0, scores: 0 },
    trp: { students: 0, questions: 0, scores: 0 },
  };

  await Promise.all(
    collectionsToCheck.map(async (colName) => {
      const needProdi =
        colName === 'students' || colName === 'questions' || colName === 'scores';
      if (needProdi) {
        const res = await pb.collection(colName).getList(1, 500, {
          fields: 'id,prodiId',
          requestKey: null,
        });
        if (res.totalItems <= 500) {
          counts[colName] = res.totalItems;
          for (const item of res.items) {
            const pid: ProdiId = item.prodiId === 'trp' ? 'trp' : 'radiologi';
            byProdi[pid][colName] += 1;
          }
        } else {
          counts[colName] = res.totalItems;
          for (const pid of ['radiologi', 'trp'] as ProdiId[]) {
            const pRes = await pb.collection(colName).getList(1, 1, {
              filter: pb.filter('prodiId = {:pid}', { pid }),
              fields: 'id',
              requestKey: null,
            });
            byProdi[pid][colName] = pRes.totalItems;
          }
        }
      } else {
        const res = await pb.collection(colName).getList(1, 1, {
          fields: 'id',
          requestKey: null,
        });
        counts[colName] = res.totalItems;
      }
    })
  );

  recordDatabaseRead(collectionsToCheck.length, 1024, performance.now() - started);

  return {
    ...(counts as unknown as CloudCounts),
    byProdi,
  };
}

export async function syncAppStateToPocketBase(
  appState: AppStatePayload,
  pbUser?: PbAuthUser | null
): Promise<CloudSyncResult> {
  const activePbUser = pbUser ?? getCurrentPbAuthUser();
  const canDeleteProtected = Boolean(activePbUser && activePbUser.verified);
  let writtenCount = 0;
  let deletedCount = 0;
  const nowIso = new Date().toISOString();

  // Step 1: Sync ProdiConfigs (including activeQuestionIds & activeGroupId)
  const existingProdiList = await fetchCollectionList('prodiConfigs');
  const existingProdis = new Map<string, RecordModel>(
    existingProdiList.map((r) => [getLogicalKey(r), r])
  );

  const prodiIds: ProdiId[] = ['radiologi', 'trp'];
  for (const prodiId of prodiIds) {
    const cfg = appState.prodiConfigs[prodiId];
    if (!cfg) continue;

    const activeGroupId = normalizeOptionalDocKey(appState.activeGroupIds?.[prodiId]);
    const normalizedExamDate = isValidIsoDate(cfg.examDate) ? String(cfg.examDate).trim() : '';
    const normalizedActiveExamDate =
      cfg.activeExamDate === ''
        ? ''
        : isValidIsoDate(cfg.activeExamDate)
          ? String(cfg.activeExamDate).trim()
          : normalizedExamDate;
    const normalizedActiveSession =
      typeof cfg.activeSession === 'number' &&
      Number.isInteger(cfg.activeSession) &&
      cfg.activeSession >= 0 &&
      cfg.activeSession <= 10
        ? cfg.activeSession
        : 1;

    const fields: Record<string, unknown> = {
      prodiId,
      name: nonEmptyStr(cfg.name, 140, prodiId === 'radiologi' ? 'Prodi Radiologi' : 'Prodi TRP'),
      shortName: nonEmptyStr(cfg.shortName, 60, prodiId === 'radiologi' ? 'Radiologi' : 'TRP'),
      totalRotations: clampInt(cfg.totalRotations, 1, 20, prodiId === 'radiologi' ? 7 : 8),
      restStationPosition: clampInt(cfg.restStationPosition, 1, 20, 4),
      defaultCapacity: clampInt(cfg.defaultCapacity, 1, 100, prodiId === 'radiologi' ? 6 : 7),
      divisor: cfg.divisor === 14 ? 14 : 12,
      passingGrade: clampInt(cfg.passingGrade, 1, 100, 75),
      minPassStations: clampInt(cfg.minPassStations, 1, 20, 4),
      examDate: normalizedExamDate,
      enabledSessions: normalizeEnabledSessions(cfg.enabledSessions),
      activeExamDate: normalizedActiveExamDate,
      activeSession: normalizedActiveSession,
      activeQuestionPackage: normalizeQuestionPackage(cfg.activeQuestionPackage),
      activeGroupId,
      activeQuestionIds: appState.activeQuestionIds?.[prodiId] || {},
      updatedAt: nowIso,
    };

    const existing = existingProdis.get(prodiId);
    const compareFields = { ...fields };
    delete compareFields.updatedAt;
    if (!existing || hasDataDiff(existing, compareFields)) {
      await upsertByDocKey('prodiConfigs', prodiId, fields, existing);
      writtenCount++;
    }
  }

  // Step 2: Sync Stations, Groups, and permanent GroupSchedules
  const [existingStationsList, existingGroupsList, existingGroupSchedList] = await Promise.all([
    fetchCollectionList('stations'),
    fetchCollectionList('groups'),
    fetchCollectionList('groupSchedules'),
  ]);

  const existingStationsByKey = new Map<string, RecordModel>(
    existingStationsList.map((r) => [getLogicalKey(r), r])
  );
  const existingGroupsByKey = new Map<string, RecordModel>(
    existingGroupsList.map((r) => [getLogicalKey(r), r])
  );
  const existingGroupSchedByKey = new Map<string, RecordModel>(
    existingGroupSchedList.map((r) => [getLogicalKey(r), r])
  );

  const stationTasks: Array<() => Promise<void>> = [];
  const targetStationKeys = new Set<string>();

  for (const prodiId of prodiIds) {
    const cfg = appState.prodiConfigs[prodiId];
    if (!cfg) continue;

    for (let idx = 0; idx < cfg.stations.length; idx++) {
      const st = cfg.stations[idx];
      const stationKey = normalizeDocKey(st.id || `${prodiId}-stase-${idx + 1}`);
      targetStationKeys.add(stationKey);

      const fields: Record<string, unknown> = {
        prodiId,
        stationId: stationKey,
        order: clampInt(st.order, 1, 20, idx + 1),
        name: nonEmptyStr(st.name, 200, `Stase ${idx + 1}`),
        activeAspects: normalizeAspects(st.activeAspects),
        syncedFromQuestionId: normalizeOptionalDocKey(st.syncedFromQuestionId),
        syncedQuestionLabel: trimStr(st.syncedQuestionLabel, 160),
        detectedExamTitle: trimStr(st.detectedExamTitle, 200),
        manuallyOverridden: Boolean(st.manuallyOverridden),
        liveExaminerId: normalizeOptionalDocKey(st.liveExaminerId),
        liveExaminerName: trimStr(st.liveExaminerName, 160),
        liveExaminerReason: trimStr(st.liveExaminerReason, 250),
        liveExaminerUpdatedAt: trimStr(st.liveExaminerUpdatedAt, 50),
        updatedAt: nowIso,
      };

      const existing = existingStationsByKey.get(stationKey);
      const compareFields = { ...fields };
      delete compareFields.updatedAt;

      if (!existing || hasDataDiff(existing, compareFields)) {
        stationTasks.push(async () => {
          await upsertByDocKey('stations', stationKey, fields, existing);
          writtenCount++;
        });
      }
    }
  }

  if (canDeleteProtected) {
    for (const [oldKey, rec] of existingStationsByKey.entries()) {
      if (!targetStationKeys.has(oldKey)) {
        stationTasks.push(async () => {
          await pb.collection('stations').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
          deletedCount++;
        });
      }
    }
  }

  const validGroupIds = new Set<string>();
  const groupTasks: Array<() => Promise<void>> = [];

  for (const g of appState.groups) {
    const groupKey = normalizeDocKey(g.id);
    validGroupIds.add(groupKey);

    const examDate = getItemExamDate(g, '');
    const sessionNumber = getItemSessionNumber(g, 1);
    const daySession = trimStr(
      g.daySession || formatExamScheduleLabel(examDate, sessionNumber),
      160
    );
    const groupName = nonEmptyStr(g.name, 140, 'Kelompok');

    const grpFields: Record<string, unknown> = {
      prodiId: g.prodiId,
      name: groupName,
      daySession,
      examDate,
      sessionNumber,
      capacity: clampInt(g.capacity, 1, 100, 7),
      createdAt: trimStr(g.createdAt || nowIso, 50),
      updatedAt: nowIso,
    };

    const existingGrp = existingGroupsByKey.get(groupKey);
    const compareGrp = { ...grpFields };
    delete compareGrp.updatedAt;
    delete compareGrp.createdAt;
    if (!existingGrp || hasDataDiff(existingGrp, compareGrp)) {
      groupTasks.push(async () => {
        await upsertByDocKey('groups', groupKey, grpFields, existingGrp);
        writtenCount++;
      });
    }

    const schedFields: Record<string, unknown> = {
      groupId: groupKey,
      prodiId: g.prodiId,
      groupName,
      examDate,
      sessionNumber,
      daySession,
      updatedAt: nowIso,
    };

    const existingSched = existingGroupSchedByKey.get(groupKey);
    const compareSched = { ...schedFields };
    delete compareSched.updatedAt;
    if (!existingSched || hasDataDiff(existingSched, compareSched)) {
      groupTasks.push(async () => {
        await upsertByDocKey('groupSchedules', groupKey, schedFields, existingSched);
        writtenCount++;
      });
    }
  }

  if (canDeleteProtected) {
    for (const [oldKey, rec] of existingGroupsByKey.entries()) {
      if (!validGroupIds.has(oldKey)) {
        groupTasks.push(async () => {
          await pb.collection('groups').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
          deletedCount++;
        });
      }
    }
    for (const [oldKey, rec] of existingGroupSchedByKey.entries()) {
      if (!validGroupIds.has(oldKey)) {
        groupTasks.push(async () => {
          await pb.collection('groupSchedules').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
          deletedCount++;
        });
      }
    }
  }

  await runChunked([...stationTasks, ...groupTasks], 8, (fn) => fn());

  // Step 3: Questions, Examiners, Students, Plotting, ExaminerPlottingSchedules, Scores, Notifications, QuestionEvaluations
  const [
    existingQList,
    existingExList,
    existingStuList,
    existingPltList,
    existingExSchedList,
    existingScoreList,
    existingNotifList,
    existingQEvalList,
  ] = await Promise.all([
    fetchCollectionList('questions'),
    fetchCollectionList('examiners'),
    fetchCollectionList('students'),
    fetchCollectionList('plotting'),
    fetchCollectionList('examinerPlottingSchedules'),
    fetchCollectionList('scores'),
    fetchCollectionList('notifications'),
    fetchCollectionList('questionEvaluations').catch(() => []),
  ]);

  const toMap = (list: RecordModel[]) =>
    new Map<string, RecordModel>(list.map((r) => [getLogicalKey(r), r]));

  const existingQuestions = toMap(existingQList);
  const existingExaminers = toMap(existingExList);
  const existingStudents = toMap(existingStuList);
  const existingPlotting = toMap(existingPltList);
  const existingExSchedules = toMap(existingExSchedList);
  const existingScores = toMap(existingScoreList);
  const existingNotifs = toMap(existingNotifList);
  const existingQEvals = toMap(existingQEvalList);

  const step3Tasks: Array<() => Promise<void>> = [];

  // 3a. Questions
  const targetQuestionIds = new Set<string>();
  for (const q of appState.questionBank) {
    const qKey = normalizeDocKey(q.id);
    targetQuestionIds.add(qKey);
    const fields: Record<string, unknown> = {
      prodiId: q.prodiId,
      stationId: normalizeOptionalDocKey(q.stationId),
      stationOrder: clampInt(q.stationOrder, 1, 20, 1),
      variantLabel: nonEmptyStr(q.variantLabel, 120, 'Paket A'),
      scenario: trimStr(q.scenario, 16000),
      tasks: (Array.isArray(q.tasks) ? q.tasks : [])
        .map((t) => trimStr(t, 500))
        .filter(Boolean)
        .slice(0, 30),
      activeAspects: normalizeAspects(q.activeAspects),
      updatedAt: trimStr(q.updatedAt || nowIso, 50),
    };
    const existing = existingQuestions.get(qKey);
    const cmp = { ...fields };
    delete cmp.updatedAt;
    if (!existing || hasDataDiff(existing, cmp)) {
      step3Tasks.push(async () => {
        await upsertByDocKey('questions', qKey, fields, existing);
        writtenCount++;
      });
    }
  }
  if (canDeleteProtected) {
    for (const [oldKey, rec] of existingQuestions.entries()) {
      if (!targetQuestionIds.has(oldKey)) {
        step3Tasks.push(async () => {
          await pb.collection('questions').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
          deletedCount++;
        });
      }
    }
  }

  // 3b. Examiners
  const targetExaminerIds = new Set<string>();
  for (const ex of appState.examiners) {
    const exKey = normalizeDocKey(ex.id);
    targetExaminerIds.add(exKey);
    const fields: Record<string, unknown> = {
      name: nonEmptyStr(ex.name, 180, 'Dosen Penguji'),
      username: nonEmptyStr(ex.username, 120, exKey),
      createdAt: trimStr(ex.createdAt || nowIso, 50),
      updatedAt: nowIso,
    };
    const existing = existingExaminers.get(exKey);
    const cmp = { ...fields };
    delete cmp.updatedAt;
    delete cmp.createdAt;
    if (!existing || hasDataDiff(existing, cmp)) {
      step3Tasks.push(async () => {
        await upsertByDocKey('examiners', exKey, fields, existing);
        writtenCount++;
      });
    }
  }
  if (canDeleteProtected) {
    for (const [oldKey, rec] of existingExaminers.entries()) {
      if (!targetExaminerIds.has(oldKey)) {
        step3Tasks.push(async () => {
          await pb.collection('examiners').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
          deletedCount++;
        });
      }
    }
  }

  // 3c. Students
  const targetStudentIds = new Set<string>();
  for (const st of appState.students) {
    const groupId = normalizeDocKey(st.groupId);
    if (!validGroupIds.has(groupId)) continue;
    const stuKey = normalizeDocKey(st.id);
    targetStudentIds.add(stuKey);

    const fields: Record<string, unknown> = {
      prodiId: st.prodiId,
      nim: nonEmptyStr(st.nim, 80, stuKey),
      name: nonEmptyStr(st.name, 180, 'Peserta'),
      kelas: trimStr(st.kelas || '', 80),
      daySession: trimStr(st.daySession || 'Sesi 1', 160),
      examDate: getItemExamDate(st, ''),
      sessionNumber: getItemSessionNumber(st, 1),
      groupId,
      orderInGroup: clampInt(st.orderInGroup, 1, 200, 1),
      attendanceStatus: parseAttendanceStatus(st.attendanceStatus),
      attendanceNote: trimStr(st.attendanceNote || '', 300),
      replacedFromNim: trimStr(st.replacedFromNim || '', 80),
      replacedFromName: trimStr(st.replacedFromName || '', 180),
      replacementReason: trimStr(st.replacementReason || '', 300),
      createdAt: trimStr(st.createdAt || nowIso, 50),
      updatedAt: nowIso,
    };

    const existing = existingStudents.get(stuKey);
    const cmp = { ...fields };
    delete cmp.updatedAt;
    delete cmp.createdAt;
    if (!existing || hasDataDiff(existing, cmp)) {
      step3Tasks.push(async () => {
        await upsertByDocKey('students', stuKey, fields, existing);
        writtenCount++;
      });
    }
  }
  if (canDeleteProtected) {
    for (const [oldKey, rec] of existingStudents.entries()) {
      if (!targetStudentIds.has(oldKey)) {
        step3Tasks.push(async () => {
          await pb.collection('students').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
          deletedCount++;
        });
      }
    }
  }

  // 3d. Plotting
  const targetPlottingIds = new Set<string>();
  for (const plt of appState.plotting) {
    const pltKey = normalizeDocKey(plt.id);
    targetPlottingIds.add(pltKey);
    const fields: Record<string, unknown> = {
      prodiId: plt.prodiId,
      groupId: normalizeDocKey(plt.groupId),
      stationId: normalizeDocKey(plt.stationId),
      examinerId: normalizeDocKey(plt.examinerId),
      updatedAt: nowIso,
    };
    const existing = existingPlotting.get(pltKey);
    const cmp = { ...fields };
    delete cmp.updatedAt;
    if (!existing || hasDataDiff(existing, cmp)) {
      step3Tasks.push(async () => {
        await upsertByDocKey('plotting', pltKey, fields, existing);
        writtenCount++;
      });
    }
  }
  for (const [oldKey, rec] of existingPlotting.entries()) {
    if (!targetPlottingIds.has(oldKey)) {
      step3Tasks.push(async () => {
        await pb.collection('plotting').delete(rec.id, { requestKey: null });
        recordDatabaseWrite(1, 64);
        deletedCount++;
      });
    }
  }

  // 3d-2. Permanent ExaminerPlottingSchedules
  const targetExSchedIds = new Set<string>();
  for (const sched of appState.examinerSchedules || []) {
    const schedKey = normalizeDocKey(sched.id || `${sched.prodiId}__${sched.examinerId}`);
    targetExSchedIds.add(schedKey);
    const fields: Record<string, unknown> = {
      prodiId: sched.prodiId,
      examinerId: normalizeDocKey(sched.examinerId),
      examinerName: nonEmptyStr(sched.examinerName, 180, 'Dosen Penguji'),
      stationId: normalizeOptionalDocKey(sched.stationId),
      stationOrder: clampInt(sched.stationOrder, 1, 20, 1),
      stationName: nonEmptyStr(sched.stationName, 200, 'Stase'),
      scheduleKeys: (Array.isArray(sched.scheduleKeys) ? sched.scheduleKeys : [])
        .map((k) => trimStr(k, 40))
        .filter(Boolean)
        .slice(0, 100),
      updatedAt: trimStr(sched.updatedAt || nowIso, 50),
    };
    const existing = existingExSchedules.get(schedKey);
    const cmp = { ...fields };
    delete cmp.updatedAt;
    if (!existing || hasDataDiff(existing, cmp)) {
      step3Tasks.push(async () => {
        await upsertByDocKey('examinerPlottingSchedules', schedKey, fields, existing);
        writtenCount++;
      });
    }
  }
  if (canDeleteProtected) {
    for (const [oldKey, rec] of existingExSchedules.entries()) {
      if (!targetExSchedIds.has(oldKey)) {
        step3Tasks.push(async () => {
          await pb.collection('examinerPlottingSchedules').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
          deletedCount++;
        });
      }
    }
  }

  // 3e. Scores
  const studentByIdMap = new Map(appState.students.map((s) => [s.id, s]));
  const groupByIdMap = new Map(appState.groups.map((g) => [g.id, g]));
  const stationOrderByIdMap = new Map<string, number>();
  (['radiologi', 'trp'] as ProdiId[]).forEach((pid) => {
    for (const st of appState.prodiConfigs[pid]?.stations || []) {
      stationOrderByIdMap.set(st.id, st.order);
    }
  });

  const targetScoreIds = new Set<string>();
  for (const sc of appState.scores) {
    const stu = studentByIdMap.get(sc.studentId);
    const grp = groupByIdMap.get(sc.groupId);
    const resolvedExamDate =
      (isValidIsoDate(sc.examDate) ? String(sc.examDate).trim() : '') ||
      (stu ? getItemExamDate(stu, '') : '') ||
      (grp ? getItemExamDate(grp, '') : '');
    const resolvedSessionNumber = clampInt(
      sc.sessionNumber ??
        (stu
          ? getItemSessionNumber(stu, grp ? getItemSessionNumber(grp, 1) : 1)
          : grp
            ? getItemSessionNumber(grp, 1)
            : 1),
      0,
      10,
      1
    );
    const resolvedStationOrder = clampInt(
      sc.stationOrder ?? stationOrderByIdMap.get(sc.stationId) ?? 1,
      1,
      20,
      1
    );
    const resolvedStudentNim = trimStr(sc.studentNim ?? stu?.nim ?? '', 80);

    const scoreKey = normalizeDocKey(
      sc.pbDocId ||
        buildDeterministicScoreDocId({
          prodiId: sc.prodiId,
          examDate: resolvedExamDate,
          sessionNumber: resolvedSessionNumber,
          nim: resolvedStudentNim,
          studentId: sc.studentId,
          stationOrder: resolvedStationOrder,
          stationId: sc.stationId,
        })
    );
    targetScoreIds.add(scoreKey);

    const cleanAspectScores: Record<string, number> = {};
    if (sc.aspectScores && typeof sc.aspectScores === 'object') {
      for (const [k, v] of Object.entries(sc.aspectScores).slice(0, 6)) {
        cleanAspectScores[String(k)] = clampInt(v, 0, 3, 0);
      }
    }

    const globalRating: 'S' | 'L' | 'B' | 'TL' | 'NONE' =
      sc.globalRating === 'S' ||
      sc.globalRating === 'L' ||
      sc.globalRating === 'B' ||
      sc.globalRating === 'TL'
        ? sc.globalRating
        : 'NONE';

    const fields: Record<string, unknown> = {
      scoreId: `${sc.prodiId}::${sc.studentId}::${sc.stationId}`,
      prodiId: sc.prodiId,
      studentId: normalizeDocKey(sc.studentId),
      studentNim: resolvedStudentNim,
      stationId: normalizeDocKey(sc.stationId),
      stationOrder: resolvedStationOrder,
      groupId: normalizeOptionalDocKey(sc.groupId),
      examinerId: normalizeOptionalDocKey(sc.examinerId),
      examinerName: trimStr(sc.examinerName, 180),
      examDate: resolvedExamDate,
      sessionNumber: resolvedSessionNumber,
      aspectScores: cleanAspectScores,
      totalPoints: clampNum(sc.totalPoints, 0, 100, 0),
      divisor: clampNum(sc.divisor, 1, 50, 12),
      finalScore: clampNum(sc.finalScore, 0, 100, 0),
      passedStation: Boolean(sc.passedStation),
      globalRating,
      globalScore: clampInt(sc.globalScore ?? 0, 0, 4, 0),
      quickTags: (Array.isArray(sc.quickTags) ? sc.quickTags : [])
        .map((t) => trimStr(t, 120))
        .filter(Boolean)
        .slice(0, 12),
      notes: trimStr(sc.notes, 5000),
      questionFeedback: trimStr(sc.questionFeedback, 5000),
      questionId: trimStr(sc.questionId || '', 160),
      questionVariant: trimStr(sc.questionVariant || '', 120),
      questionTitle: trimStr(sc.questionTitle || '', 300),
      validated: Boolean(sc.validated),
      validatedAt: sc.validated ? trimStr(sc.validatedAt || nowIso, 50) : '',
      updatedAt: trimStr(sc.updatedAt || nowIso, 50),
    };

    const existing = existingScores.get(scoreKey);
    const cmp = { ...fields };
    delete cmp.updatedAt;
    delete cmp.validatedAt;
    if (!existing || hasDataDiff(existing, cmp)) {
      step3Tasks.push(async () => {
        await upsertByDocKey('scores', scoreKey, fields, existing);
        writtenCount++;
      });
    }
  }
  if (canDeleteProtected) {
    for (const [oldKey, rec] of existingScores.entries()) {
      if (!targetScoreIds.has(oldKey)) {
        step3Tasks.push(async () => {
          await pb.collection('scores').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
          deletedCount++;
        });
      }
    }
  }

  // 3e-2. Question Evaluations (dedicated PocketBase collection — safe if not yet migrated)
  const targetQEvalIds = new Set<string>();
  const qEvalList: QuestionEvaluationNote[] = Array.isArray(appState.questionEvaluations)
    ? appState.questionEvaluations
    : [];
  for (const qe of qEvalList) {
    const qeFeedback = trimStr(qe.feedback, 5000);
    if (!qeFeedback) continue;
    const qeKey = normalizeDocKey(qe.pbDocId || qe.id);
    if (!qeKey) continue;
    targetQEvalIds.add(qeKey);

    const fields: Record<string, unknown> = {
      evaluationId: trimStr(qe.id || qeKey, 180),
      scoreId: trimStr(qe.scoreId || '', 180),
      prodiId: qe.prodiId,
      prodiName: trimStr(
        qe.prodiName || appState.prodiConfigs[qe.prodiId]?.name || qe.prodiId,
        160
      ),
      stationId: normalizeOptionalDocKey(qe.stationId),
      stationOrder: clampInt(qe.stationOrder ?? 1, 1, 20, 1),
      stationName: trimStr(qe.stationName || '', 180),
      questionId: trimStr(qe.questionId || '', 160),
      questionCode: trimStr(qe.questionCode || qe.questionVariant || '', 120),
      questionVariant: trimStr(qe.questionVariant || '', 120),
      questionTitle: trimStr(qe.questionTitle || '', 300),
      examDate: isValidIsoDate(qe.examDate) ? String(qe.examDate).trim() : '',
      sessionNumber: clampInt(qe.sessionNumber ?? 1, 0, 10, 1),
      groupId: normalizeOptionalDocKey(qe.groupId),
      examinerId: normalizeOptionalDocKey(qe.examinerId),
      examinerName: trimStr(qe.examinerName || '', 180),
      studentId: normalizeOptionalDocKey(qe.studentId),
      studentNim: trimStr(qe.studentNim || '', 80),
      studentName: trimStr(qe.studentName || '', 180),
      feedback: qeFeedback,
      notes: trimStr(qe.notes || '', 5000),
      updatedAt: trimStr(qe.updatedAt || nowIso, 50),
    };
    const existing = existingQEvals.get(qeKey);
    const cmp = { ...fields };
    delete cmp.updatedAt;
    if (!existing || hasDataDiff(existing, cmp)) {
      step3Tasks.push(async () => {
        try {
          await upsertByDocKey('questionEvaluations', qeKey, fields, existing);
          writtenCount++;
        } catch {
          // Safe fallback if PocketBase server hasn't imported questionEvaluations collection yet
        }
      });
    }
  }
  if (canDeleteProtected && existingQEvals.size > 0) {
    for (const [oldKey, rec] of existingQEvals.entries()) {
      if (!targetQEvalIds.has(oldKey)) {
        step3Tasks.push(async () => {
          try {
            await pb.collection('questionEvaluations').delete(rec.id, { requestKey: null });
            recordDatabaseWrite(1, 64);
            deletedCount++;
          } catch {
            // Safe ignore
          }
        });
      }
    }
  }

  // 3f. Notifications
  const targetNotifIds = new Set<string>();
  for (const notif of appState.notifications.slice(0, 200)) {
    const notifKey = normalizeDocKey(notif.id);
    targetNotifIds.add(notifKey);
    const existing = existingNotifs.get(notifKey);
    if (existing) {
      if (Boolean(existing.readByStudent) !== Boolean(notif.readByStudent)) {
        step3Tasks.push(async () => {
          await upsertByDocKey(
            'notifications',
            notifKey,
            { readByStudent: Boolean(notif.readByStudent) },
            existing
          );
          writtenCount++;
        });
      }
      continue;
    }

    const globalRating: 'S' | 'L' | 'B' | 'TL' | 'NONE' =
      notif.globalRating === 'S' ||
      notif.globalRating === 'L' ||
      notif.globalRating === 'B' ||
      notif.globalRating === 'TL'
        ? notif.globalRating
        : 'NONE';

    step3Tasks.push(async () => {
      await upsertByDocKey('notifications', notifKey, {
        prodiId: notif.prodiId,
        studentId: normalizeDocKey(notif.studentId),
        nim: nonEmptyStr(notif.nim, 80, notifKey),
        studentName: nonEmptyStr(notif.studentName, 180, 'Peserta'),
        stationId: normalizeOptionalDocKey(notif.stationId),
        stationName: trimStr(notif.stationName, 200),
        examinerName: trimStr(notif.examinerName, 180),
        finalScore: clampNum(notif.finalScore, 0, 100, 0),
        passedStation: Boolean(notif.passedStation),
        globalRating,
        globalScore: clampInt(notif.globalScore ?? 0, 0, 4, 0),
        overallStatus:
          notif.overallStatus === 'LULUS' ||
          notif.overallStatus === 'TIDAK LULUS' ||
          notif.overallStatus === 'KOMPETEN' ||
          notif.overallStatus === 'TIDAK KOMPETEN'
            ? notif.overallStatus
            : 'PROSES',
        overallAverage: clampNum(notif.overallAverage, 0, 100, 0),
        passedStationsCount: clampInt(notif.passedStationsCount, 0, 20, 0),
        totalActiveStations: clampInt(notif.totalActiveStations, 0, 20, 0),
        message: trimStr(notif.message, 1000),
        createdAt: trimStr(notif.createdAt || nowIso, 50),
        readByStudent: Boolean(notif.readByStudent),
      });
      writtenCount++;
    });
  }
  if (canDeleteProtected) {
    for (const [oldKey, rec] of existingNotifs.entries()) {
      if (!targetNotifIds.has(oldKey)) {
        step3Tasks.push(async () => {
          await pb.collection('notifications').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
          deletedCount++;
        });
      }
    }
  }

  await runChunked(step3Tasks, 8, (fn) => fn());

  const counts: CloudCounts = {
    questions: targetQuestionIds.size,
    groups: validGroupIds.size,
    students: targetStudentIds.size,
    examiners: targetExaminerIds.size,
    plotting: targetPlottingIds.size,
    scores: targetScoreIds.size,
    notifications: targetNotifIds.size,
    byProdi: {
      radiologi: {
        students: appState.students.filter((s) => s.prodiId === 'radiologi').length,
        questions: appState.questionBank.filter((q) => q.prodiId === 'radiologi').length,
        scores: appState.scores.filter((sc) => sc.prodiId === 'radiologi').length,
      },
      trp: {
        students: appState.students.filter((s) => s.prodiId === 'trp').length,
        questions: appState.questionBank.filter((q) => q.prodiId === 'trp').length,
        scores: appState.scores.filter((sc) => sc.prodiId === 'trp').length,
      },
    },
  };

  return {
    syncedAt: new Date().toISOString(),
    counts,
    writtenCount,
    deletedCount,
  };
}

function mapStudentRecord(rec: RecordModel): Student {
  const key = getLogicalKey(rec);
  const daySession = String(rec.daySession || 'Sesi 1');
  const examDate = isValidIsoDate(rec.examDate) ? String(rec.examDate).trim() : '';
  const sessionNumber = getItemSessionNumber(
    {
      sessionNumber: typeof rec.sessionNumber === 'number' ? rec.sessionNumber : undefined,
      daySession,
    },
    1
  );
  return {
    id: key,
    nim: String(rec.nim || ''),
    name: String(rec.name || ''),
    kelas: String(rec.kelas || ''),
    prodiId: rec.prodiId === 'trp' ? 'trp' : 'radiologi',
    daySession,
    examDate: examDate || undefined,
    sessionNumber,
    groupId: String(rec.groupId || ''),
    orderInGroup: Number(rec.orderInGroup || 1),
    attendanceStatus: parseAttendanceStatus(rec.attendanceStatus),
    attendanceNote: rec.attendanceNote ? String(rec.attendanceNote) : undefined,
    replacedFromNim: rec.replacedFromNim ? String(rec.replacedFromNim) : undefined,
    replacedFromName: rec.replacedFromName ? String(rec.replacedFromName) : undefined,
    replacementReason: rec.replacementReason ? String(rec.replacementReason) : undefined,
    createdAt: timestampToIso(rec.createdAt || rec.created),
  };
}

function mapScoreRow(rec: RecordModel): AdminMonitorScoreRow {
  const docKey = getLogicalKey(rec);
  const prodiId: ProdiId = rec.prodiId === 'trp' ? 'trp' : 'radiologi';
  const studentId = String(rec.studentId || '');
  const stationId = String(rec.stationId || '');
  const aspectScores: Record<number, number> = {};
  if (rec.aspectScores && typeof rec.aspectScores === 'object') {
    for (const [k, v] of Object.entries(rec.aspectScores as Record<string, unknown>)) {
      aspectScores[Number(k)] = Number(v || 0);
    }
  }
  const gr = String(rec.globalRating || 'NONE');
  const globalRating: GlobalRatingCode | null =
    gr === 'S' || gr === 'L' || gr === 'B' || gr === 'TL' ? gr : null;
  const gs = Number(rec.globalScore || 0);
  const globalScore: 4 | 3 | 2 | 1 | null =
    gs === 4 || gs === 3 || gs === 2 || gs === 1 ? gs : null;

  return {
    pbDocId: docKey,
    pbRecordId: rec.id,
    id: String(rec.scoreId || `${prodiId}::${studentId}::${stationId}`),
    prodiId,
    studentId,
    stationId,
    groupId: String(rec.groupId || ''),
    examinerId: String(rec.examinerId || ''),
    examinerName: String(rec.examinerName || ''),
    aspectScores,
    totalPoints: Number(rec.totalPoints || 0),
    divisor: Number(rec.divisor || 12),
    finalScore: Number(rec.finalScore || 0),
    passedStation: Boolean(rec.passedStation),
    globalRating,
    globalScore,
    quickTags: Array.isArray(rec.quickTags) ? rec.quickTags.map(String) : [],
    notes: String(rec.notes || ''),
    questionFeedback: String(rec.questionFeedback || ''),
    questionId: typeof rec.questionId === 'string' && rec.questionId ? rec.questionId : undefined,
    questionVariant:
      typeof rec.questionVariant === 'string' && rec.questionVariant
        ? rec.questionVariant
        : undefined,
    questionTitle:
      typeof rec.questionTitle === 'string' && rec.questionTitle ? rec.questionTitle : undefined,
    validated: Boolean(rec.validated),
    validatedAt: rec.validated
      ? timestampToIso(rec.validatedAt || rec.updatedAt || rec.updated)
      : null,
    updatedAt: timestampToIso(rec.updatedAt || rec.updated),
    examDate: isValidIsoDate(rec.examDate) ? String(rec.examDate).trim() : undefined,
    sessionNumber:
      typeof rec.sessionNumber === 'number' && rec.sessionNumber >= 1 && rec.sessionNumber <= 10
        ? rec.sessionNumber
        : undefined,
    stationOrder:
      typeof rec.stationOrder === 'number' && rec.stationOrder >= 1 ? rec.stationOrder : undefined,
    studentNim: typeof rec.studentNim === 'string' && rec.studentNim ? rec.studentNim : undefined,
  };
}

function mapQuestionEvaluationRow(rec: RecordModel): QuestionEvaluationNote {
  const docKey = getLogicalKey(rec);
  const prodiId: ProdiId = rec.prodiId === 'trp' ? 'trp' : 'radiologi';
  return {
    id: String(rec.evaluationId || docKey),
    pbDocId: docKey,
    scoreId: typeof rec.scoreId === 'string' && rec.scoreId ? rec.scoreId : undefined,
    prodiId,
    prodiName: typeof rec.prodiName === 'string' && rec.prodiName ? rec.prodiName : undefined,
    stationId: String(rec.stationId || ''),
    stationOrder:
      typeof rec.stationOrder === 'number' && rec.stationOrder >= 1 ? rec.stationOrder : 1,
    stationName: String(rec.stationName || ''),
    questionId: typeof rec.questionId === 'string' && rec.questionId ? rec.questionId : undefined,
    questionCode:
      typeof rec.questionCode === 'string' && rec.questionCode ? rec.questionCode : undefined,
    questionVariant:
      typeof rec.questionVariant === 'string' && rec.questionVariant
        ? rec.questionVariant
        : undefined,
    questionTitle:
      typeof rec.questionTitle === 'string' && rec.questionTitle ? rec.questionTitle : undefined,
    examDate: isValidIsoDate(rec.examDate) ? String(rec.examDate).trim() : '',
    sessionNumber:
      typeof rec.sessionNumber === 'number' && rec.sessionNumber >= 1 && rec.sessionNumber <= 10
        ? rec.sessionNumber
        : undefined,
    groupId: typeof rec.groupId === 'string' && rec.groupId ? rec.groupId : undefined,
    examinerId: typeof rec.examinerId === 'string' && rec.examinerId ? rec.examinerId : undefined,
    examinerName: String(rec.examinerName || ''),
    studentId: typeof rec.studentId === 'string' && rec.studentId ? rec.studentId : undefined,
    studentNim: typeof rec.studentNim === 'string' && rec.studentNim ? rec.studentNim : undefined,
    studentName:
      typeof rec.studentName === 'string' && rec.studentName ? rec.studentName : undefined,
    feedback: String(rec.feedback || ''),
    notes: typeof rec.notes === 'string' && rec.notes ? rec.notes : undefined,
    updatedAt: timestampToIso(rec.updatedAt || rec.updated),
  };
}

function assembleCollectionState(params: {
  fallbackConfigs: Record<ProdiId, ProdiConfig>;
  prodiDocs: RecordModel[];
  stationDocs: RecordModel[];
  qDocs: RecordModel[];
  gDocs: RecordModel[];
  gsDocs: RecordModel[];
  sDocs: RecordModel[];
  eDocs: RecordModel[];
  pDocs: RecordModel[];
  esDocs: RecordModel[];
  scDocs: RecordModel[];
  nDocs: RecordModel[];
  qeDocs?: RecordModel[];
}): Partial<AppStatePayload> & { counts: CloudCounts; hasCloudProdiConfigs: boolean } {
  const {
    fallbackConfigs,
    prodiDocs,
    stationDocs,
    qDocs,
    gDocs,
    gsDocs,
    sDocs,
    eDocs,
    pDocs,
    esDocs,
    scDocs,
    nDocs,
    qeDocs = [],
  } = params;

  const prodiConfigs: Record<ProdiId, ProdiConfig> = {
    radiologi: fallbackConfigs.radiologi,
    trp: fallbackConfigs.trp,
  };
  const activeQuestionIds: Record<ProdiId, Record<string, string>> = {
    radiologi: {},
    trp: {},
  };
  const activeGroupIds: Record<ProdiId, string | null> = {
    radiologi: null,
    trp: null,
  };

  for (const prodiId of ['radiologi', 'trp'] as ProdiId[]) {
    const prodiRec = prodiDocs.find(
      (p) => getLogicalKey(p) === prodiId || String(p.prodiId || '') === prodiId
    );
    if (!prodiRec) continue;

    activeGroupIds[prodiId] = prodiRec.activeGroupId ? String(prodiRec.activeGroupId) : null;
    if (prodiRec.activeQuestionIds && typeof prodiRec.activeQuestionIds === 'object') {
      for (const [stId, qId] of Object.entries(
        prodiRec.activeQuestionIds as Record<string, unknown>
      )) {
        if (qId) activeQuestionIds[prodiId][stId] = String(qId);
      }
    }

    const stations: StationConfig[] = stationDocs
      .filter((stRec) => String(stRec.prodiId || 'radiologi') === prodiId)
      .map((sd) => {
        const stKey = String(sd.stationId || getLogicalKey(sd));
        return {
          id: stKey,
          order: Number(sd.order || 1),
          name: String(sd.name || 'Stase'),
          activeAspects: normalizeAspects(sd.activeAspects),
          syncedFromQuestionId: sd.syncedFromQuestionId ? String(sd.syncedFromQuestionId) : null,
          syncedQuestionLabel: sd.syncedQuestionLabel ? String(sd.syncedQuestionLabel) : null,
          detectedExamTitle: sd.detectedExamTitle ? String(sd.detectedExamTitle) : null,
          manuallyOverridden: Boolean(sd.manuallyOverridden),
          liveExaminerId: sd.liveExaminerId ? String(sd.liveExaminerId) : null,
          liveExaminerName: sd.liveExaminerName ? String(sd.liveExaminerName) : null,
          liveExaminerReason: sd.liveExaminerReason ? String(sd.liveExaminerReason) : null,
          liveExaminerUpdatedAt: sd.liveExaminerUpdatedAt ? String(sd.liveExaminerUpdatedAt) : null,
        };
      })
      .sort((a, b) => a.order - b.order);

    const fb = fallbackConfigs[prodiId];
    const loadedExamDate = isValidIsoDate(prodiRec.examDate)
      ? String(prodiRec.examDate).trim()
      : fb.examDate;
    const loadedActiveExamDate =
      prodiRec.activeExamDate === ''
        ? ''
        : isValidIsoDate(prodiRec.activeExamDate)
          ? String(prodiRec.activeExamDate).trim()
          : loadedExamDate;
    const loadedActiveSession =
      typeof prodiRec.activeSession === 'number' &&
      Number.isInteger(prodiRec.activeSession) &&
      prodiRec.activeSession >= 0 &&
      prodiRec.activeSession <= 10
        ? prodiRec.activeSession
        : fb.activeSession ?? 1;

    prodiConfigs[prodiId] = {
      prodiId,
      name: String(prodiRec.name || fb.name),
      shortName: String(prodiRec.shortName || fb.shortName),
      totalRotations: Number(prodiRec.totalRotations || fb.totalRotations),
      restStationPosition: Number(prodiRec.restStationPosition || fb.restStationPosition),
      defaultCapacity: Number(prodiRec.defaultCapacity || fb.defaultCapacity),
      divisor: prodiRec.divisor === 14 ? 14 : 12,
      passingGrade: Number(prodiRec.passingGrade || 75),
      minPassStations: Number(prodiRec.minPassStations || fb.minPassStations),
      examDate: loadedExamDate,
      enabledSessions: normalizeEnabledSessions(prodiRec.enabledSessions ?? fb.enabledSessions),
      activeExamDate: loadedActiveExamDate,
      activeSession: loadedActiveSession,
      activeQuestionPackage: normalizeQuestionPackage(
        prodiRec.activeQuestionPackage ?? fb.activeQuestionPackage
      ),
      stations: stations.length > 0 ? stations : fb.stations,
    };
  }

  const questionBank: QuestionItem[] = qDocs.map((d) => ({
    id: getLogicalKey(d),
    prodiId: d.prodiId === 'trp' ? 'trp' : 'radiologi',
    stationId: String(d.stationId || ''),
    stationOrder: Number(d.stationOrder || 1),
    variantLabel: String(d.variantLabel || 'Paket A'),
    scenario: String(d.scenario || ''),
    tasks: Array.isArray(d.tasks) ? d.tasks.map(String) : [],
    activeAspects: normalizeAspects(d.activeAspects),
    updatedAt: timestampToIso(d.updatedAt || d.updated),
  }));

  const groupScheduleMap = new Map<
    string,
    { examDate: string; sessionNumber: number; daySession: string }
  >();
  for (const gs of gsDocs) {
    const gid = String(gs.groupId || getLogicalKey(gs));
    const examDate = isValidIsoDate(gs.examDate) ? String(gs.examDate).trim() : '';
    const sessionNumber = getItemSessionNumber(
      {
        sessionNumber: typeof gs.sessionNumber === 'number' ? gs.sessionNumber : undefined,
        daySession: String(gs.daySession || ''),
      },
      1
    );
    const daySession = String(gs.daySession || formatExamScheduleLabel(examDate, sessionNumber));
    groupScheduleMap.set(gid, { examDate, sessionNumber, daySession });
  }

  const groups: Group[] = gDocs.map((d) => {
    const key = getLogicalKey(d);
    const permSched = groupScheduleMap.get(key);
    const baseDaySession = String(d.daySession || 'Sesi 1');
    const baseExamDate = isValidIsoDate(d.examDate) ? String(d.examDate).trim() : '';
    const baseSessionNumber = getItemSessionNumber(
      {
        sessionNumber: typeof d.sessionNumber === 'number' ? d.sessionNumber : undefined,
        daySession: baseDaySession,
      },
      1
    );
    const examDate = permSched?.examDate || baseExamDate;
    const sessionNumber = permSched?.sessionNumber ?? baseSessionNumber;
    const daySession = permSched?.daySession || baseDaySession;

    return {
      id: key,
      name: String(d.name || ''),
      prodiId: d.prodiId === 'trp' ? 'trp' : 'radiologi',
      daySession,
      examDate: examDate || undefined,
      sessionNumber,
      capacity: Number(d.capacity || 7),
      createdAt: timestampToIso(d.createdAt || d.created),
    };
  });

  const examinerSchedules: ExaminerPlottingSchedule[] = esDocs.map((d) => ({
    id: getLogicalKey(d),
    prodiId: d.prodiId === 'trp' ? 'trp' : 'radiologi',
    examinerId: String(d.examinerId || ''),
    examinerName: String(d.examinerName || 'Dosen Penguji'),
    stationId: String(d.stationId || ''),
    stationOrder: Number(d.stationOrder || 1),
    stationName: String(d.stationName || 'Stase'),
    scheduleKeys: Array.isArray(d.scheduleKeys) ? d.scheduleKeys.map(String) : [],
    updatedAt: timestampToIso(d.updatedAt || d.updated),
  }));

  const students: Student[] = sDocs.map(mapStudentRecord);

  const examiners: ExaminerPublic[] = eDocs.map((d) => ({
    id: getLogicalKey(d),
    name: String(d.name || ''),
    username: String(d.username || ''),
    createdAt: timestampToIso(d.createdAt || d.created),
  }));

  const plotting: PlottingAssignment[] = pDocs.map((d) => ({
    id: getLogicalKey(d),
    prodiId: d.prodiId === 'trp' ? 'trp' : 'radiologi',
    groupId: String(d.groupId || ''),
    stationId: String(d.stationId || ''),
    examinerId: String(d.examinerId || ''),
  }));

  const scores: ScoreRecord[] = scDocs.map(mapScoreRow);

  const notifications: ParticipantNotification[] = nDocs.map((d) => {
    const gr = String(d.globalRating || 'NONE');
    const globalRating: GlobalRatingCode | null =
      gr === 'S' || gr === 'L' || gr === 'B' || gr === 'TL' ? gr : null;
    const gs = Number(d.globalScore || 0);
    const globalScore: 4 | 3 | 2 | 1 | null =
      gs === 4 || gs === 3 || gs === 2 || gs === 1 ? gs : null;

    return {
      id: getLogicalKey(d),
      prodiId: d.prodiId === 'trp' ? 'trp' : 'radiologi',
      studentId: String(d.studentId || ''),
      nim: String(d.nim || ''),
      studentName: String(d.studentName || ''),
      stationId: String(d.stationId || ''),
      stationName: String(d.stationName || ''),
      examinerName: String(d.examinerName || ''),
      finalScore: Number(d.finalScore || 0),
      passedStation: Boolean(d.passedStation),
      globalRating,
      globalScore,
      overallStatus:
        d.overallStatus === 'LULUS' ||
        d.overallStatus === 'TIDAK LULUS' ||
        d.overallStatus === 'KOMPETEN' ||
        d.overallStatus === 'TIDAK KOMPETEN'
          ? d.overallStatus
          : 'PROSES',
      overallAverage: Number(d.overallAverage || 0),
      passedStationsCount: Number(d.passedStationsCount || 0),
      totalActiveStations: Number(d.totalActiveStations || 0),
      message: String(d.message || ''),
      createdAt: timestampToIso(d.createdAt || d.created),
      readByStudent: Boolean(d.readByStudent),
    };
  });

  const questionEvaluations: QuestionEvaluationNote[] = qeDocs
    .map(mapQuestionEvaluationRow)
    .filter((item) => item.feedback.trim().length > 0);

  return {
    prodiConfigs,
    questionBank,
    groups,
    students,
    examiners,
    plotting,
    examinerSchedules,
    scores,
    questionEvaluations,
    notifications,
    activeQuestionIds,
    activeGroupIds,
    hasCloudProdiConfigs: prodiDocs.length > 0,
    counts: {
      questions: questionBank.length,
      groups: groups.length,
      students: students.length,
      examiners: examiners.length,
      plotting: plotting.length,
      scores: scores.length,
      notifications: notifications.length,
      byProdi: {
        radiologi: {
          students: students.filter((s) => s.prodiId === 'radiologi').length,
          questions: questionBank.filter((q) => q.prodiId === 'radiologi').length,
          scores: scores.filter((sc) => sc.prodiId === 'radiologi').length,
        },
        trp: {
          students: students.filter((s) => s.prodiId === 'trp').length,
          questions: questionBank.filter((q) => q.prodiId === 'trp').length,
          scores: scores.filter((sc) => sc.prodiId === 'trp').length,
        },
      },
    },
  };
}

export async function loadAppStateFromPocketBase(
  fallbackConfigs: Record<ProdiId, ProdiConfig>
): Promise<Partial<AppStatePayload> & { counts: CloudCounts; hasCloudProdiConfigs: boolean }> {
  const [
    prodiDocs,
    stationDocs,
    qDocs,
    gDocs,
    gsDocs,
    sDocs,
    eDocs,
    pDocs,
    esDocs,
    scDocs,
    nDocs,
    qeDocs,
  ] = await Promise.all([
    fetchCollectionList('prodiConfigs'),
    fetchCollectionList('stations'),
    fetchCollectionList('questions'),
    fetchCollectionList('groups'),
    fetchCollectionList('groupSchedules'),
    fetchCollectionList('students'),
    fetchCollectionList('examiners'),
    fetchCollectionList('plotting'),
    fetchCollectionList('examinerPlottingSchedules'),
    fetchCollectionList('scores'),
    fetchCollectionList('notifications'),
    fetchCollectionList('questionEvaluations').catch(() => []),
  ]);

  return assembleCollectionState({
    fallbackConfigs,
    prodiDocs,
    stationDocs,
    qDocs,
    gDocs,
    gsDocs,
    sDocs,
    eDocs,
    pDocs,
    esDocs,
    scDocs,
    nDocs,
    qeDocs,
  });
}

export function mergeAppStatesForRecovery(
  cloudData: Partial<AppStatePayload> & { hasCloudProdiConfigs?: boolean },
  localState: AppStatePayload
): Partial<AppStatePayload> {
  const prodiConfigs: Record<ProdiId, ProdiConfig> = {
    radiologi:
      cloudData.hasCloudProdiConfigs && cloudData.prodiConfigs?.radiologi
        ? cloudData.prodiConfigs.radiologi
        : localState.prodiConfigs.radiologi,
    trp:
      cloudData.hasCloudProdiConfigs && cloudData.prodiConfigs?.trp
        ? cloudData.prodiConfigs.trp
        : localState.prodiConfigs.trp,
  };

  const mergeById = <T extends { id: string }>(
    cloudArr: T[] | undefined,
    localArr: T[] | undefined,
    preferNewer?: (a: T, b: T) => T
  ): T[] => {
    const map = new Map<string, T>();
    for (const item of cloudArr || []) {
      map.set(item.id, item);
    }
    for (const item of localArr || []) {
      const prev = map.get(item.id);
      if (!prev) {
        map.set(item.id, item);
      } else if (preferNewer) {
        map.set(item.id, preferNewer(prev, item));
      }
    }
    return Array.from(map.values());
  };

  const pickNewerQuestion = (a: QuestionItem, b: QuestionItem): QuestionItem => {
    const aTime = Date.parse(a.updatedAt || '') || 0;
    const bTime = Date.parse(b.updatedAt || '') || 0;
    return bTime > aTime ? b : a;
  };

  const pickNewerScore = (a: ScoreRecord, b: ScoreRecord): ScoreRecord => {
    const aTime = Date.parse(a.updatedAt || '') || 0;
    const bTime = Date.parse(b.updatedAt || '') || 0;
    if (bTime !== aTime) return bTime > aTime ? b : a;
    if (b.validated && !a.validated) return b;
    return a;
  };

  const groups = mergeById(cloudData.groups, localState.groups, (cloudGrp, localGrp) => ({
    ...cloudGrp,
    examDate: cloudGrp.examDate || localGrp.examDate,
    sessionNumber: cloudGrp.sessionNumber ?? localGrp.sessionNumber,
    daySession: cloudGrp.daySession || localGrp.daySession,
  }));

  const studentMap = new Map<string, Student>();
  const seenNimKey = new Set<string>();
  for (const st of cloudData.students || []) {
    studentMap.set(st.id, st);
    seenNimKey.add(`${st.prodiId}::${st.nim.trim().toLowerCase()}`);
  }
  for (const st of localState.students || []) {
    const nimKey = `${st.prodiId}::${st.nim.trim().toLowerCase()}`;
    if (!studentMap.has(st.id) && !seenNimKey.has(nimKey)) {
      studentMap.set(st.id, st);
      seenNimKey.add(nimKey);
    }
  }
  const students = Array.from(studentMap.values());

  const examinerMap = new Map<string, ExaminerPublic>();
  const seenExUsernames = new Set<string>();
  for (const ex of cloudData.examiners || []) {
    examinerMap.set(ex.id, ex);
    seenExUsernames.add(ex.username.trim().toLowerCase());
  }
  for (const ex of localState.examiners || []) {
    const uname = ex.username.trim().toLowerCase();
    if (!examinerMap.has(ex.id) && !seenExUsernames.has(uname)) {
      examinerMap.set(ex.id, ex);
      seenExUsernames.add(uname);
    }
  }
  const examiners = Array.from(examinerMap.values());

  const questionBank = mergeById(
    cloudData.questionBank,
    localState.questionBank,
    pickNewerQuestion
  );

  const plottingSlotMap = new Map<string, PlottingAssignment>();
  for (const p of cloudData.plotting || []) {
    plottingSlotMap.set(`${p.prodiId}::${p.groupId}::${p.stationId}`, p);
  }
  for (const p of localState.plotting || []) {
    const slotKey = `${p.prodiId}::${p.groupId}::${p.stationId}`;
    if (!plottingSlotMap.has(slotKey)) {
      plottingSlotMap.set(slotKey, p);
    }
  }
  const plotting = Array.from(plottingSlotMap.values());

  const examinerSchedules = mergeById(
    cloudData.examinerSchedules,
    localState.examinerSchedules,
    (a, b) => {
      const aTime = Date.parse(a.updatedAt || '') || 0;
      const bTime = Date.parse(b.updatedAt || '') || 0;
      return bTime > aTime ? b : a;
    }
  );

  const scores = mergeById(cloudData.scores, localState.scores, pickNewerScore);

  const questionEvaluations = mergeById(
    cloudData.questionEvaluations,
    localState.questionEvaluations,
    (a, b) => {
      const aTime = Date.parse(a.updatedAt || '') || 0;
      const bTime = Date.parse(b.updatedAt || '') || 0;
      return bTime > aTime ? b : a;
    }
  );

  const notifications = mergeById(
    cloudData.notifications,
    localState.notifications,
    (a, b) => ({
      ...a,
      readByStudent: Boolean(a.readByStudent || b.readByStudent),
    })
  ).sort((a, b) => (Date.parse(b.createdAt) || 0) - (Date.parse(a.createdAt) || 0));

  return {
    prodiConfigs,
    groups,
    students,
    examiners,
    questionBank,
    plotting,
    examinerSchedules,
    scores,
    questionEvaluations,
    notifications,
    activeQuestionIds: {
      radiologi: {
        ...(cloudData.activeQuestionIds?.radiologi || {}),
        ...(localState.activeQuestionIds?.radiologi || {}),
      },
      trp: {
        ...(cloudData.activeQuestionIds?.trp || {}),
        ...(localState.activeQuestionIds?.trp || {}),
      },
    },
    activeGroupIds: {
      radiologi:
        localState.activeGroupIds?.radiologi ?? cloudData.activeGroupIds?.radiologi ?? null,
      trp: localState.activeGroupIds?.trp ?? cloudData.activeGroupIds?.trp ?? null,
    },
  };
}

export async function clearCloudMasterDataInPocketBase(
  pbUser: PbAuthUser,
  cleanAppState: AppStatePayload
): Promise<CloudClearResult> {
  const colsToClear = [
    'notifications',
    'pauseLogs',
    'questionEvaluations',
    'scores',
    'plotting',
    'examinerPlottingSchedules',
    'students',
    'groupSchedules',
    'groups',
    'examiners',
    'questions',
  ] as const;

  let deletedCount = 0;
  for (const colName of colsToClear) {
    const records = await fetchCollectionList(colName).catch(() => []);
    await runChunked(records, 8, async (rec) => {
      await pb.collection(colName).delete(rec.id, { requestKey: null });
      recordDatabaseWrite(1, 64);
      deletedCount += 1;
    });
  }

  await syncAppStateToPocketBase(cleanAppState, pbUser);

  return {
    clearedAt: new Date().toISOString(),
    deletedCount,
  };
}

export async function upsertKocAccountInPocketBase(
  pbUser: PbAuthUser,
  account: {
    id?: string;
    username: string;
    displayName: string;
    role?: 'admin' | 'it';
    prodiScope: 'all' | 'radiologi' | 'trp';
    active: boolean;
    notes?: string;
  }
): Promise<string> {
  const docKey = normalizeDocKey(account.id || `koc_${account.username.toLowerCase()}`);
  const nowIso = new Date().toISOString();
  const prodiScope: 'all' | 'radiologi' | 'trp' =
    account.prodiScope === 'radiologi' || account.prodiScope === 'trp'
      ? account.prodiScope
      : 'all';

  await upsertByDocKey('koc_accounts', docKey, {
    username: nonEmptyStr(account.username, 80, 'KOC'),
    fullName: nonEmptyStr(account.displayName, 120, 'KOC'),
    role: account.role === 'it' ? 'it' : 'admin',
    prodiScope,
    active: Boolean(account.active),
    notes: trimStr(account.notes ?? '', 300),
    updatedByUid: pbUser.id,
    updatedByEmail: pbUser.email,
    createdAt: nowIso,
    updatedAt: nowIso,
  });

  return docKey;
}

export async function upsertExaminerInPocketBase(
  _pbUser: PbAuthUser | null,
  examiner: {
    id?: string;
    name: string;
    username: string;
  }
): Promise<string> {
  const docKey = normalizeDocKey(examiner.id || `ex_${examiner.username.toLowerCase()}`);
  const nowIso = new Date().toISOString();
  await upsertByDocKey('examiners', docKey, {
    name: nonEmptyStr(examiner.name, 180, 'Dosen Penguji'),
    username: nonEmptyStr(examiner.username, 120, docKey),
    createdAt: nowIso,
    updatedAt: nowIso,
  });
  return docKey;
}

export async function deleteDocFromPocketBase(
  colName: 'koc_accounts' | 'students' | 'questions' | 'examiners' | 'scores' | 'groups',
  docId: string
): Promise<void> {
  await deleteByDocKey(colName, docId);
}

export async function loadAdminMonitorPortalSnapshot(
  pbUser?: PbAuthUser | null
): Promise<AdminMonitorSnapshot> {
  const activePbUser = pbUser ?? getCurrentPbAuthUser();
  const [kocDocs, qDocs, gDocs, sDocs, eDocs, scDocs] = await Promise.all([
    fetchCollectionList('koc_accounts').catch(() => [] as RecordModel[]),
    fetchCollectionList('questions'),
    fetchCollectionList('groups'),
    fetchCollectionList('students'),
    fetchCollectionList('examiners'),
    fetchCollectionList('scores'),
  ]);

  const admins: AdminProfileRecord[] = activePbUser
    ? [
        {
          uid: activePbUser.id,
          email: activePbUser.email,
          displayName: activePbUser.name,
          updatedAt: new Date().toISOString(),
        },
      ]
    : [];

  const kocAccounts: KocAccountRecord[] = kocDocs.map((d) => ({
    id: getLogicalKey(d),
    username: String(d.username || ''),
    displayName: String(d.fullName || d.displayName || d.username || ''),
    fullName: String(d.fullName || d.displayName || d.username || ''),
    role: d.role === 'it' ? 'it' : 'admin',
    prodiScope:
      d.prodiScope === 'radiologi' || d.prodiScope === 'trp' ? d.prodiScope : 'all',
    active: d.active !== false,
    pinMask: String(d.pinMask || '••••'),
    notes: String(d.notes || ''),
    createdAt: timestampToIso(d.createdAt || d.created),
    updatedAt: timestampToIso(d.updatedAt || d.updated),
  }));

  const questions: QuestionItem[] = qDocs.map((d) => ({
    id: getLogicalKey(d),
    prodiId: d.prodiId === 'trp' ? 'trp' : 'radiologi',
    stationId: String(d.stationId || ''),
    stationOrder: Number(d.stationOrder || 1),
    variantLabel: String(d.variantLabel || 'Paket A'),
    scenario: String(d.scenario || ''),
    tasks: Array.isArray(d.tasks) ? d.tasks.map(String) : [],
    activeAspects: normalizeAspects(d.activeAspects),
    updatedAt: timestampToIso(d.updatedAt || d.updated),
  }));

  const groups: Group[] = gDocs.map((d) => {
    const daySession = String(d.daySession || 'Sesi 1');
    const examDate = isValidIsoDate(d.examDate) ? String(d.examDate).trim() : '';
    const sessionNumber = getItemSessionNumber(
      {
        sessionNumber: typeof d.sessionNumber === 'number' ? d.sessionNumber : undefined,
        daySession,
      },
      1
    );
    return {
      id: getLogicalKey(d),
      name: String(d.name || ''),
      prodiId: d.prodiId === 'trp' ? 'trp' : 'radiologi',
      daySession,
      examDate: examDate || undefined,
      sessionNumber,
      capacity: Number(d.capacity || 7),
      createdAt: timestampToIso(d.createdAt || d.created),
    };
  });

  const students: Student[] = sDocs.map(mapStudentRecord);

  const examiners: ExaminerPublic[] = eDocs.map((d) => ({
    id: getLogicalKey(d),
    name: String(d.name || ''),
    username: String(d.username || ''),
    createdAt: timestampToIso(d.createdAt || d.created),
  }));

  const scores: AdminMonitorScoreRow[] = scDocs.map(mapScoreRow);

  return {
    admins,
    kocAccounts,
    questions,
    groups,
    students,
    examiners,
    scores,
    notifications: [],
    counts: {
      kocAccounts: kocAccounts.length,
      questions: questions.length,
      groups: groups.length,
      students: students.length,
      examiners: examiners.length,
      plotting: 0,
      scores: scores.length,
      notifications: 0,
      byProdi: {
        radiologi: {
          students: students.filter((s) => s.prodiId === 'radiologi').length,
          questions: questions.filter((q) => q.prodiId === 'radiologi').length,
          scores: scores.filter((sc) => sc.prodiId === 'radiologi').length,
        },
        trp: {
          students: students.filter((s) => s.prodiId === 'trp').length,
          questions: questionBankCount(questions, 'trp'),
          scores: scores.filter((sc) => sc.prodiId === 'trp').length,
        },
      },
    },
  };
}

function questionBankCount(questions: QuestionItem[], prodiId: ProdiId): number {
  return questions.filter((q) => q.prodiId === prodiId).length;
}

export async function upsertSingleScoreToPocketBase(
  sc: ScoreRecord,
  _pbUser?: PbAuthUser | null,
  context?: {
    examDate?: string;
    sessionNumber?: number;
    nim?: string;
    stationOrder?: number;
  }
): Promise<string> {
  const resolvedExamDate = isValidIsoDate(context?.examDate ?? sc.examDate)
    ? String(context?.examDate ?? sc.examDate).trim()
    : '';
  const resolvedSessionNumber = clampInt(
    context?.sessionNumber ?? sc.sessionNumber ?? 1,
    0,
    10,
    1
  );
  const resolvedStationOrder = clampInt(
    context?.stationOrder ?? sc.stationOrder ?? 1,
    1,
    20,
    1
  );
  const resolvedStudentNim = trimStr(context?.nim ?? sc.studentNim ?? '', 80);

  const scoreDocKey = normalizeDocKey(
    sc.pbDocId ||
      buildDeterministicScoreDocId({
        prodiId: sc.prodiId,
        examDate: resolvedExamDate,
        sessionNumber: resolvedSessionNumber,
        nim: resolvedStudentNim,
        studentId: sc.studentId,
        stationOrder: resolvedStationOrder,
        stationId: sc.stationId,
      })
  );

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Offline: nilai disimpan ke antrean lokal browser.');
  }

  const cleanAspectScores: Record<string, number> = {};
  if (sc.aspectScores && typeof sc.aspectScores === 'object') {
    for (const [k, v] of Object.entries(sc.aspectScores).slice(0, 6)) {
      cleanAspectScores[String(k)] = clampInt(v, 0, 3, 0);
    }
  }

  const globalRating: 'S' | 'L' | 'B' | 'TL' | 'NONE' =
    sc.globalRating === 'S' ||
    sc.globalRating === 'L' ||
    sc.globalRating === 'B' ||
    sc.globalRating === 'TL'
      ? sc.globalRating
      : 'NONE';

  const nowIso = new Date().toISOString();
  await upsertByDocKey('scores', scoreDocKey, {
    scoreId: `${sc.prodiId}::${sc.studentId}::${sc.stationId}`,
    prodiId: sc.prodiId,
    studentId: normalizeDocKey(sc.studentId),
    studentNim: resolvedStudentNim,
    stationId: normalizeDocKey(sc.stationId),
    stationOrder: resolvedStationOrder,
    groupId: normalizeOptionalDocKey(sc.groupId),
    examinerId: normalizeOptionalDocKey(sc.examinerId),
    examinerName: trimStr(sc.examinerName, 180),
    examDate: resolvedExamDate,
    sessionNumber: resolvedSessionNumber,
    aspectScores: cleanAspectScores,
    totalPoints: clampNum(sc.totalPoints, 0, 100, 0),
    divisor: clampNum(sc.divisor, 1, 50, 12),
    finalScore: clampNum(sc.finalScore, 0, 100, 0),
    passedStation: Boolean(sc.passedStation),
    globalRating,
    globalScore: clampInt(sc.globalScore ?? 0, 0, 4, 0),
    quickTags: (Array.isArray(sc.quickTags) ? sc.quickTags : [])
      .map((t) => trimStr(t, 120))
      .filter(Boolean)
      .slice(0, 12),
    notes: trimStr(sc.notes, 5000),
    questionFeedback: trimStr(sc.questionFeedback, 5000),
    questionId: trimStr(sc.questionId || '', 160),
    questionVariant: trimStr(sc.questionVariant || '', 120),
    questionTitle: trimStr(sc.questionTitle || '', 300),
    validated: Boolean(sc.validated),
    validatedAt: sc.validated ? trimStr(sc.validatedAt || nowIso, 50) : '',
    updatedAt: trimStr(sc.updatedAt || nowIso, 50),
  });

  // Also mirror qualitative question evaluation into dedicated questionEvaluations collection
  const feedbackText = trimStr(sc.questionFeedback, 5000);
  const evalDocKey = normalizeDocKey(`score::${scoreDocKey}`);
  if (feedbackText) {
    try {
      await upsertByDocKey('questionEvaluations', evalDocKey, {
        evaluationId: evalDocKey,
        scoreId: `${sc.prodiId}::${sc.studentId}::${sc.stationId}`,
        prodiId: sc.prodiId,
        prodiName: sc.prodiId === 'trp' ? 'Prodi TRP' : 'Prodi Radiologi',
        stationId: normalizeOptionalDocKey(sc.stationId),
        stationOrder: resolvedStationOrder,
        stationName: `Stase ${resolvedStationOrder}`,
        questionId: trimStr(sc.questionId || '', 160),
        questionCode: trimStr(sc.questionVariant || '', 120),
        questionVariant: trimStr(sc.questionVariant || '', 120),
        questionTitle: trimStr(sc.questionTitle || '', 300),
        examDate: resolvedExamDate,
        sessionNumber: resolvedSessionNumber,
        groupId: normalizeOptionalDocKey(sc.groupId),
        examinerId: normalizeOptionalDocKey(sc.examinerId),
        examinerName: trimStr(sc.examinerName, 180),
        studentId: normalizeOptionalDocKey(sc.studentId),
        studentNim: resolvedStudentNim,
        studentName: '',
        feedback: feedbackText,
        notes: trimStr(sc.notes, 5000),
        updatedAt: trimStr(sc.updatedAt || nowIso, 50),
      });
    } catch {
      // Safe fallback if PocketBase hasn't migrated questionEvaluations collection yet
    }
  } else {
    try {
      await deleteByDocKey('questionEvaluations', evalDocKey);
    } catch {
      // Ignore if not present
    }
  }

  return scoreDocKey;
}

export async function upsertQuestionEvaluationToPocketBase(
  note: QuestionEvaluationNote
): Promise<string> {
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    throw new Error('Offline: catatan evaluasi soal tersimpan lokal.');
  }
  const docKey = normalizeDocKey(note.pbDocId || note.id);
  const nowIso = new Date().toISOString();
  await upsertByDocKey('questionEvaluations', docKey, {
    evaluationId: trimStr(note.id || docKey, 180),
    scoreId: trimStr(note.scoreId || '', 180),
    prodiId: note.prodiId,
    prodiName: trimStr(
      note.prodiName || (note.prodiId === 'trp' ? 'Prodi TRP' : 'Prodi Radiologi'),
      160
    ),
    stationId: normalizeOptionalDocKey(note.stationId),
    stationOrder: clampInt(note.stationOrder ?? 1, 1, 20, 1),
    stationName: trimStr(note.stationName || '', 180),
    questionId: trimStr(note.questionId || '', 160),
    questionCode: trimStr(note.questionCode || note.questionVariant || '', 120),
    questionVariant: trimStr(note.questionVariant || '', 120),
    questionTitle: trimStr(note.questionTitle || '', 300),
    examDate: isValidIsoDate(note.examDate) ? String(note.examDate).trim() : '',
    sessionNumber: clampInt(note.sessionNumber ?? 1, 0, 10, 1),
    groupId: normalizeOptionalDocKey(note.groupId),
    examinerId: normalizeOptionalDocKey(note.examinerId),
    examinerName: trimStr(note.examinerName || '', 180),
    studentId: normalizeOptionalDocKey(note.studentId),
    studentNim: trimStr(note.studentNim || '', 80),
    studentName: trimStr(note.studentName || '', 180),
    feedback: trimStr(note.feedback || '', 5000),
    notes: trimStr(note.notes || '', 5000),
    updatedAt: trimStr(note.updatedAt || nowIso, 50),
  });
  return docKey;
}

export async function deleteQuestionEvaluationFromPocketBase(
  docIdOrKey: string
): Promise<boolean> {
  try {
    return await deleteByDocKey('questionEvaluations', docIdOrKey);
  } catch {
    return false;
  }
}

export async function fetchQuestionEvaluationsFromPocketBase(params: {
  prodiId: ProdiId;
  examDate?: string;
  sessionNumber?: number;
}): Promise<QuestionEvaluationNote[]> {
  try {
    const clauses: string[] = [pb.filter('prodiId = {:prodiId}', { prodiId: params.prodiId })];
    if (params.examDate && isValidIsoDate(params.examDate)) {
      clauses.push(pb.filter('examDate = {:examDate}', { examDate: params.examDate.trim() }));
    }
    if (typeof params.sessionNumber === 'number' && params.sessionNumber >= 1) {
      clauses.push(
        pb.filter('sessionNumber = {:sessionNumber}', { sessionNumber: params.sessionNumber })
      );
    }
    const docs = await fetchCollectionList('questionEvaluations', clauses.join(' && '));
    return docs.map(mapQuestionEvaluationRow).filter((r) => r.feedback.trim().length > 0);
  } catch {
    return [];
  }
}

const groupScheduleWriteChains = new Map<string, Promise<void>>();

export async function saveGroupScheduleToPocketBase(
  group: {
    id: string;
    name: string;
    prodiId: ProdiId;
    examDate?: string;
    sessionNumber?: number;
    daySession?: string;
    capacity?: number;
  },
  _pbUser?: PbAuthUser | null
): Promise<void> {
  const groupKey = normalizeDocKey(group.id);
  const prevChain = groupScheduleWriteChains.get(groupKey) || Promise.resolve();

  const runWrite = async (): Promise<void> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      throw new Error('Offline: jadwal disimpan ke antrean lokal browser.');
    }

    const examDate = isValidIsoDate(group.examDate) ? String(group.examDate).trim() : '';
    const sessionNumber = clampInt(group.sessionNumber ?? 1, 1, 10, 1);
    const daySession = trimStr(
      group.daySession || formatExamScheduleLabel(examDate, sessionNumber),
      160
    );
    const groupName = nonEmptyStr(group.name, 140, 'Kelompok');
    const capacity = clampInt(group.capacity ?? 7, 1, 100, 7);
    const nowIso = new Date().toISOString();

    await Promise.all([
      upsertByDocKey('groupSchedules', groupKey, {
        groupId: groupKey,
        prodiId: group.prodiId,
        groupName,
        examDate,
        sessionNumber,
        daySession,
        updatedAt: nowIso,
      }),
      upsertByDocKey('groups', groupKey, {
        prodiId: group.prodiId,
        name: groupName,
        examDate,
        sessionNumber,
        daySession,
        capacity,
        updatedAt: nowIso,
      }),
    ]);
  };

  const nextChain = prevChain.catch(() => {}).then(runWrite);
  groupScheduleWriteChains.set(groupKey, nextChain);
  try {
    await nextChain;
  } finally {
    if (groupScheduleWriteChains.get(groupKey) === nextChain) {
      groupScheduleWriteChains.delete(groupKey);
    }
  }
}

export async function saveExaminerPlottingToPocketBase(
  prodiId: ProdiId,
  schedule: ExaminerPlottingSchedule,
  matchedGroupIds: string[],
  _pbUser?: PbAuthUser | null,
  slotAssignments?: Array<{ groupId: string; stationId: string }>
): Promise<void> {
  const schedKey = normalizeDocKey(schedule.id || `${prodiId}__${schedule.examinerId}`);
  const safeExaminerId = normalizeDocKey(schedule.examinerId);
  const safeStationId = normalizeOptionalDocKey(schedule.stationId);
  const nowIso = new Date().toISOString();

  await upsertByDocKey('examinerPlottingSchedules', schedKey, {
    prodiId,
    examinerId: safeExaminerId,
    examinerName: nonEmptyStr(schedule.examinerName, 180, 'Dosen Penguji'),
    stationId: safeStationId,
    stationOrder: clampInt(schedule.stationOrder, 1, 20, 1),
    stationName: nonEmptyStr(schedule.stationName, 200, 'Stase'),
    scheduleKeys: (Array.isArray(schedule.scheduleKeys) ? schedule.scheduleKeys : [])
      .map((k) => trimStr(k, 40))
      .filter(Boolean)
      .slice(0, 100),
    updatedAt: nowIso,
  });

  const normalizedAssignments =
    Array.isArray(slotAssignments) && slotAssignments.length > 0
      ? slotAssignments.map((a) => ({
          groupId: normalizeDocKey(a.groupId),
          stationId: normalizeDocKey(a.stationId || safeStationId),
        }))
      : matchedGroupIds.map((g) => ({
          groupId: normalizeDocKey(g),
          stationId: safeStationId,
        }));

  const targetPairSet = new Set(
    normalizedAssignments.map((a) => `${a.groupId}::${a.stationId}`)
  );

  const existingPlotting = await fetchCollectionList(
    'plotting',
    pb.filter('prodiId = {:prodiId}', { prodiId })
  );

  const tasks: Array<() => Promise<void>> = [];

  for (const rec of existingPlotting) {
    if (String(rec.examinerId || '') === safeExaminerId) {
      const pair = `${String(rec.groupId || '')}::${String(rec.stationId || '')}`;
      if (!targetPairSet.has(pair)) {
        tasks.push(async () => {
          await pb.collection('plotting').delete(rec.id, { requestKey: null });
          recordDatabaseWrite(1, 64);
        });
      }
    }
  }

  for (const { groupId: gid, stationId: slotStId } of normalizedAssignments) {
    const existingSlot = existingPlotting.find(
      (rec) => String(rec.groupId || '') === gid && String(rec.stationId || '') === slotStId
    );
    if (existingSlot) {
      if (String(existingSlot.examinerId || '') !== safeExaminerId) {
        tasks.push(async () => {
          await upsertByDocKey(
            'plotting',
            getLogicalKey(existingSlot),
            {
              prodiId,
              groupId: gid,
              stationId: slotStId,
              examinerId: safeExaminerId,
              updatedAt: nowIso,
            },
            existingSlot
          );
        });
      }
    } else {
      const pltKey = normalizeDocKey(`plt_${prodiId}_${gid}_${slotStId}`);
      tasks.push(async () => {
        await upsertByDocKey('plotting', pltKey, {
          prodiId,
          groupId: gid,
          stationId: slotStId,
          examinerId: safeExaminerId,
          updatedAt: nowIso,
        });
      });
    }
  }

  await runChunked(tasks, 8, (fn) => fn());
}

export async function saveSinglePlottingSlotToPocketBase(
  prodiId: ProdiId,
  groupId: string,
  stationId: string,
  examinerId: string,
  _pbUser?: PbAuthUser | null
): Promise<void> {
  const safeGid = normalizeDocKey(groupId);
  const safeSid = normalizeDocKey(stationId);
  const safeExId = examinerId ? normalizeDocKey(examinerId) : '';
  const nowIso = new Date().toISOString();

  const matches = await fetchCollectionList(
    'plotting',
    pb.filter('prodiId = {:prodiId} && groupId = {:groupId} && stationId = {:stationId}', {
      prodiId,
      groupId: safeGid,
      stationId: safeSid,
    })
  );

  if (!safeExId) {
    await runChunked(matches, 8, async (rec) => {
      await pb.collection('plotting').delete(rec.id, { requestKey: null });
      recordDatabaseWrite(1, 64);
    });
    return;
  }

  if (matches.length > 0) {
    const [first, ...dups] = matches;
    await upsertByDocKey(
      'plotting',
      getLogicalKey(first),
      {
        prodiId,
        groupId: safeGid,
        stationId: safeSid,
        examinerId: safeExId,
        updatedAt: nowIso,
      },
      first
    );
    await runChunked(dups, 8, async (rec) => {
      await pb.collection('plotting').delete(rec.id, { requestKey: null });
      recordDatabaseWrite(1, 64);
    });
  } else {
    const pltKey = normalizeDocKey(`plt_${prodiId}_${safeGid}_${safeSid}`);
    await upsertByDocKey('plotting', pltKey, {
      prodiId,
      groupId: safeGid,
      stationId: safeSid,
      examinerId: safeExId,
      updatedAt: nowIso,
    });
  }
}

const lastSyncedRuntimeTimerSig: Record<ProdiId, string> = {
  radiologi: '',
  trp: '',
};

function parseRuntimeTimerDoc(
  prodiId: ProdiId,
  d: RecordModel | Record<string, unknown>
): Partial<TimerState> & { activeGroupId?: string | null } {
  const phase = (d.phase || 'IDLE') as TimerState['phase'];
  const status = (
    d.status === 'IDLE' || d.status === 'RUNNING' || d.status === 'PAUSED' || d.status === 'FINISHED'
      ? d.status
      : deriveTimerStatus(phase)
  ) as TimerRunStatus;
  const rotation = clampInt(Number(d.rotation ?? d.currentRotation ?? 1), 1, 20, 1);
  const totalRotations = clampInt(
    Number(d.totalRotations || (prodiId === 'radiologi' ? 7 : 8)),
    1,
    20,
    prodiId === 'radiologi' ? 7 : 8
  );
  const readDuration = clampInt(Number(d.readDuration || 60), 10, 3600, 60);
  const examDuration = clampInt(Number(d.examDuration || 420), 30, 7200, 420);
  const transitionDuration = clampInt(Number(d.transitionDuration || 10), 5, 600, 10);
  const startedAt =
    typeof d.startedAt === 'number' && Number.isFinite(d.startedAt)
      ? Math.max(0, Math.min(9999999999999, Math.round(d.startedAt)))
      : 0;
  const phaseDurationSeconds =
    typeof d.phaseDurationSeconds === 'number' && Number.isFinite(d.phaseDurationSeconds)
      ? clampInt(d.phaseDurationSeconds, 0, 7200, 0)
      : derivePhaseDurationSeconds({ phase, readDuration, examDuration, transitionDuration });
  const remainingSecondsOnPause =
    typeof d.remainingSecondsOnPause === 'number' && Number.isFinite(d.remainingSecondsOnPause)
      ? clampInt(d.remainingSecondsOnPause, 0, 7200, 0)
      : clampInt(Number(d.remainingSeconds || 0), 0, 7200, 0);
  const remainingSeconds = computeLocalRemainingSeconds({
    phase,
    status,
    startedAt,
    remainingSecondsOnPause,
    remainingSeconds: remainingSecondsOnPause,
  });

  return {
    prodiId,
    status,
    phase,
    previousPhase: typeof d.previousPhase === 'string' && d.previousPhase
      ? (d.previousPhase as TimerState['previousPhase'])
      : undefined,
    rotation,
    currentRotation: rotation,
    totalRotations,
    startedAt,
    phaseDurationSeconds,
    remainingSecondsOnPause,
    remainingSeconds,
    readDuration,
    examDuration,
    transitionDuration,
    autoAdvanceRotation:
      typeof d.autoAdvanceRotation === 'boolean' ? d.autoAdvanceRotation : undefined,
    voiceAnnouncementMode:
      typeof d.voiceAnnouncementMode === 'string' && d.voiceAnnouncementMode
        ? (d.voiceAnnouncementMode as TimerState['voiceAnnouncementMode'])
        : undefined,
    voiceLanguage:
      d.voiceLanguage === 'en' || d.voiceLanguage === 'id' ? d.voiceLanguage : undefined,
    activeGroupId: d.activeGroupId ? String(d.activeGroupId) : null,
    pausedBy:
      d.pausedBy && typeof d.pausedBy === 'object'
        ? (d.pausedBy as PausedByInfo)
        : null,
    lastBellEvent:
      d.lastBellEvent && typeof d.lastBellEvent === 'object'
        ? (d.lastBellEvent as TimerState['lastBellEvent'])
        : null,
  };
}

export async function syncRuntimeTimerToPocketBase(
  prodiId: ProdiId,
  timer: TimerState,
  activeGroupId: string | null,
  _pbUser?: PbAuthUser | null
): Promise<void> {
  const status: TimerRunStatus = timer.status ?? deriveTimerStatus(timer.phase);
  const rotation = clampInt(timer.rotation ?? timer.currentRotation, 1, 20, 1);
  const totalRotations = clampInt(
    timer.totalRotations,
    1,
    20,
    prodiId === 'radiologi' ? 7 : 8
  );
  const readDuration = clampInt(timer.readDuration, 10, 3600, 60);
  const examDuration = clampInt(timer.examDuration, 30, 7200, 420);
  const transitionDuration = clampInt(timer.transitionDuration, 5, 600, 10);
  const phaseDurationSeconds = clampInt(
    timer.phaseDurationSeconds ??
      derivePhaseDurationSeconds({
        phase: timer.phase,
        readDuration,
        examDuration,
        transitionDuration,
      }),
    0,
    7200,
    0
  );
  const remainingSecondsOnPause =
    status === 'FINISHED'
      ? 0
      : clampInt(timer.remainingSecondsOnPause ?? timer.remainingSeconds, 0, 7200, 0);
  const startedAt =
    status === 'RUNNING'
      ? Math.max(
          1,
          Math.min(
            9999999999999,
            Math.round(
              typeof timer.startedAt === 'number' && timer.startedAt > 0
                ? timer.startedAt
                : Date.now()
            )
          )
        )
      : 0;
  const safeActiveGroupId = normalizeOptionalDocKey(activeGroupId);

  const eventSig = [
    status,
    timer.phase,
    rotation,
    totalRotations,
    startedAt,
    phaseDurationSeconds,
    remainingSecondsOnPause,
    readDuration,
    examDuration,
    transitionDuration,
    safeActiveGroupId,
  ].join('|');

  if (lastSyncedRuntimeTimerSig[prodiId] === eventSig) {
    return;
  }

  lastSyncedRuntimeTimerSig[prodiId] = eventSig;
  try {
    await upsertByDocKey('runtimeTimers', prodiId, {
      prodiId,
      status,
      phase: timer.phase,
      previousPhase: timer.previousPhase ?? '',
      rotation,
      currentRotation: rotation,
      totalRotations,
      readDuration,
      examDuration,
      transitionDuration,
      autoAdvanceRotation: timer.autoAdvanceRotation ?? true,
      voiceAnnouncementMode: timer.voiceAnnouncementMode ?? 'off',
      voiceLanguage: timer.voiceLanguage ?? 'id',
      startedAt,
      phaseDurationSeconds,
      remainingSecondsOnPause,
      remainingSeconds: remainingSecondsOnPause,
      activeGroupId: safeActiveGroupId,
      pausedBy: timer.pausedBy ?? null,
      lastBellEvent: timer.lastBellEvent ?? null,
      lastUpdatedAt: timer.lastUpdatedAt ?? Date.now(),
      updatedAt: new Date().toISOString(),
    });
  } catch (err) {
    lastSyncedRuntimeTimerSig[prodiId] = '';
    const status = err instanceof ClientResponseError ? err.status : 0;
    if (status === 404 || status === 0 || err instanceof ClientResponseError) {
      return;
    }
  }
}

export async function loadRuntimeTimersFromPocketBase(): Promise<
  Partial<Record<ProdiId, Partial<TimerState> & { activeGroupId?: string | null }>>
> {
  const out: Partial<Record<ProdiId, Partial<TimerState> & { activeGroupId?: string | null }>> = {};
  try {
    const records = await fetchCollectionList('runtimeTimers');
    for (const rec of records) {
      const pid = (rec.prodiId === 'trp' || getLogicalKey(rec) === 'trp')
        ? 'trp'
        : (rec.prodiId === 'radiologi' || getLogicalKey(rec) === 'radiologi')
          ? 'radiologi'
          : null;
      if (pid) {
        out[pid] = parseRuntimeTimerDoc(pid, rec);
      }
    }
  } catch {
    // Non-fatal fallback
  }
  return out;
}

export function subscribeRuntimeTimersFromPocketBase(
  onTimerChange: (
    prodiId: ProdiId,
    timer: Partial<TimerState> & { activeGroupId?: string | null }
  ) => void
): () => void {
  return createSafeRealtimeSub('runtimeTimers', (ev) => {
    if (ev.action === 'delete') return;
    const rec = ev.record;
    const pid =
      rec.prodiId === 'trp' || getLogicalKey(rec) === 'trp'
        ? 'trp'
        : rec.prodiId === 'radiologi' || getLogicalKey(rec) === 'radiologi'
          ? 'radiologi'
          : null;
    if (!pid) return;
    onTimerChange(pid, parseRuntimeTimerDoc(pid, rec));
  });
}

function mapPauseLogRow(rec: RecordModel): PauseIncidentLog {
  let rawReplies: unknown[] = [];
  if (Array.isArray(rec.replies)) {
    rawReplies = rec.replies;
  } else if (typeof rec.replies === 'string' && rec.replies.trim()) {
    try {
      const parsed = JSON.parse(rec.replies);
      if (Array.isArray(parsed)) rawReplies = parsed;
    } catch {
      rawReplies = [];
    }
  }

  const replies: PauseLogReply[] = rawReplies
    .filter((r): r is Record<string, unknown> => Boolean(r && typeof r === 'object'))
    .map<PauseLogReply>((r) => ({
      id: trimStr(r.id, 120) || `rep-${Date.now()}`,
      senderRole: r.senderRole === 'examiner' ? 'examiner' : 'admin',
      senderName: trimStr(r.senderName, 160) || 'KOC',
      message: trimStr(r.message, 1000),
      createdAt: trimStr(r.createdAt, 50) || new Date().toISOString(),
    }))
    .filter((r) => Boolean(r.message));

  return {
    id: getLogicalKey(rec),
    prodiId: rec.prodiId === 'trp' ? 'trp' : 'radiologi',
    prodiName: trimStr(rec.prodiName, 160),
    stationId: trimStr(rec.stationId, 120),
    stationOrder: clampInt(rec.stationOrder, 0, 20, 0),
    stationName: trimStr(rec.stationName, 200) || 'Stase',
    groupId: trimStr(rec.groupId, 160),
    groupName: trimStr(rec.groupName, 160) || '-',
    examinerId: trimStr(rec.examinerId, 160),
    examinerName: trimStr(rec.examinerName, 180) || 'Dosen Penguji',
    reason: trimStr(rec.reason, 1000),
    pausedAt: trimStr(rec.pausedAt, 50) || new Date().toISOString(),
    status: rec.status === 'RESOLVED' ? 'RESOLVED' : 'ACTIVE',
    kocReply: trimStr(rec.kocReply, 1000) || undefined,
    kocReplyBy: trimStr(rec.kocReplyBy, 160) || undefined,
    kocRepliedAt: trimStr(rec.kocRepliedAt, 50) || null,
    replies,
    resolvedAt: trimStr(rec.resolvedAt, 50) || null,
    resolvedBy: trimStr(rec.resolvedBy, 160) || null,
    updatedAt: trimStr(rec.updatedAt, 50) || trimStr(rec.pausedAt, 50) || new Date().toISOString(),
  };
}

export async function upsertPauseLogToPocketBase(log: PauseIncidentLog): Promise<void> {
  const docKey = normalizeDocKey(log.id);
  try {
    await upsertByDocKey('pauseLogs', docKey, {
      prodiId: log.prodiId,
      prodiName: trimStr(log.prodiName, 160),
      stationId: trimStr(log.stationId, 120),
      stationOrder: clampInt(log.stationOrder, 0, 20, 0),
      stationName: trimStr(log.stationName, 200),
      groupId: trimStr(log.groupId, 160),
      groupName: trimStr(log.groupName, 160),
      examinerId: trimStr(log.examinerId, 160),
      examinerName: trimStr(log.examinerName, 180),
      reason: trimStr(log.reason, 1000),
      pausedAt: trimStr(log.pausedAt, 50),
      status: log.status === 'RESOLVED' ? 'RESOLVED' : 'ACTIVE',
      kocReply: trimStr(log.kocReply, 1000),
      kocReplyBy: trimStr(log.kocReplyBy, 160),
      kocRepliedAt: trimStr(log.kocRepliedAt, 50),
      replies: Array.isArray(log.replies) ? log.replies.slice(-30) : [],
      resolvedAt: trimStr(log.resolvedAt, 50),
      resolvedBy: trimStr(log.resolvedBy, 160),
      updatedAt: trimStr(log.updatedAt || new Date().toISOString(), 50),
    });
  } catch {
    // Non-fatal if PocketBase offline or pauseLogs collection not yet imported
  }
}

export async function loadPauseLogsFromPocketBase(): Promise<PauseIncidentLog[]> {
  try {
    const records = await fetchCollectionList('pauseLogs');
    return records
      .map(mapPauseLogRow)
      .sort((a, b) => (b.pausedAt || '').localeCompare(a.pausedAt || ''))
      .slice(0, 100);
  } catch {
    return [];
  }
}

export function subscribePauseLogsFromPocketBase(params: {
  prodiId?: ProdiId;
  onLogs: (logs: PauseIncidentLog[]) => void;
}): () => void {
  const { prodiId, onLogs } = params;
  let disposed = false;
  const byRecordId = new Map<string, RecordModel>();

  const emit = () => {
    if (disposed) return;
    const list = Array.from(byRecordId.values())
      .map(mapPauseLogRow)
      .filter((log) => !prodiId || log.prodiId === prodiId)
      .sort((a, b) => (b.pausedAt || '').localeCompare(a.pausedAt || ''))
      .slice(0, 100);
    onLogs(list);
  };

  fetchCollectionList('pauseLogs')
    .then((rows) => {
      if (disposed) return;
      rows.forEach((r) => byRecordId.set(r.id, r));
      emit();
    })
    .catch(() => {});

  const unsub = createSafeRealtimeSub('pauseLogs', (ev) => {
    if (ev.action === 'delete') {
      byRecordId.delete(ev.record.id);
    } else {
      byRecordId.set(ev.record.id, ev.record);
    }
    emit();
  });

  return () => {
    disposed = true;
    unsub();
  };
}

export function subscribeExaminerActiveScopeFromPocketBase(params: {
  prodiId: ProdiId;
  examDate?: string;
  sessionNumber?: number;
  stationId?: string;
  onScores?: (scores: ScoreRecord[]) => void;
  onStudents?: (students: Student[]) => void;
}): () => void {
  const { prodiId, examDate, sessionNumber, stationId, onScores, onStudents } = params;
  const todayIso = getTodayIsoDate();
  const requestedDate = isValidIsoDate(examDate) ? String(examDate).trim() : '';
  const effectiveDate = requestedDate && requestedDate >= todayIso ? requestedDate : todayIso;
  const cleanSession =
    typeof sessionNumber === 'number' && sessionNumber >= 1 && sessionNumber <= 10
      ? Math.round(sessionNumber)
      : 0;

  let disposed = false;
  const unsubs: Array<() => void> = [];

  if (onStudents) {
    const studentsByRecordId = new Map<string, RecordModel>();
    const emitStudents = () => {
      if (disposed) return;
      const parsed = Array.from(studentsByRecordId.values())
        .map(mapStudentRecord)
        .filter(
          (stu) =>
            stu.prodiId === prodiId && matchesExamSchedule(stu, effectiveDate, cleanSession)
        );
      onStudents(parsed);
    };

    const studentFilter =
      cleanSession > 0
        ? pb.filter(
            'prodiId = {:prodiId} && examDate = {:examDate} && sessionNumber = {:sessionNumber}',
            { prodiId, examDate: effectiveDate, sessionNumber: cleanSession }
          )
        : pb.filter('prodiId = {:prodiId} && examDate = {:examDate}', {
            prodiId,
            examDate: effectiveDate,
          });

    fetchCollectionList('students', studentFilter)
      .then((rows) => {
        if (disposed) return;
        rows.forEach((r) => studentsByRecordId.set(r.id, r));
        emitStudents();
      })
      .catch(() => {});

    unsubs.push(
      createSafeRealtimeSub('students', (ev) => {
        if (ev.action === 'delete') {
          studentsByRecordId.delete(ev.record.id);
        } else {
          const mapped = mapStudentRecord(ev.record);
          if (
            mapped.prodiId === prodiId &&
            matchesExamSchedule(mapped, effectiveDate, cleanSession)
          ) {
            studentsByRecordId.set(ev.record.id, ev.record);
          } else {
            studentsByRecordId.delete(ev.record.id);
          }
        }
        emitStudents();
      })
    );
  }

  if (onScores) {
    const scoresByRecordId = new Map<string, RecordModel>();
    const matchesScoreScope = (sc: ScoreRecord) => {
      if (sc.prodiId !== prodiId) return false;
      if (stationId && sc.stationId !== stationId) return false;
      if (sc.examDate && sc.examDate !== effectiveDate) return false;
      if (cleanSession > 0 && sc.sessionNumber && sc.sessionNumber !== cleanSession) {
        return false;
      }
      return true;
    };

    const emitScores = () => {
      if (disposed) return;
      const parsed = Array.from(scoresByRecordId.values())
        .map(mapScoreRow)
        .filter(matchesScoreScope);
      onScores(parsed);
    };

    const scoreFilter = stationId
      ? cleanSession > 0
        ? pb.filter(
            'prodiId = {:prodiId} && examDate = {:examDate} && stationId = {:stationId} && sessionNumber = {:sessionNumber}',
            { prodiId, examDate: effectiveDate, stationId, sessionNumber: cleanSession }
          )
        : pb.filter(
            'prodiId = {:prodiId} && examDate = {:examDate} && stationId = {:stationId}',
            { prodiId, examDate: effectiveDate, stationId }
          )
      : cleanSession > 0
        ? pb.filter(
            'prodiId = {:prodiId} && examDate = {:examDate} && sessionNumber = {:sessionNumber}',
            { prodiId, examDate: effectiveDate, sessionNumber: cleanSession }
          )
        : pb.filter('prodiId = {:prodiId} && examDate = {:examDate}', {
            prodiId,
            examDate: effectiveDate,
          });

    fetchCollectionList('scores', scoreFilter)
      .then((rows) => {
        if (disposed) return;
        rows.forEach((r) => scoresByRecordId.set(r.id, r));
        emitScores();
      })
      .catch(() => {});

    unsubs.push(
      createSafeRealtimeSub('scores', (ev) => {
        if (ev.action === 'delete') {
          scoresByRecordId.delete(ev.record.id);
        } else {
          const mapped = mapScoreRow(ev.record);
          if (matchesScoreScope(mapped)) {
            scoresByRecordId.set(ev.record.id, ev.record);
          } else {
            scoresByRecordId.delete(ev.record.id);
          }
        }
        emitScores();
      })
    );
  }

  return () => {
    disposed = true;
    unsubs.forEach((u) => {
      try {
        u();
      } catch {
        // ignore
      }
    });
  };
}

export function subscribeKocFilteredScoresFromPocketBase(params: {
  prodiId: ProdiId;
  examDate?: string;
  sessionNumber?: number;
  onScores: (scores: ScoreRecord[]) => void;
}): () => void {
  const { prodiId, examDate, sessionNumber, onScores } = params;
  const todayIso = getTodayIsoDate();
  const requestedDate = isValidIsoDate(examDate) ? String(examDate).trim() : '';
  const effectiveDate = requestedDate && requestedDate >= todayIso ? requestedDate : todayIso;
  const cleanSession =
    typeof sessionNumber === 'number' && sessionNumber >= 1 && sessionNumber <= 10
      ? Math.round(sessionNumber)
      : 0;

  let disposed = false;
  const scoresByRecordId = new Map<string, RecordModel>();

  const matchesScope = (sc: ScoreRecord) => {
    if (sc.prodiId !== prodiId) return false;
    if (sc.examDate && sc.examDate !== effectiveDate) return false;
    if (cleanSession > 0 && sc.sessionNumber && sc.sessionNumber !== cleanSession) {
      return false;
    }
    return true;
  };

  const emitScores = () => {
    if (disposed) return;
    const parsed = Array.from(scoresByRecordId.values())
      .map(mapScoreRow)
      .filter(matchesScope);
    onScores(parsed);
  };

  const scoreFilter =
    cleanSession > 0
      ? pb.filter(
          'prodiId = {:prodiId} && examDate = {:examDate} && sessionNumber = {:sessionNumber}',
          { prodiId, examDate: effectiveDate, sessionNumber: cleanSession }
        )
      : pb.filter('prodiId = {:prodiId} && examDate = {:examDate}', {
          prodiId,
          examDate: effectiveDate,
        });

  fetchCollectionList('scores', scoreFilter)
    .then((rows) => {
      if (disposed) return;
      rows.forEach((r) => scoresByRecordId.set(r.id, r));
      emitScores();
    })
    .catch(() => {});

  const unsub = createSafeRealtimeSub('scores', (ev) => {
    if (ev.action === 'delete') {
      scoresByRecordId.delete(ev.record.id);
    } else {
      const mapped = mapScoreRow(ev.record);
      if (matchesScope(mapped)) {
        scoresByRecordId.set(ev.record.id, ev.record);
      } else {
        scoresByRecordId.delete(ev.record.id);
      }
    }
    emitScores();
  });

  return () => {
    disposed = true;
    unsub();
  };
}

export async function fetchFilteredScoresOnceFromPocketBase(params: {
  prodiId: ProdiId;
  examDate?: string;
  sessionNumber?: number;
  preferCache?: boolean;
}): Promise<{ scores: ScoreRecord[]; fromCache: boolean }> {
  const { prodiId, examDate, sessionNumber } = params;
  const cleanDate = isValidIsoDate(examDate) ? String(examDate).trim() : '';
  const cleanSession =
    typeof sessionNumber === 'number' && sessionNumber >= 1 && sessionNumber <= 10
      ? Math.round(sessionNumber)
      : 0;

  let filter = pb.filter('prodiId = {:prodiId}', { prodiId });
  if (cleanDate && cleanSession > 0) {
    filter = pb.filter(
      'prodiId = {:prodiId} && examDate = {:examDate} && sessionNumber = {:sessionNumber}',
      { prodiId, examDate: cleanDate, sessionNumber: cleanSession }
    );
  } else if (cleanDate) {
    filter = pb.filter('prodiId = {:prodiId} && examDate = {:examDate}', {
      prodiId,
      examDate: cleanDate,
    });
  } else if (cleanSession > 0) {
    filter = pb.filter('prodiId = {:prodiId} && sessionNumber = {:sessionNumber}', {
      prodiId,
      sessionNumber: cleanSession,
    });
  }

  try {
    const records = await fetchCollectionList('scores', filter);
    const parsed = records.map(mapScoreRow).filter((sc) => {
      if (sc.prodiId !== prodiId) return false;
      if (cleanDate && sc.examDate && sc.examDate !== cleanDate) return false;
      if (cleanSession > 0 && sc.sessionNumber && sc.sessionNumber !== cleanSession) return false;
      return true;
    });
    return { scores: parsed, fromCache: false };
  } catch {
    return { scores: [], fromCache: true };
  }
}

export function buildScorePbDocIds(
  sc: ScoreRecord,
  student?: Student,
  group?: Group,
  prodiConfig?: ProdiConfig
): string[] {
  const ids = new Set<string>();
  if (sc.pbDocId) {
    ids.add(normalizeDocKey(sc.pbDocId));
  }
  if (sc.id) {
    ids.add(normalizeDocKey(sc.id));
  }

  const stationOrder =
    sc.stationOrder ??
    prodiConfig?.stations.find((s) => s.id === sc.stationId)?.order ??
    1;
  const examDate =
    sc.examDate ||
    (student ? getItemExamDate(student, '') : '') ||
    (group ? getItemExamDate(group, '') : '') ||
    prodiConfig?.examDate ||
    '';
  const sessionNumber =
    sc.sessionNumber ??
    (student
      ? getItemSessionNumber(student, group ? getItemSessionNumber(group, 1) : 1)
      : group
        ? getItemSessionNumber(group, 1)
        : 1);
  const nim = sc.studentNim || student?.nim || '';

  const deterministicId = normalizeDocKey(
    buildDeterministicScoreDocId({
      prodiId: sc.prodiId,
      examDate,
      sessionNumber,
      nim,
      studentId: sc.studentId,
      stationOrder,
      stationId: sc.stationId,
    })
  );
  ids.add(deterministicId);
  ids.add(normalizeDocKey(`${sc.prodiId}_${sc.studentId}_${sc.stationId}`));

  return Array.from(ids).filter(Boolean);
}

async function batchHardDeleteInPocketBase(
  targets: Array<[string, string]>
): Promise<HardDeleteResult> {
  const uniqueTargets = new Map<string, [string, string]>();
  for (const [col, key] of targets) {
    if (!col || !key) continue;
    uniqueTargets.set(`${col}::${key}`, [col, key]);
  }
  const all = Array.from(uniqueTargets.values());
  if (all.length === 0) {
    return { ok: true, deletedCount: 0, batchCount: 0 };
  }

  let deletedCount = 0;
  let lastError: string | undefined;

  await runChunked(all, 8, async ([col, key]) => {
    try {
      const removed = await deleteByDocKey(col, key);
      if (removed) deletedCount += 1;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  });

  return {
    ok: !lastError || deletedCount > 0,
    deletedCount,
    batchCount: 1,
    error: lastError,
  };
}

export async function hardDeleteQuestionInPocketBase(
  questionId: string
): Promise<HardDeleteResult> {
  return batchHardDeleteInPocketBase([['questions', questionId]]);
}

export async function batchHardDeleteQuestionsInPocketBase(
  questionIds: string[]
): Promise<HardDeleteResult> {
  const targets = questionIds
    .filter(Boolean)
    .map((id): [string, string] => ['questions', id]);
  return batchHardDeleteInPocketBase(targets);
}

export async function hardDeleteStationInPocketBase(
  _prodiId: ProdiId,
  stationId: string
): Promise<HardDeleteResult> {
  return batchHardDeleteInPocketBase([['stations', stationId]]);
}

export async function hardDeleteScoresInPocketBase(params: {
  scores: ScoreRecord[];
  notificationIds?: string[];
  students?: Student[];
  groups?: Group[];
  prodiConfig?: ProdiConfig;
}): Promise<HardDeleteResult> {
  const studentMap = new Map((params.students || []).map((s) => [s.id, s]));
  const groupMap = new Map((params.groups || []).map((g) => [g.id, g]));
  const targets: Array<[string, string]> = [];

  for (const sc of params.scores) {
    const docIds = buildScorePbDocIds(
      sc,
      studentMap.get(sc.studentId),
      groupMap.get(sc.groupId),
      params.prodiConfig
    );
    for (const docId of docIds) {
      targets.push(['scores', docId]);
    }
  }
  for (const notifId of params.notificationIds || []) {
    if (notifId) targets.push(['notifications', notifId]);
  }

  return batchHardDeleteInPocketBase(targets);
}

export async function clearScoreFeedbackInPocketBase(params: {
  score: ScoreRecord;
  student?: Student;
  group?: Group;
  prodiConfig?: ProdiConfig;
}): Promise<HardDeleteResult> {
  const docIds = buildScorePbDocIds(
    params.score,
    params.student,
    params.group,
    params.prodiConfig
  );
  let updated = 0;
  let lastError: string | undefined;
  for (const docId of docIds) {
    try {
      const found = await pb
        .collection('scores')
        .getFirstListItem(pb.filter('docKey = {:docKey}', { docKey: docId }), {
          requestKey: null,
        })
        .catch(() => null);
      if (!found) continue;
      await pb.collection('scores').update(
        found.id,
        {
          questionFeedback: '',
          updatedAt: new Date().toISOString(),
        },
        { requestKey: null }
      );
      updated += 1;
      recordDatabaseWrite(1, 64);
      // Also remove mirrored record in questionEvaluations if present
      await deleteByDocKey('questionEvaluations', `score::${docId}`).catch(() => false);
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }
  return {
    ok: updated > 0 || !lastError,
    deletedCount: updated,
    batchCount: updated > 0 ? 1 : 0,
    error: lastError,
  };
}

export async function batchHardDeleteSessionCleanupInPocketBase(params: {
  prodiId: ProdiId;
  groupIds?: string[];
  studentIds?: string[];
  plottingIds?: string[];
  plottingEntries?: PlottingAssignment[];
  scores?: ScoreRecord[];
  notificationIds?: string[];
  students?: Student[];
  groups?: Group[];
  prodiConfig?: ProdiConfig;
}): Promise<HardDeleteResult> {
  const studentMap = new Map((params.students || []).map((s) => [s.id, s]));
  const groupMap = new Map((params.groups || []).map((g) => [g.id, g]));
  const targets: Array<[string, string]> = [];

  for (const gid of params.groupIds || []) {
    if (!gid) continue;
    targets.push(['groups', gid]);
    targets.push(['groupSchedules', gid]);
  }
  for (const sid of params.studentIds || []) {
    if (!sid) continue;
    targets.push(['students', sid]);
  }
  for (const pid of params.plottingIds || []) {
    if (!pid) continue;
    targets.push(['plotting', pid]);
  }
  for (const plt of params.plottingEntries || []) {
    if (plt.id) targets.push(['plotting', plt.id]);
    targets.push(['plotting', `plt_${plt.prodiId}_${plt.groupId}_${plt.stationId}`]);
  }
  for (const sc of params.scores || []) {
    const docIds = buildScorePbDocIds(
      sc,
      studentMap.get(sc.studentId),
      groupMap.get(sc.groupId),
      params.prodiConfig
    );
    for (const docId of docIds) {
      targets.push(['scores', docId]);
    }
  }
  for (const nid of params.notificationIds || []) {
    if (!nid) continue;
    targets.push(['notifications', nid]);
  }

  return batchHardDeleteInPocketBase(targets);
}

export async function hardDeleteExaminerCascadeInPocketBase(params: {
  examinerId: string;
  plottingIds?: string[];
  plottingEntries?: PlottingAssignment[];
  scheduleIds?: string[];
}): Promise<HardDeleteResult> {
  const targets: Array<[string, string]> = [
    ['examiners', params.examinerId],
    ['examinerPlottingSchedules', `radiologi__${params.examinerId}`],
    ['examinerPlottingSchedules', `trp__${params.examinerId}`],
  ];
  for (const sid of params.scheduleIds || []) {
    if (sid) targets.push(['examinerPlottingSchedules', sid]);
  }
  for (const pid of params.plottingIds || []) {
    if (pid) targets.push(['plotting', pid]);
  }
  for (const plt of params.plottingEntries || []) {
    if (plt.id) targets.push(['plotting', plt.id]);
    targets.push(['plotting', `plt_${plt.prodiId}_${plt.groupId}_${plt.stationId}`]);
  }
  return batchHardDeleteInPocketBase(targets);
}

export async function hardDeleteExaminerPlottingInPocketBase(params: {
  prodiId: ProdiId;
  examinerId: string;
  plottingIds?: string[];
  plottingEntries?: PlottingAssignment[];
  scheduleIds?: string[];
}): Promise<HardDeleteResult> {
  const targets: Array<[string, string]> = [
    ['examinerPlottingSchedules', `${params.prodiId}__${params.examinerId}`],
  ];
  for (const sid of params.scheduleIds || []) {
    if (sid) targets.push(['examinerPlottingSchedules', sid]);
  }
  for (const pid of params.plottingIds || []) {
    if (pid) targets.push(['plotting', pid]);
  }
  for (const plt of params.plottingEntries || []) {
    if (plt.id) targets.push(['plotting', plt.id]);
    targets.push(['plotting', `plt_${plt.prodiId}_${plt.groupId}_${plt.stationId}`]);
  }
  return batchHardDeleteInPocketBase(targets);
}

export async function hardDeletePlottingSlotInPocketBase(params: {
  prodiId: ProdiId;
  groupId: string;
  stationId: string;
  plottingIds?: string[];
}): Promise<HardDeleteResult> {
  const targets: Array<[string, string]> = [
    ['plotting', `plt_${params.prodiId}_${params.groupId}_${params.stationId}`],
  ];
  for (const pid of params.plottingIds || []) {
    if (pid) targets.push(['plotting', pid]);
  }
  return batchHardDeleteInPocketBase(targets);
}

export async function batchSaveGroupsAndStudentsToPocketBase(params: {
  groups: Group[];
  students: Student[];
}): Promise<BatchSaveResult> {
  const nowIso = new Date().toISOString();
  const tasks: Array<() => Promise<void>> = [];
  let written = 0;
  let failed = 0;

  for (const g of params.groups || []) {
    const groupKey = normalizeDocKey(g.id);
    const examDate = getItemExamDate(g, '');
    const sessionNumber = getItemSessionNumber(g, 1);
    const daySession = trimStr(
      g.daySession || formatExamScheduleLabel(examDate, sessionNumber),
      160
    );
    const name = nonEmptyStr(g.name, 140, 'Kelompok');

    tasks.push(async () => {
      try {
        await upsertByDocKey('groups', groupKey, {
          prodiId: g.prodiId,
          name,
          daySession,
          examDate,
          sessionNumber,
          capacity: clampInt(g.capacity, 1, 100, 7),
          createdAt: trimStr(g.createdAt || nowIso, 50),
          updatedAt: nowIso,
        });
        written += 1;
      } catch {
        failed += 1;
      }
    });

    tasks.push(async () => {
      try {
        await upsertByDocKey('groupSchedules', groupKey, {
          groupId: groupKey,
          prodiId: g.prodiId,
          groupName: name,
          examDate,
          sessionNumber,
          daySession,
          updatedAt: nowIso,
        });
        written += 1;
      } catch {
        failed += 1;
      }
    });
  }

  for (const st of params.students || []) {
    const stuKey = normalizeDocKey(st.id);
    const groupId = normalizeDocKey(st.groupId);
    const examDate = getItemExamDate(st, '');
    const sessionNumber = getItemSessionNumber(st, 1);
    const daySession = trimStr(
      st.daySession || formatExamScheduleLabel(examDate, sessionNumber),
      160
    );

    tasks.push(async () => {
      try {
        await upsertByDocKey('students', stuKey, {
          prodiId: st.prodiId,
          nim: nonEmptyStr(st.nim, 80, stuKey),
          name: nonEmptyStr(st.name, 180, 'Peserta'),
          kelas: trimStr(st.kelas || '', 80),
          daySession,
          examDate,
          sessionNumber,
          groupId,
          orderInGroup: clampInt(st.orderInGroup, 1, 200, 1),
          attendanceStatus: parseAttendanceStatus(st.attendanceStatus),
          attendanceNote: trimStr(st.attendanceNote || '', 300),
          replacedFromNim: trimStr(st.replacedFromNim || '', 80),
          replacedFromName: trimStr(st.replacedFromName || '', 180),
          replacementReason: trimStr(st.replacementReason || '', 300),
          createdAt: trimStr(st.createdAt || nowIso, 50),
          updatedAt: nowIso,
        });
        written += 1;
      } catch {
        failed += 1;
      }
    });
  }

  await runChunked(tasks, 8, (fn) => fn());

  return {
    written,
    deleted: 0,
    batches: tasks.length > 0 ? Math.ceil(tasks.length / 8) : 0,
    failed,
  };
}

export async function batchSaveExaminersAndPlottingToPocketBase(params: {
  createdExaminers?: Array<{ id: string; name: string; username: string }>;
  updatedExaminers?: Array<{ id: string; name: string; username: string }>;
  schedules?: ExaminerPlottingSchedule[];
  plottingEntries?: PlottingAssignment[];
  deletedPlottingIds?: string[];
}): Promise<BatchSaveResult> {
  const nowIso = new Date().toISOString();
  const tasks: Array<() => Promise<void>> = [];
  let written = 0;
  let deleted = 0;
  let failed = 0;

  for (const ex of params.createdExaminers || []) {
    const exKey = normalizeDocKey(ex.id);
    tasks.push(async () => {
      try {
        await upsertByDocKey('examiners', exKey, {
          name: nonEmptyStr(ex.name, 180, 'Dosen Penguji'),
          username: nonEmptyStr(ex.username, 120, exKey),
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        written += 1;
      } catch {
        failed += 1;
      }
    });
  }

  for (const ex of params.updatedExaminers || []) {
    const exKey = normalizeDocKey(ex.id);
    tasks.push(async () => {
      try {
        await upsertByDocKey('examiners', exKey, {
          name: nonEmptyStr(ex.name, 180, 'Dosen Penguji'),
          username: nonEmptyStr(ex.username, 120, exKey),
          updatedAt: nowIso,
        });
        written += 1;
      } catch {
        failed += 1;
      }
    });
  }

  for (const sched of params.schedules || []) {
    const schedKey = normalizeDocKey(sched.id || `${sched.prodiId}__${sched.examinerId}`);
    tasks.push(async () => {
      try {
        await upsertByDocKey('examinerPlottingSchedules', schedKey, {
          prodiId: sched.prodiId,
          examinerId: normalizeDocKey(sched.examinerId),
          examinerName: nonEmptyStr(sched.examinerName, 180, 'Dosen Penguji'),
          stationId: normalizeOptionalDocKey(sched.stationId),
          stationOrder: clampInt(sched.stationOrder, 1, 20, 1),
          stationName: nonEmptyStr(sched.stationName, 200, 'Stase'),
          scheduleKeys: (Array.isArray(sched.scheduleKeys) ? sched.scheduleKeys : [])
            .map((k) => trimStr(k, 40))
            .filter(Boolean)
            .slice(0, 100),
          updatedAt: nowIso,
        });
        written += 1;
      } catch {
        failed += 1;
      }
    });
  }

  for (const oldPltId of params.deletedPlottingIds || []) {
    if (!oldPltId) continue;
    tasks.push(async () => {
      try {
        const removed = await deleteByDocKey('plotting', oldPltId);
        if (removed) deleted += 1;
      } catch {
        failed += 1;
      }
    });
  }

  for (const plt of params.plottingEntries || []) {
    const pltKey = normalizeDocKey(plt.id);
    tasks.push(async () => {
      try {
        await upsertByDocKey('plotting', pltKey, {
          prodiId: plt.prodiId,
          groupId: normalizeDocKey(plt.groupId),
          stationId: normalizeDocKey(plt.stationId),
          examinerId: normalizeDocKey(plt.examinerId),
          updatedAt: nowIso,
        });
        written += 1;
      } catch {
        failed += 1;
      }
    });
  }

  await runChunked(tasks, 8, (fn) => fn());

  return {
    written,
    deleted,
    batches: tasks.length > 0 ? Math.ceil(tasks.length / 8) : 0,
    failed,
  };
}

export async function saveStationLiveExaminerToPocketBase(
  prodiId: ProdiId,
  station: StationConfig,
  _activeQuestionId?: string | null,
  _pbUser?: PbAuthUser | null
): Promise<void> {
  const stationKey = normalizeDocKey(station.id);
  const nowIso = new Date().toISOString();
  await upsertByDocKey('stations', stationKey, {
    prodiId,
    stationId: stationKey,
    order: clampInt(station.order, 1, 20, 1),
    name: nonEmptyStr(station.name, 200, `Stase ${station.order}`),
    activeAspects: normalizeAspects(station.activeAspects),
    syncedFromQuestionId: normalizeOptionalDocKey(station.syncedFromQuestionId),
    syncedQuestionLabel: trimStr(station.syncedQuestionLabel, 160),
    detectedExamTitle: trimStr(station.detectedExamTitle, 200),
    manuallyOverridden: Boolean(station.manuallyOverridden),
    liveExaminerId: normalizeOptionalDocKey(station.liveExaminerId),
    liveExaminerName: trimStr(station.liveExaminerName, 160),
    liveExaminerReason: trimStr(station.liveExaminerReason, 250),
    liveExaminerUpdatedAt: trimStr(station.liveExaminerUpdatedAt, 50),
    updatedAt: nowIso,
  });
}

function buildStudentPayload(st: Student): Record<string, unknown> {
  const stuKey = normalizeDocKey(st.id);
  const groupId = normalizeDocKey(st.groupId);
  const examDate = getItemExamDate(st, '');
  const sessionNumber = getItemSessionNumber(st, 1);
  const daySession = trimStr(
    st.daySession || formatExamScheduleLabel(examDate, sessionNumber),
    160
  );
  const nowIso = new Date().toISOString();
  return {
    prodiId: st.prodiId,
    nim: nonEmptyStr(st.nim, 80, stuKey),
    name: nonEmptyStr(st.name, 180, 'Peserta'),
    kelas: trimStr(st.kelas || '', 80),
    daySession,
    examDate,
    sessionNumber,
    groupId,
    orderInGroup: clampInt(st.orderInGroup, 1, 200, 1),
    attendanceStatus: parseAttendanceStatus(st.attendanceStatus),
    attendanceNote: trimStr(st.attendanceNote || '', 300),
    replacedFromNim: trimStr(st.replacedFromNim || '', 80),
    replacedFromName: trimStr(st.replacedFromName || '', 180),
    replacementReason: trimStr(st.replacementReason || '', 300),
    createdAt: trimStr(st.createdAt || nowIso, 50),
    updatedAt: nowIso,
  };
}

export async function saveReorderedStudentsToPocketBase(
  updatedStudents: Student[],
  _pbUser?: PbAuthUser | null
): Promise<void> {
  if (updatedStudents.length === 0) return;
  await runChunked(updatedStudents, 8, async (st) => {
    const stuKey = normalizeDocKey(st.id);
    await upsertByDocKey('students', stuKey, buildStudentPayload(st));
  });
}

export async function saveStudentReplacementToPocketBase(
  student: Student,
  _pbUser?: PbAuthUser | null
): Promise<void> {
  const stuKey = normalizeDocKey(student.id);
  await upsertByDocKey('students', stuKey, buildStudentPayload(student));
}

export async function saveStudentAttendanceToPocketBase(
  student: Student,
  _pbUser?: PbAuthUser | null
): Promise<void> {
  const stuKey = normalizeDocKey(student.id);
  await upsertByDocKey('students', stuKey, buildStudentPayload(student));
}

export async function saveProdiActiveScheduleToPocketBase(
  prodiId: ProdiId,
  config: ProdiConfig,
  activeGroupId: string | null,
  _pbUser?: PbAuthUser | null
): Promise<void> {
  const normalizedExamDate = isValidIsoDate(config.examDate)
    ? String(config.examDate).trim()
    : '';
  const normalizedActiveExamDate =
    config.activeExamDate === ''
      ? ''
      : isValidIsoDate(config.activeExamDate)
        ? String(config.activeExamDate).trim()
        : normalizedExamDate;
  const normalizedActiveSession =
    typeof config.activeSession === 'number' &&
    Number.isInteger(config.activeSession) &&
    config.activeSession >= 0 &&
    config.activeSession <= 10
      ? config.activeSession
      : 1;

  await upsertByDocKey('prodiConfigs', prodiId, {
    prodiId,
    name: nonEmptyStr(config.name, 140, prodiId === 'radiologi' ? 'Prodi Radiologi' : 'Prodi TRP'),
    shortName: nonEmptyStr(config.shortName, 60, prodiId === 'radiologi' ? 'Radiologi' : 'TRP'),
    totalRotations: clampInt(config.totalRotations, 1, 20, prodiId === 'radiologi' ? 7 : 8),
    restStationPosition: clampInt(config.restStationPosition, 1, 20, 4),
    defaultCapacity: clampInt(config.defaultCapacity, 1, 100, prodiId === 'radiologi' ? 6 : 7),
    divisor: config.divisor === 14 ? 14 : 12,
    passingGrade: clampInt(config.passingGrade, 1, 100, 75),
    minPassStations: clampInt(config.minPassStations, 1, 20, 4),
    examDate: normalizedExamDate,
    enabledSessions: normalizeEnabledSessions(config.enabledSessions),
    activeExamDate: normalizedActiveExamDate,
    activeSession: normalizedActiveSession,
    activeQuestionPackage: normalizeQuestionPackage(config.activeQuestionPackage),
    activeGroupId: normalizeOptionalDocKey(activeGroupId),
    updatedAt: new Date().toISOString(),
  });
}

export function subscribeKocAccountsFromPocketBase(
  onAccounts: (accounts: KocAccount[]) => void
): () => void {
  let cancelled = false;
  let unsub: UnsubscribeFunc | null = null;

  const mapRecord = (d: RecordModel): KocAccount => ({
    id: getLogicalKey(d),
    username: String(d.username || ''),
    fullName: String(d.fullName || d.displayName || d.username || ''),
    prodiScope:
      d.prodiScope === 'radiologi' || d.prodiScope === 'trp' ? d.prodiScope : 'all',
    active: d.active !== false,
    pinMask: String(d.pinMask || '••••'),
    notes: String(d.notes || ''),
    createdAt: timestampToIso(d.createdAt || d.created),
    updatedAt: timestampToIso(d.updatedAt || d.updated),
  });

  const refreshList = async () => {
    try {
      const docs = await fetchCollectionList('koc_accounts');
      if (!cancelled) {
        onAccounts(docs.map(mapRecord).filter((a) => Boolean(a.username)));
      }
    } catch {
      // Ignore if PocketBase offline or koc_accounts collection not yet imported
    }
  };

  void refreshList();

  pb.collection('koc_accounts')
    .subscribe('*', () => {
      if (!cancelled) {
        void refreshList();
      }
    })
    .then((fn) => {
      if (cancelled) {
        void fn().catch(() => {});
      } else {
        unsub = fn;
      }
    })
    .catch(() => {
      // Ignore subscription errors when PocketBase offline
    });

  return () => {
    cancelled = true;
    if (unsub) {
      void unsub().catch(() => {});
    }
  };
}
