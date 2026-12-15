export const TELEMETRY_PING_INTERVAL_MS = 60_000; // 1 minute (active tab only)
export const MASTER_AUTO_SYNC_INTERVAL_MS = 300_000; // 5 minutes
export const EXAMINER_SCORE_DEBOUNCE_MS = 5_000; // 5 seconds

export interface TelemetrySample {
  timestamp: number;
  timeLabel: string;
  pingMs: number | null;
  connected: boolean;
  uploadKbps: number;
  downloadKbps: number;
  readsDelta: number;
  writesDelta: number;
  uploadBytes: number;
  downloadBytes: number;
}

export interface DatabaseTelemetrySnapshot {
  samples: TelemetrySample[];
  latestPingMs: number | null;
  connected: boolean;
  dailyReads: number;
  dailyWrites: number;
  sessionReads: number;
  sessionWrites: number;
  totalUploadBytes: number;
  totalDownloadBytes: number;
  currentUploadKbps: number;
  currentDownloadKbps: number;
  lastPingAt: string | null;
}

const DAILY_STORAGE_KEY = 'osce_pocketbase_daily_stats_v1';
const MAX_SAMPLES = 20;

interface DailyCounters {
  dateKey: string;
  reads: number;
  writes: number;
  uploadBytes: number;
  downloadBytes: number;
}

function getLocalDateKey(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatClockLabel(ts: number): string {
  try {
    return new Date(ts).toLocaleTimeString('id-ID', {
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    });
  } catch {
    return '--:--';
  }
}

function loadDailyCounters(): DailyCounters {
  const today = getLocalDateKey();
  try {
    const raw = window.localStorage.getItem(DAILY_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DailyCounters>;
      if (parsed.dateKey === today) {
        return {
          dateKey: today,
          reads: Math.max(0, Number(parsed.reads) || 0),
          writes: Math.max(0, Number(parsed.writes) || 0),
          uploadBytes: Math.max(0, Number(parsed.uploadBytes) || 0),
          downloadBytes: Math.max(0, Number(parsed.downloadBytes) || 0),
        };
      }
    }
  } catch {
    // ignore storage failures
  }
  return {
    dateKey: today,
    reads: 0,
    writes: 0,
    uploadBytes: 0,
    downloadBytes: 0,
  };
}

function persistDailyCounters(counters: DailyCounters): void {
  try {
    window.localStorage.setItem(DAILY_STORAGE_KEY, JSON.stringify(counters));
  } catch {
    // ignore storage failures
  }
}

let daily: DailyCounters =
  typeof window !== 'undefined'
    ? loadDailyCounters()
    : { dateKey: getLocalDateKey(), reads: 0, writes: 0, uploadBytes: 0, downloadBytes: 0 };

let sessionReads = 0;
let sessionWrites = 0;
let windowReads = 0;
let windowWrites = 0;
let windowUploadBytes = 0;
let windowDownloadBytes = 0;
let windowStartTs = Date.now();
let latestPingMs: number | null = null;
let latestConnected = false;
let lastPingAt: string | null = null;
let currentUploadKbps = 0;
let currentDownloadKbps = 0;
let samples: TelemetrySample[] = [];

const listeners = new Set<(snap: DatabaseTelemetrySnapshot) => void>();

function ensureTodayCounters(): void {
  const today = getLocalDateKey();
  if (daily.dateKey !== today) {
    daily = { dateKey: today, reads: 0, writes: 0, uploadBytes: 0, downloadBytes: 0 };
    persistDailyCounters(daily);
  }
}

export function getTelemetrySnapshot(): DatabaseTelemetrySnapshot {
  ensureTodayCounters();
  return {
    samples: [...samples],
    latestPingMs,
    connected: latestConnected,
    dailyReads: daily.reads,
    dailyWrites: daily.writes,
    sessionReads,
    sessionWrites,
    totalUploadBytes: daily.uploadBytes,
    totalDownloadBytes: daily.downloadBytes,
    currentUploadKbps,
    currentDownloadKbps,
    lastPingAt,
  };
}

function emit(): void {
  const snap = getTelemetrySnapshot();
  listeners.forEach((cb) => {
    try {
      cb(snap);
    } catch {
      // ignore listener errors
    }
  });
}

export function subscribeTelemetry(
  listener: (snap: DatabaseTelemetrySnapshot) => void
): () => void {
  listeners.add(listener);
  listener(getTelemetrySnapshot());
  return () => {
    listeners.delete(listener);
  };
}

export function recordDatabaseRead(docCount: number, approxBytes: number, durationMs = 50): void {
  ensureTodayCounters();
  const safeDocs = Math.max(0, Math.round(docCount));
  const safeBytes = Math.max(0, Math.round(approxBytes));
  if (safeDocs === 0 && safeBytes === 0) return;

  daily.reads += safeDocs;
  daily.downloadBytes += safeBytes;
  sessionReads += safeDocs;
  windowReads += safeDocs;
  windowDownloadBytes += safeBytes;

  const sec = Math.max(0.05, durationMs / 1000);
  currentDownloadKbps = Math.round((safeBytes / 1024 / sec) * 100) / 100;

  persistDailyCounters(daily);
  emit();
}

export function recordDatabaseWrite(docCount: number, approxBytes: number, durationMs = 50): void {
  ensureTodayCounters();
  const safeDocs = Math.max(0, Math.round(docCount));
  const safeBytes = Math.max(0, Math.round(approxBytes));
  if (safeDocs === 0 && safeBytes === 0) return;

  daily.writes += safeDocs;
  daily.uploadBytes += safeBytes;
  sessionWrites += safeDocs;
  windowWrites += safeDocs;
  windowUploadBytes += safeBytes;

  const sec = Math.max(0.05, durationMs / 1000);
  currentUploadKbps = Math.round((safeBytes / 1024 / sec) * 100) / 100;

  persistDailyCounters(daily);
  emit();
}

export function recordPingSample(latencyMs: number | null, connected: boolean): void {
  ensureTodayCounters();
  const now = Date.now();
  const elapsedSec = Math.max(1, (now - windowStartTs) / 1000);

  const avgUpKbps = Math.round((windowUploadBytes / 1024 / elapsedSec) * 100) / 100;
  const avgDownKbps = Math.round((windowDownloadBytes / 1024 / elapsedSec) * 100) / 100;

  latestPingMs =
    typeof latencyMs === 'number' && Number.isFinite(latencyMs)
      ? Math.max(1, Math.round(latencyMs))
      : null;
  latestConnected = connected;
  lastPingAt = new Date(now).toISOString();

  const sampleUploadKbps = Math.max(
    avgUpKbps,
    windowUploadBytes > 0 ? Math.min(currentUploadKbps, 999) : 0
  );
  const sampleDownloadKbps = Math.max(
    avgDownKbps,
    windowDownloadBytes > 0 ? Math.min(currentDownloadKbps, 999) : 0
  );

  const nextSample: TelemetrySample = {
    timestamp: now,
    timeLabel: formatClockLabel(now),
    pingMs: latestPingMs,
    connected,
    uploadKbps: Math.round(sampleUploadKbps * 100) / 100,
    downloadKbps: Math.round(sampleDownloadKbps * 100) / 100,
    readsDelta: windowReads,
    writesDelta: windowWrites,
    uploadBytes: windowUploadBytes,
    downloadBytes: windowDownloadBytes,
  };

  samples = [...samples, nextSample].slice(-MAX_SAMPLES);

  windowReads = 0;
  windowWrites = 0;
  windowUploadBytes = 0;
  windowDownloadBytes = 0;
  windowStartTs = now;
  currentUploadKbps = sampleUploadKbps;
  currentDownloadKbps = sampleDownloadKbps;

  emit();
}

export function estimatePayloadBytes(value: unknown): number {
  try {
    const str = JSON.stringify(value);
    return str ? str.length : 128;
  } catch {
    return 256;
  }
}

export interface StorageCapacityEstimate {
  totalRecords: number;
  estimatedKb: number;
}

export function estimateDatabaseCapacity(
  counts: {
    students: number;
    examiners: number;
    questions: number;
    scores: number;
    groups?: number;
    plotting?: number;
    notifications?: number;
  } | null
): StorageCapacityEstimate {
  const students = counts?.students ?? 0;
  const examiners = counts?.examiners ?? 0;
  const questions = counts?.questions ?? 0;
  const scores = counts?.scores ?? 0;
  const groups = counts?.groups ?? 0;
  const plotting = counts?.plotting ?? 0;
  const notifications = counts?.notifications ?? 0;

  const totalRecords =
    students + examiners + questions + scores + groups + plotting + notifications;

  const estimatedKb =
    Math.round(
      (students * 0.65 +
        examiners * 0.45 +
        questions * 2.4 +
        scores * 1.15 +
        groups * 0.55 +
        plotting * 0.4 +
        notifications * 0.85) *
        10
    ) / 10;

  return {
    totalRecords,
    estimatedKb,
  };
}
