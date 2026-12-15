import { ExaminerPlottingSchedule, ProdiId, ScoreRecord } from '../types/osce';

export type OfflineQueueItem =
  | {
      id: string;
      key: string;
      type: 'score';
      createdAt: string;
      attempts: number;
      lastError?: string;
      payload: {
        prodiId: ProdiId;
        studentId: string;
        stationId: string;
        groupId: string;
        aspectScores: Record<number, number>;
        globalRating: 'S' | 'L' | 'B' | 'TL' | null;
        quickTags: string[];
        notes: string;
        questionFeedback: string;
        validated: boolean;
        examinerId: string;
        examinerName: string;
        localScoreRecord?: ScoreRecord;
      };
    }
  | {
      id: string;
      key: string;
      type: 'group_schedule';
      createdAt: string;
      attempts: number;
      lastError?: string;
      payload: {
        groupId: string;
        prodiId: ProdiId;
        groupName: string;
        examDate: string;
        sessionNumber: number;
        daySession: string;
        capacity: number;
      };
    }
  | {
      id: string;
      key: string;
      type: 'examiner_plotting';
      createdAt: string;
      attempts: number;
      lastError?: string;
      payload: {
        prodiId: ProdiId;
        schedule: ExaminerPlottingSchedule;
        groupIds: string[];
        assignments?: Array<{ groupId: string; stationId: string }>;
      };
    };

export interface OfflineQueueState {
  items: OfflineQueueItem[];
  flushing: boolean;
  lastFlushedAt: string | null;
  lastFlushSummary: string | null;
  isOnline: boolean;
}

const STORAGE_KEY = 'osce_offline_sync_queue_v1';

let queueItems: OfflineQueueItem[] = loadFromStorage();
let flushing = false;
let lastFlushedAt: string | null = null;
let lastFlushSummary: string | null = null;
const listeners = new Set<(state: OfflineQueueState) => void>();

function loadFromStorage(): OfflineQueueItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OfflineQueueItem[]) : [];
  } catch {
    return [];
  }
}

function saveToStorage(items: OfflineQueueItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  } catch {
    // ignore storage quota failures
  }
}

export function getOfflineQueueState(): OfflineQueueState {
  return {
    items: [...queueItems],
    flushing,
    lastFlushedAt,
    lastFlushSummary,
    isOnline: typeof navigator !== 'undefined' ? navigator.onLine : true,
  };
}

function emit(): void {
  const snapshot = getOfflineQueueState();
  listeners.forEach((cb) => {
    try {
      cb(snapshot);
    } catch {
      // ignore subscriber errors
    }
  });
}

export function subscribeOfflineQueue(
  listener: (state: OfflineQueueState) => void
): () => void {
  listeners.add(listener);
  listener(getOfflineQueueState());
  return () => {
    listeners.delete(listener);
  };
}

export function enqueueOfflineItem(
  item: Omit<OfflineQueueItem, 'id' | 'createdAt' | 'attempts'> & {
    id?: string;
    createdAt?: string;
  }
): OfflineQueueItem {
  const entry = {
    ...item,
    id: item.id || `oq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    createdAt: item.createdAt || new Date().toISOString(),
    attempts: 0,
  } as OfflineQueueItem;

  // Deduplicate by logical key so repeated edits offline only keep the latest snapshot (1 write!)
  const filtered = queueItems.filter((existing) => existing.key !== entry.key);
  queueItems = [...filtered, entry];
  saveToStorage(queueItems);
  emit();
  return entry;
}

export function removeOfflineItemByKey(key: string): void {
  const next = queueItems.filter((item) => item.key !== key);
  if (next.length !== queueItems.length) {
    queueItems = next;
    saveToStorage(queueItems);
    emit();
  }
}

export function getOfflineQueueCount(): number {
  return queueItems.length;
}

export interface OfflineFlushHandlers {
  onFlushScore?: (item: Extract<OfflineQueueItem, { type: 'score' }>) => Promise<boolean>;
  onFlushGroupSchedule?: (
    item: Extract<OfflineQueueItem, { type: 'group_schedule' }>
  ) => Promise<boolean>;
  onFlushExaminerPlotting?: (
    item: Extract<OfflineQueueItem, { type: 'examiner_plotting' }>
  ) => Promise<boolean>;
}

export async function flushOfflineQueue(
  handlers: OfflineFlushHandlers
): Promise<{ flushed: number; remaining: number }> {
  if (flushing) {
    return { flushed: 0, remaining: queueItems.length };
  }
  if (queueItems.length === 0) {
    return { flushed: 0, remaining: 0 };
  }
  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    emit();
    return { flushed: 0, remaining: queueItems.length };
  }

  flushing = true;
  emit();

  let flushed = 0;
  const remainingItems: OfflineQueueItem[] = [];
  const snapshot = [...queueItems];

  for (const item of snapshot) {
    try {
      let ok = false;
      if (item.type === 'score' && handlers.onFlushScore) {
        ok = await handlers.onFlushScore(item);
      } else if (item.type === 'group_schedule' && handlers.onFlushGroupSchedule) {
        ok = await handlers.onFlushGroupSchedule(item);
      } else if (item.type === 'examiner_plotting' && handlers.onFlushExaminerPlotting) {
        ok = await handlers.onFlushExaminerPlotting(item);
      } else {
        // Keep if no handler is registered in current view
        remainingItems.push(item);
        continue;
      }

      if (ok) {
        flushed += 1;
      } else {
        remainingItems.push({
          ...item,
          attempts: item.attempts + 1,
          lastError: 'Gagal mengunggah, akan dicoba ulang otomatis.',
        });
      }
    } catch (err: unknown) {
      remainingItems.push({
        ...item,
        attempts: item.attempts + 1,
        lastError: err instanceof Error ? err.message : 'Koneksi terputus saat mengunggah.',
      });
    }
  }

  queueItems = remainingItems;
  saveToStorage(queueItems);
  flushing = false;
  if (flushed > 0) {
    lastFlushedAt = new Date().toISOString();
    lastFlushSummary = `${flushed} antrean offline berhasil diunggah otomatis ke PocketBase.`;
  }
  emit();

  return { flushed, remaining: queueItems.length };
}

if (typeof window !== 'undefined') {
  window.addEventListener('online', () => emit());
  window.addEventListener('offline', () => emit());
}
