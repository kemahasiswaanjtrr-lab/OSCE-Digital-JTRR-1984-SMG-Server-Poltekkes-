import React, { useEffect, useMemo, useState } from 'react';
import { Clock, Database, HardDrive, RefreshCw, Server, WifiOff } from 'lucide-react';
import { CloudCounts } from '../../services/pocketbaseSync';
import {
  DatabaseTelemetrySnapshot,
  estimateDatabaseCapacity,
  subscribeTelemetry,
} from '../../services/pocketbaseTelemetry';
import { OfflineQueueState, subscribeOfflineQueue } from '../../services/offlineSyncQueue';

interface PocketBaseTelemetryChartProps {
  cloudCounts: CloudCounts | null;
  nextAutoSyncSeconds: number | null;
  autoSyncEnabled: boolean;
  onFlushOfflineQueue?: () => Promise<void>;
}

function formatNextSyncLabel(seconds: number | null, enabled: boolean): string {
  if (!enabled) return 'Auto-Sync latar belakang nonaktif';
  if (seconds === null) return 'Menunggu siklus sync 5 menit...';
  if (seconds <= 5) return 'Menjalankan sync otomatis...';
  const mins = Math.ceil(seconds / 60);
  if (seconds < 60) {
    return `Sync otomatis berikutnya dalam <1 menit (${seconds} dtk)`;
  }
  return `Sync otomatis berikutnya dalam ${mins} menit`;
}

export const PocketBaseTelemetryChart: React.FC<PocketBaseTelemetryChartProps> = ({
  cloudCounts,
  nextAutoSyncSeconds,
  autoSyncEnabled,
  onFlushOfflineQueue,
}) => {
  const [telemetry, setTelemetry] = useState<DatabaseTelemetrySnapshot | null>(null);
  const [offlineState, setOfflineState] = useState<OfflineQueueState | null>(null);

  useEffect(() => {
    const unsubTel = subscribeTelemetry(setTelemetry);
    const unsubQueue = subscribeOfflineQueue(setOfflineState);
    return () => {
      unsubTel();
      unsubQueue();
    };
  }, []);

  const capacity = useMemo(() => estimateDatabaseCapacity(cloudCounts), [cloudCounts]);

  const pendingOfflineCount = offlineState?.items.length ?? 0;

  return (
    <div className="rounded-xl border border-slate-200 bg-slate-50/70 p-3.5 space-y-3">
      {/* Header: Single Panel — Statistik Server Lokal PocketBase */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Server className="w-4 h-4 text-teal-700 shrink-0" />
          <span className="text-xs font-bold text-slate-800">
            Statistik Database On-Premise PocketBase
          </span>
          <span className="text-[11px] text-emerald-700 font-semibold hidden sm:inline">
            (Server Lokal On-Premise · Tanpa Batas Kuota)
          </span>
        </div>
        <span className="text-xs font-mono-tabular font-bold text-teal-700">
          {capacity.totalRecords} rekaman · ~{capacity.estimatedKb} KB
        </span>
      </div>

      {/* Main Content: Aktivitas Server Lokal + Ringkasan Rekaman */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-stretch">
        {/* Left: Status Tanpa Kuota & Aktivitas Sesi (8 cols) */}
        <div className="lg:col-span-8 bg-white border border-slate-200 rounded-lg p-3 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
            <div className="flex items-center gap-2 text-xs font-semibold text-slate-800">
              <span className="w-2 h-2 rounded-full bg-emerald-500" />
              <span>Server Lokal On-Premise · Tanpa Batas Kuota Harian</span>
            </div>
            <span className="text-[11px] font-mono-tabular text-slate-500">
              {telemetry?.latestPingMs ? `Latensi: ${telemetry.latestPingMs} ms` : 'LAN / Localhost'}
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5 text-[11px]">
            <div className="rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-2">
              <div className="text-slate-500 font-medium">Pembacaan Hari Ini</div>
              <div className="text-sm font-bold font-mono-tabular text-sky-700 mt-0.5">
                {(telemetry?.dailyReads ?? 0).toLocaleString('id-ID')} rekaman
              </div>
              <div className="text-[10px] text-slate-400">Tidak dibatasi kuota</div>
            </div>

            <div className="rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-2">
              <div className="text-slate-500 font-medium">Penulisan Hari Ini</div>
              <div className="text-sm font-bold font-mono-tabular text-teal-700 mt-0.5">
                {(telemetry?.dailyWrites ?? 0).toLocaleString('id-ID')} rekaman
              </div>
              <div className="text-[10px] text-slate-400">Tidak dibatasi kuota</div>
            </div>

            <div className="rounded-lg bg-slate-50 border border-slate-200/80 px-2.5 py-2">
              <div className="text-slate-500 font-medium">Estimasi Ukuran DB</div>
              <div className="text-sm font-bold font-mono-tabular text-emerald-700 mt-0.5">
                ~{capacity.estimatedKb} KB
              </div>
              <div className="text-[10px] text-slate-400">SQLite On-Premise</div>
            </div>
          </div>
        </div>

        {/* Right: Ringkasan Rekaman & Aktivitas (4 cols) */}
        <div className="lg:col-span-4 grid grid-cols-2 lg:grid-cols-1 gap-2">
          <div className="bg-white border border-slate-200 rounded-lg p-2.5 flex flex-col justify-between">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
              <HardDrive className="w-3.5 h-3.5 text-teal-700" />
              <span>Total Rekaman Permanen</span>
            </div>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span className="text-base font-bold font-mono-tabular text-slate-900">
                {capacity.totalRecords}
              </span>
              <span className="text-[11px] font-mono-tabular text-slate-500">
                ~{capacity.estimatedKb} KB
              </span>
            </div>
          </div>

          <div className="bg-white border border-slate-200 rounded-lg p-2.5 flex flex-col justify-between">
            <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
              <Database className="w-3.5 h-3.5 text-sky-700" />
              <span>Aktivitas Baca / Tulis</span>
            </div>
            <div className="mt-1 flex items-baseline justify-between gap-2">
              <span className="text-sm font-bold font-mono-tabular text-slate-900">
                {(telemetry?.dailyReads ?? 0).toLocaleString('id-ID')}B /{' '}
                {(telemetry?.dailyWrites ?? 0).toLocaleString('id-ID')}T
              </span>
              <span className="text-[11px] font-mono-tabular text-emerald-700 font-semibold">
                Unlimited
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* Bottom Status Bar: 5-Min Auto-Sync Countdown & Offline-First Queue Status */}
      <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200/80 text-[11px]">
        <div className="inline-flex items-center gap-1.5 text-slate-600 font-medium">
          <Clock className="w-3.5 h-3.5 text-teal-700 shrink-0" />
          <span>{formatNextSyncLabel(nextAutoSyncSeconds, autoSyncEnabled)}</span>
          <span className="text-slate-400">·</span>
          <span className="text-slate-500">Debounce nilai penguji: 5 dtk</span>
        </div>

        <div className="flex items-center gap-2">
          {pendingOfflineCount > 0 ? (
            <div className="inline-flex items-center gap-2 px-2.5 py-1 rounded-md bg-amber-50 border border-amber-200 text-amber-900 font-semibold">
              <WifiOff className="w-3.5 h-3.5 text-amber-700 shrink-0" />
              <span>Antrean Lokal Offline: {pendingOfflineCount} item</span>
              {onFlushOfflineQueue && (
                <button
                  type="button"
                  disabled={offlineState?.flushing}
                  onClick={() => void onFlushOfflineQueue()}
                  className="px-2 py-0.5 rounded bg-amber-700 hover:bg-amber-800 text-white text-[10px] font-bold inline-flex items-center gap-1 cursor-pointer"
                >
                  <RefreshCw
                    className={`w-3 h-3 ${offlineState?.flushing ? 'animate-spin' : ''}`}
                  />
                  <span>Unggah</span>
                </button>
              )}
            </div>
          ) : (
            <span className="text-emerald-700 font-medium">
              {offlineState?.lastFlushSummary || 'Antrean Cadangan Lokal: 0 (Semua tersinkron)'}
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
