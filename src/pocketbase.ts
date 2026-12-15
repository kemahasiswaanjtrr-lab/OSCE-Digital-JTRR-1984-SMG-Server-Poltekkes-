import PocketBase, { AuthRecord, ClientResponseError } from 'pocketbase';
import { recordPingSample } from './services/pocketbaseTelemetry';

const pocketbaseUrl = import.meta.env.VITE_POCKETBASE_URL || window.location.origin;

export const pb = new PocketBase(pocketbaseUrl);
pb.autoCancellation(false);

export interface PbAuthUser {
  id: string;
  email: string;
  name: string;
  collectionName: string;
  verified: boolean;
}

export interface ConnectionCheckResult {
  connected: boolean;
  errorCode?: string;
  latencyMs?: number;
  serverUrl: string;
  diagnosticMessage: string;
}

export type OperationType = 'create' | 'update' | 'delete' | 'get' | 'list' | 'write';

function toPbAuthUser(record: AuthRecord | null): PbAuthUser | null {
  if (!record || !pb.authStore.isValid) return null;
  const email = String(record.email || record.username || record.id || '').trim();
  const name = String(record.name || email || 'Admin PocketBase').trim();
  return {
    id: record.id,
    email,
    name,
    collectionName: String(record.collectionName || '_superusers'),
    verified: record.collectionName === '_superusers' || record.verified !== false,
  };
}

export function getCurrentPbAuthUser(): PbAuthUser | null {
  return toPbAuthUser(pb.authStore.record);
}

export function subscribePbAuthUser(callback: (user: PbAuthUser | null) => void): () => void {
  return pb.authStore.onChange((_token, record) => {
    callback(toPbAuthUser(record));
  }, true);
}

export async function signInPocketBaseAdmin(
  identity: string,
  password: string
): Promise<PbAuthUser> {
  const cleanId = identity.trim();
  const cleanPass = password;
  if (!cleanId || !cleanPass) {
    throw new Error('Email/Username dan Password Admin PocketBase wajib diisi.');
  }

  try {
    const authRes = await pb.collection('_superusers').authWithPassword(cleanId, cleanPass);
    const mapped = toPbAuthUser(authRes.record);
    if (!mapped) {
      throw new Error('Gagal membaca sesi Admin PocketBase.');
    }
    return mapped;
  } catch (superuserErr) {
    const status = superuserErr instanceof ClientResponseError ? superuserErr.status : 0;
    if (status === 400 || status === 404) {
      const userAuthRes = await pb.collection('users').authWithPassword(cleanId, cleanPass);
      const mapped = toPbAuthUser(userAuthRes.record);
      if (!mapped) {
        throw new Error('Gagal membaca sesi pengguna PocketBase.');
      }
      return mapped;
    }
    throw superuserErr;
  }
}

export function signOutPocketBaseAdmin(): void {
  pb.authStore.clear();
}

/**
 * Generates a deterministic 15-character lowercase alphanumeric [0-9a-z] PocketBase record ID
 * from a (collection/namespace, logicalKey) pair so every record maps 1:1 reliably.
 */
export function toPbId(namespace: string, logicalKey: string): string {
  const input = `${namespace}::${logicalKey}`;
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  let h3 = 0x517cc1b7;

  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c + ((i + 1) * 31);
    h2 = Math.imul(h2, 0x85ebca6b) >>> 0;
    h3 = Math.imul(h3 ^ (c << (i % 7)), 0xc2b2ae35) >>> 0;
  }

  const p1 = h1.toString(36).padStart(7, '0');
  const p2 = h2.toString(36).padStart(7, '0');
  const p3 = h3.toString(36).padStart(7, '0');
  return `${p1}${p2}${p3}`.replace(/[^a-z0-9]/g, '0').slice(0, 15).padEnd(15, '0');
}

export function isPocketBaseOfflineError(error: unknown): boolean {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return true;
  if (error instanceof ClientResponseError) {
    return error.status === 0 || error.isAbort;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error || '').toLowerCase();
  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('fetch failed') ||
    msg.includes('econnrefused') ||
    msg.includes('network request failed') ||
    msg.includes('offline')
  );
}

export function isPocketBasePermissionError(error: unknown): boolean {
  if (error instanceof ClientResponseError) {
    return error.status === 401 || error.status === 403;
  }
  const msg = error instanceof Error ? error.message.toLowerCase() : String(error || '').toLowerCase();
  return msg.includes('only superusers') || msg.includes('forbidden') || msg.includes('unauthorized');
}

export async function testConnection(): Promise<ConnectionCheckResult> {
  const startedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
  try {
    await pb.health.check({ requestKey: null });
    const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const latencyMs = Math.max(1, Math.round(endedAt - startedAt));
    recordPingSample(latencyMs, true);
    return {
      connected: true,
      latencyMs,
      serverUrl: pb.baseURL,
      diagnosticMessage: `Terhubung ke server PocketBase lokal (${pb.baseURL}).`,
    };
  } catch (error: unknown) {
    const endedAt = typeof performance !== 'undefined' ? performance.now() : Date.now();
    const latencyMs = Math.max(1, Math.round(endedAt - startedAt));
    recordPingSample(null, false);

    if (isPocketBaseOfflineError(error)) {
      return {
        connected: false,
        errorCode: 'offline',
        latencyMs,
        serverUrl: pb.baseURL,
        diagnosticMessage: `Server PocketBase di "${pb.baseURL}" tidak dapat dijangkau. Pastikan layanan PocketBase sedang berjalan di jaringan lokal kampus dan periksa VITE_POCKETBASE_URL.`,
      };
    }

    const status = error instanceof ClientResponseError ? String(error.status) : 'unknown';
    const rawMsg = error instanceof Error ? error.message : String(error || '');
    return {
      connected: false,
      errorCode: status,
      latencyMs,
      serverUrl: pb.baseURL,
      diagnosticMessage:
        rawMsg || `Gagal memeriksa koneksi ke server PocketBase (${pb.baseURL}).`,
    };
  }
}

export async function repairConnection(): Promise<ConnectionCheckResult> {
  try {
    if (pb.authStore.isValid && pb.authStore.record?.collectionName) {
      await pb
        .collection(pb.authStore.record.collectionName)
        .authRefresh({ requestKey: null })
        .catch(() => {});
    }
  } catch {
    // ignore auth refresh issues during connection check
  }
  return testConnection();
}

export function parseFriendlyDatabaseError(error: unknown): {
  title: string;
  detail: string;
  suggestion: string;
} {
  if (error instanceof ClientResponseError) {
    if (error.status === 0 || error.isAbort) {
      return {
        title: 'Koneksi ke Server PocketBase Terputus',
        detail: `Tidak dapat menjangkau server PocketBase di "${pb.baseURL}".`,
        suggestion:
          'Pastikan layanan PocketBase aktif dan perangkat terhubung ke Wi-Fi/LAN kampus. Data yang diinput tetap tersimpan di antrean lokal browser.',
      };
    }
    if (error.status === 401 || error.status === 403) {
      return {
        title: 'Izin Akses PocketBase Ditolak',
        detail:
          error.response?.message ||
          'API Rules koleksi PocketBase menolak permintaan ini atau memerlukan autentikasi Admin.',
        suggestion:
          'Masuk menggunakan akun Admin PocketBase atau impor ulang pb_schema.json via Settings → Import collections.',
      };
    }
    if (error.status === 404) {
      return {
        title: 'Koleksi / Data PocketBase Tidak Ditemukan',
        detail: `Endpoint "${error.url || '-'}" mengembalikan status 404.`,
        suggestion:
          'Pastikan seluruh koleksi pada file pb_schema.json sudah diimpor ke dashboard PocketBase (Settings → Import collections).',
      };
    }
    if (error.status === 400) {
      const fieldMsg = error.response?.data
        ? Object.entries(error.response.data as Record<string, { message?: string }>)
            .map(([k, v]) => `${k}: ${v?.message || 'invalid'}`)
            .join(', ')
        : '';
      return {
        title: 'Validasi Data PocketBase Gagal',
        detail: fieldMsg || error.response?.message || error.message,
        suggestion:
          'Periksa kesesuaian skema koleksi PocketBase dengan file pb_schema.json.',
      };
    }
  }

  const raw = error instanceof Error ? error.message : String(error || 'Kesalahan tidak diketahui');
  const lower = raw.toLowerCase();

  if (lower.includes('failed to fetch') || lower.includes('network') || lower.includes('offline')) {
    return {
      title: 'Koneksi ke Server PocketBase Offline',
      detail: `Perangkat sedang tidak terhubung ke server PocketBase (${pb.baseURL}).`,
      suggestion:
        'Periksa koneksi Wi-Fi / LAN kampus dan pastikan server PocketBase sedang berjalan.',
    };
  }

  return {
    title: 'Terjadi Gangguan Koneksi PocketBase',
    detail: raw,
    suggestion: 'Klik Uji & Perbaiki Koneksi atau periksa status server PocketBase lokal.',
  };
}
