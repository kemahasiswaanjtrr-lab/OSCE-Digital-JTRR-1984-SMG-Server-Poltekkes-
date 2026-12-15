import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  Download,
  Globe,
  LogIn,
  LogOut,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Upload,
  WifiOff,
  Wrench,
} from 'lucide-react';
import {
  ConnectionCheckResult,
  PbAuthUser,
  parseFriendlyDatabaseError,
} from '../../pocketbase';
import { CloudCounts } from '../../services/pocketbaseSync';
import { PocketBaseTelemetryChart } from './PocketBaseTelemetryChart';

interface PocketBaseSyncCardProps {
  pbUser: PbAuthUser | null;
  authLoading: boolean;
  connectionStatus: ConnectionCheckResult | null;
  checkingConnection: boolean;
  syncing: boolean;
  restoring: boolean;
  clearing: boolean;
  autoSyncEnabled: boolean;
  realtimeActive?: boolean;
  lastSyncedAt: string | null;
  nextAutoSyncSeconds?: number | null;
  cloudCounts: CloudCounts | null;
  actionMessage: {
    type: 'success' | 'info' | 'error';
    text: string;
    detail?: string;
    suggestion?: string;
  } | null;
  actionsDisabled?: boolean;
  hasAdminSession?: boolean;
  onToggleAutoSync: (enabled: boolean) => void;
  onSignInPocketBase: (identity: string, password: string) => Promise<void>;
  onSignOutPocketBase: () => Promise<void>;
  onTestAndRepairConnection: () => Promise<void>;
  onSyncNow: () => Promise<void>;
  onRestoreFromCloud: () => Promise<void>;
  onClearLocalAndCloud: () => Promise<void>;
  onFlushOfflineQueue?: () => Promise<void>;
}

export const PocketBaseSyncCard: React.FC<PocketBaseSyncCardProps> = ({
  pbUser,
  authLoading,
  connectionStatus,
  checkingConnection,
  syncing,
  restoring,
  clearing,
  autoSyncEnabled,
  realtimeActive = false,
  lastSyncedAt,
  nextAutoSyncSeconds = null,
  cloudCounts,
  actionMessage,
  actionsDisabled = false,
  hasAdminSession = false,
  onToggleAutoSync,
  onSignInPocketBase,
  onSignOutPocketBase,
  onTestAndRepairConnection,
  onSyncNow,
  onRestoreFromCloud,
  onClearLocalAndCloud,
  onFlushOfflineQueue,
}) => {
  const [confirmClear, setConfirmClear] = useState(false);
  const [showLoginForm, setShowLoginForm] = useState(false);
  const [identity, setIdentity] = useState('');
  const [password, setPassword] = useState('');

  const isConnected = connectionStatus?.connected ?? false;
  const busy = syncing || restoring || clearing || checkingConnection || authLoading;
  // Operational sync & restore work even without PB Admin login (public LAN sync mode)
  const canRunOperationalSync = Boolean(isConnected && !actionsDisabled);
  // Destructive full reset remains gated behind Super Admin / PocketBase Admin login
  const canRunAdminReset = Boolean(
    (hasAdminSession || (pbUser && pbUser.verified)) && !actionsDisabled
  );

  const formatTime = (iso: string | null) => {
    if (!iso) return 'Belum pernah';
    try {
      return new Date(iso).toLocaleString('id-ID', {
        day: '2-digit',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch {
      return iso;
    }
  };

  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!identity.trim() || !password) return;
    await onSignInPocketBase(identity.trim(), password);
    setPassword('');
    setShowLoginForm(false);
  };

  return (
    <section className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-4">
      {/* Header Row */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-start gap-3">
          <div
            className={`w-10 h-10 rounded-xl flex items-center justify-center shrink-0 ${
              isConnected
                ? 'bg-teal-50 text-teal-700 border border-teal-200'
                : 'bg-amber-50 text-amber-700 border border-amber-200'
            }`}
          >
            {isConnected ? <Database className="w-5 h-5" /> : <WifiOff className="w-5 h-5" />}
          </div>
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h3 className="text-sm sm:text-base font-bold text-slate-900">
                Penyimpanan Lokal On-Premise (PocketBase)
              </h3>
              <span
                className={`inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-xs font-semibold border ${
                  isConnected
                    ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                    : 'bg-red-50 text-red-700 border-red-200'
                }`}
              >
                <span
                  className={`w-1.5 h-1.5 rounded-full ${
                    isConnected ? 'bg-emerald-600' : 'bg-red-600'
                  }`}
                />
                {checkingConnection
                  ? 'Memeriksa koneksi...'
                  : isConnected
                    ? 'Terhubung'
                    : 'Server Tidak Terjangkau / Offline'}
              </span>

              {isConnected && !pbUser && (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-xs font-semibold bg-sky-50 text-sky-800 border border-sky-200">
                  <Globe className="w-3 h-3" />
                  <span>Sinkronisasi LAN Publik Aktif</span>
                </span>
              )}

              {pbUser && realtimeActive && (
                <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-md text-xs font-semibold bg-teal-50 text-teal-800 border border-teal-200">
                  Real-Time Admin Aktif
                </span>
              )}
            </div>
            <p className="text-xs text-slate-600 mt-1">
              Menyimpan permanen jadwal kelompok, plotting penguji, bank soal, timer rotasi, dan
              input nilai ke Server Lokal PocketBase secara otomatis tanpa batas kuota.
            </p>
          </div>
        </div>

        {/* Connection Repair & PocketBase Auth Actions */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={onTestAndRepairConnection}
            className="min-h-10 px-3 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Wrench className={`w-3.5 h-3.5 ${checkingConnection ? 'animate-spin' : ''}`} />
            <span>Uji &amp; Perbaiki Koneksi</span>
          </button>

          {pbUser ? (
            <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg bg-slate-50 border border-slate-200">
              <ShieldCheck className="w-4 h-4 text-teal-700 shrink-0" />
              <div className="text-xs">
                <div className="font-semibold text-slate-900">{pbUser.email}</div>
                <div className="text-[11px] text-slate-500">
                  {pbUser.collectionName === '_superusers'
                    ? 'Superuser PocketBase Terverifikasi'
                    : 'Admin PocketBase Aktif'}
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => void onSignOutPocketBase()}
                title="Keluar Sesi Admin PocketBase"
                className="p-1.5 rounded-md hover:bg-slate-200 text-slate-600 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy}
              onClick={() => setShowLoginForm((prev) => !prev)}
              className="min-h-10 px-3.5 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer"
            >
              <LogIn className="w-3.5 h-3.5" />
              <span>Masuk Admin PocketBase</span>
            </button>
          )}
        </div>
      </div>

      {/* Inline PocketBase Admin Login Drawer */}
      {!pbUser && showLoginForm && (
        <form
          onSubmit={handleLoginSubmit}
          className="rounded-xl border border-teal-200 bg-teal-50/50 p-3.5 flex flex-wrap items-end gap-2.5"
        >
          <div className="flex-1 min-w-44">
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
              Email / Username Admin PocketBase
            </label>
            <input
              type="text"
              required
              value={identity}
              onChange={(e) => setIdentity(e.target.value)}
              placeholder="admin@kampus.ac.id"
              className="w-full min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs"
            />
          </div>
          <div className="flex-1 min-w-44">
            <label className="block text-[11px] font-semibold text-slate-700 mb-1">
              Password Admin PocketBase
            </label>
            <input
              type="password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              placeholder="Masukkan password..."
              className="w-full min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs"
            />
          </div>
          <div className="flex items-center gap-2">
            <button
              type="submit"
              disabled={busy || !identity.trim() || !password}
              className="min-h-9 px-4 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
            >
              {authLoading ? 'Memproses...' : 'Masuk'}
            </button>
            <button
              type="button"
              onClick={() => setShowLoginForm(false)}
              className="min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-medium text-slate-600 cursor-pointer"
            >
              Batal
            </button>
          </div>
        </form>
      )}

      {/* Offline / Connection Diagnostic Alert */}
      {connectionStatus && !connectionStatus.connected && (
        <div className="bg-red-50 border border-red-200 rounded-xl p-3.5 flex items-start gap-3">
          <AlertTriangle className="w-5 h-5 text-red-700 shrink-0 mt-0.5" />
          <div className="text-xs text-red-900 space-y-1 flex-1">
            <div className="font-bold">
              Koneksi PocketBase Gagal ({connectionStatus.errorCode || 'error'})
            </div>
            <div>{connectionStatus.diagnosticMessage}</div>
          </div>
          <button
            type="button"
            disabled={checkingConnection}
            onClick={onTestAndRepairConnection}
            className="px-3 py-1.5 rounded-lg bg-red-700 hover:bg-red-800 text-white text-xs font-semibold shrink-0 cursor-pointer"
          >
            Perbaiki Sekarang
          </button>
        </div>
      )}

      {/* Action Feedback Banner */}
      {actionMessage && (
        <div
          className={`rounded-xl p-3.5 border flex items-start gap-3 text-xs ${
            actionMessage.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : actionMessage.type === 'error'
                ? 'bg-red-50 border-red-200 text-red-900'
                : 'bg-sky-50 border-sky-200 text-sky-900'
          }`}
        >
          {actionMessage.type === 'error' ? (
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          ) : (
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5" />
          )}
          <div className="space-y-0.5">
            <div className="font-bold">{actionMessage.text}</div>
            {actionMessage.detail && <div>{actionMessage.detail}</div>}
            {actionMessage.suggestion && (
              <div className="font-medium opacity-90">Saran: {actionMessage.suggestion}</div>
            )}
          </div>
        </div>
      )}

      {/* Real-Time Mini Telemetry Chart & Local DB Monitor */}
      <PocketBaseTelemetryChart
        cloudCounts={cloudCounts}
        nextAutoSyncSeconds={nextAutoSyncSeconds}
        autoSyncEnabled={autoSyncEnabled}
        onFlushOfflineQueue={onFlushOfflineQueue}
      />

      {/* Server Summary & Sync Controls */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center pt-1 border-t border-slate-100">
        {/* Server Record Counters (Separated per Prodi: Radiologi & TRP) */}
        <div className="lg:col-span-6 grid grid-cols-2 sm:grid-cols-4 gap-2.5">
          <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
            <div className="text-[11px] font-medium text-slate-500">Peserta di Server</div>
            <div className="text-base font-bold font-mono-tabular text-slate-900">
              {cloudCounts ? cloudCounts.students : '—'}
            </div>
            {cloudCounts?.byProdi && (
              <div className="mt-1 flex items-center justify-between gap-1 text-[10px] font-mono-tabular text-slate-600 border-t border-slate-200/80 pt-1">
                <span>Rad: {cloudCounts.byProdi.radiologi.students}</span>
                <span>TRP: {cloudCounts.byProdi.trp.students}</span>
              </div>
            )}
          </div>
          <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
            <div className="text-[11px] font-medium text-slate-500">Penguji di Server</div>
            <div className="text-base font-bold font-mono-tabular text-slate-900">
              {cloudCounts ? cloudCounts.examiners : '—'}
            </div>
            <div className="mt-1 text-[10px] text-slate-500 border-t border-slate-200/80 pt-1">
              Lintas Prodi
            </div>
          </div>
          <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
            <div className="text-[11px] font-medium text-slate-500">Soal di Server</div>
            <div className="text-base font-bold font-mono-tabular text-slate-900">
              {cloudCounts ? cloudCounts.questions : '—'}
            </div>
            {cloudCounts?.byProdi && (
              <div className="mt-1 flex items-center justify-between gap-1 text-[10px] font-mono-tabular text-slate-600 border-t border-slate-200/80 pt-1">
                <span>Rad: {cloudCounts.byProdi.radiologi.questions}</span>
                <span>TRP: {cloudCounts.byProdi.trp.questions}</span>
              </div>
            )}
          </div>
          <div className="bg-slate-50 border border-slate-200 rounded-lg px-3 py-2">
            <div className="text-[11px] font-medium text-slate-500">Nilai di Server</div>
            <div className="text-base font-bold font-mono-tabular text-teal-700">
              {cloudCounts ? cloudCounts.scores : '—'}
            </div>
            {cloudCounts?.byProdi && (
              <div className="mt-1 flex items-center justify-between gap-1 text-[10px] font-mono-tabular text-slate-600 border-t border-slate-200/80 pt-1">
                <span>Rad: {cloudCounts.byProdi.radiologi.scores}</span>
                <span>TRP: {cloudCounts.byProdi.trp.scores}</span>
              </div>
            )}
          </div>
        </div>

        {/* Action Buttons */}
        <div className="lg:col-span-6 flex flex-wrap items-center lg:justify-end gap-2">
          <label className="inline-flex items-center gap-2 px-3 py-2 rounded-lg bg-slate-50 border border-slate-200 text-xs font-medium text-slate-700 cursor-pointer">
            <input
              type="checkbox"
              checked={autoSyncEnabled}
              onChange={(e) => onToggleAutoSync(e.target.checked)}
              className="rounded border-slate-300 text-teal-700 focus:ring-teal-600"
            />
            <span>Auto-Sync (5 mnt)</span>
          </label>

          <button
            type="button"
            disabled={busy || !canRunOperationalSync}
            onClick={onSyncNow}
            className="min-h-10 px-3.5 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer"
          >
            {syncing ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Upload className="w-3.5 h-3.5" />
            )}
            <span>{syncing ? 'Menyimpan...' : 'Simpan ke PocketBase'}</span>
          </button>

          <button
            type="button"
            disabled={busy || !canRunOperationalSync}
            onClick={onRestoreFromCloud}
            className="min-h-10 px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
          >
            {restoring ? (
              <RefreshCw className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            <span>{restoring ? 'Memuat...' : 'Muat dari PocketBase'}</span>
          </button>

          {confirmClear ? (
            <div className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-red-50 border border-red-200">
              <span className="text-[11px] font-semibold text-red-800">
                Reset semua data lokal &amp; PocketBase?
              </span>
              <button
                type="button"
                disabled={busy || !canRunAdminReset}
                onClick={async () => {
                  await onClearLocalAndCloud();
                  setConfirmClear(false);
                }}
                className="px-2 py-1 rounded bg-red-700 text-white text-[11px] font-semibold cursor-pointer"
              >
                {clearing ? 'Mereset...' : 'Ya, Reset'}
              </button>
              <button
                type="button"
                onClick={() => setConfirmClear(false)}
                className="px-1.5 py-1 text-[11px] text-slate-600 cursor-pointer"
              >
                Batal
              </button>
            </div>
          ) : (
            <button
              type="button"
              disabled={busy || !canRunAdminReset}
              onClick={() => setConfirmClear(true)}
              title={
                canRunAdminReset
                  ? 'Hapus dan reset semua data lokal & PocketBase'
                  : 'Memerlukan login akun Admin PocketBase untuk reset data'
              }
              className="min-h-10 px-3 py-2 rounded-lg border border-red-200 bg-red-50 hover:bg-red-100 disabled:opacity-50 text-xs font-semibold text-red-700 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RotateCcw className="w-3.5 h-3.5" />
              <span>Reset Data ke Kondisi Awal</span>
            </button>
          )}
        </div>
      </div>

      {/* Sync Timestamp Footer */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500">
        <span>
          {lastSyncedAt
            ? `Sinkronisasi terakhir: ${formatTime(lastSyncedAt)}`
            : isConnected
              ? 'Sinkronisasi lokal aktif otomatis (interval 5 menit untuk data master & 5 detik debounce nilai penguji).'
              : 'Mode cadangan lokal (offline-first) siap menampung input nilai hingga Wi-Fi / LAN kembali terhubung.'}
        </span>
        {connectionStatus?.serverUrl && (
          <span className="font-mono-tabular">Server: {connectionStatus.serverUrl}</span>
        )}
      </div>
    </section>
  );
};

export { parseFriendlyDatabaseError };
