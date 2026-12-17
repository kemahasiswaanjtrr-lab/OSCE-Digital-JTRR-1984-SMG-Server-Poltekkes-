import React, { useState } from 'react';
import { Database, Lock, Monitor, ShieldCheck, UserCheck } from 'lucide-react';
import { AppStatePayload, AuthUser, ProdiId, UserRole } from '../types/osce';
import { MonitorView } from './MonitorView';
import { ThemeToggleButton } from './ThemeToggleButton';
import { ThemeMode } from '../utils/theme';
import { ConnectionCheckResult, PbAuthUser } from '../pocketbase';
import { CloudCounts } from '../services/pocketbaseSync';
import { PocketBaseAdminPortal } from './admin/PocketBaseAdminPortal';

interface LoginViewProps {
  adminConfigured: boolean;
  theme: ThemeMode;
  onToggleTheme: () => void;
  onAuthenticated: (token: string, user: AuthUser) => void;
  pbUser: PbAuthUser | null;
  pbAuthLoading: boolean;
  connectionStatus: ConnectionCheckResult | null;
  checkingConnection: boolean;
  realtimeSyncActive: boolean;
  pbMessage: {
    type: 'success' | 'info' | 'error';
    text: string;
    detail?: string;
    suggestion?: string;
  } | null;
  pbAdminToken?: string | null;
  pbAdminState?: AppStatePayload | null;
  cloudSyncing?: boolean;
  cloudRestoring?: boolean;
  cloudClearing?: boolean;
  autoSyncEnabled?: boolean;
  lastSyncedAt?: string | null;
  cloudCounts?: CloudCounts | null;
  nextAutoSyncSeconds?: number | null;
  onToggleAutoSync?: (enabled: boolean) => void;
  onSyncNow?: () => Promise<void>;
  onRestoreFromCloud?: () => Promise<void>;
  onClearLocalAndCloud?: () => Promise<void>;
  onRefreshAdminState?: () => Promise<void>;
  onFlushOfflineQueue?: () => Promise<void>;
  onSignInPocketBase: (identity: string, password: string) => Promise<void>;
  onSignOutPocketBase: () => Promise<void>;
  onTestAndRepairConnection: () => Promise<void>;
  isSuperAdminAuthenticated: boolean;
  superAdminUser: AuthUser | null;
  superAdminToken: string | null;
  superAdminConfigured: boolean;
  onSuperAdminLogin: (username: string, password: string) => Promise<void>;
  onClaimSuperAdmin: (username: string, pin: string) => Promise<void>;
  onLogoutSuperAdmin: () => void;
}

export const LoginView: React.FC<LoginViewProps> = ({
  adminConfigured,
  theme,
  onToggleTheme,
  onAuthenticated,
  pbUser,
  pbAuthLoading,
  connectionStatus,
  checkingConnection,
  realtimeSyncActive,
  pbMessage,
  pbAdminToken = null,
  pbAdminState = null,
  cloudSyncing = false,
  cloudRestoring = false,
  cloudClearing = false,
  autoSyncEnabled = true,
  lastSyncedAt = null,
  cloudCounts = null,
  nextAutoSyncSeconds = null,
  onToggleAutoSync,
  onSyncNow,
  onRestoreFromCloud,
  onClearLocalAndCloud,
  onRefreshAdminState,
  onFlushOfflineQueue,
  onSignInPocketBase,
  onSignOutPocketBase,
  onTestAndRepairConnection,
  isSuperAdminAuthenticated,
  superAdminUser,
  superAdminToken,
  superAdminConfigured,
  onSuperAdminLogin,
  onClaimSuperAdmin,
  onLogoutSuperAdmin,
}) => {
  const [entryMode, setEntryMode] = useState<'staff' | 'pb_admin' | 'monitor'>('staff');
  const [prodiId, setProdiId] = useState<ProdiId>('radiologi');
  const [role, setRole] = useState<UserRole>(adminConfigured ? 'examiner' : 'admin');
  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const isFirstRunAdminClaim = !adminConfigured && role === 'admin';

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const endpoint = isFirstRunAdminClaim ? '/api/auth/claim-admin' : '/api/auth/login';
      const payload = isFirstRunAdminClaim
        ? { prodiId, username, pin }
        : { prodiId, role, username, pin };

      const res = await fetch(endpoint, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Gagal masuk. Periksa kembali kredensial Anda.');
        return;
      }
      onAuthenticated(data.token, data.user);
    } catch {
      setError('Tidak dapat terhubung ke server.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="road-jtrr-backdrop min-h-screen w-full bg-cover bg-center bg-no-repeat bg-fixed flex flex-col">
      {/* Clean Top Bar */}
      <header className="bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border-b border-slate-200/90 dark:border-slate-800/90 px-4 sm:px-6 lg:px-10 py-3 shadow-xs">
        <div className="w-full max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-4">
          <div className="flex items-center gap-3.5 sm:gap-4">
            <img
              src="/assets/aistudio/1_c0dece82.png"
              alt="Logo Kemenkes Poltekkes Semarang"
              className="w-16 h-16 sm:w-20 sm:h-20 object-contain shrink-0"
            />
            <div className="flex flex-col leading-tight">
              <span className="font-display font-extrabold text-base sm:text-lg tracking-tight text-slate-900">
                ROAD
              </span>
              <span className="text-xs sm:text-[13px] font-semibold text-teal-800">
                Radiology OSCE Assessment Dashboard
              </span>
              <span className="text-[11px] sm:text-xs font-medium text-slate-600">
                Jurusan Teknik Radiodiagnostik dan Radioterapi · Poltekkes Kemenkes Semarang
              </span>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg">
              <button
                type="button"
                onClick={() => setEntryMode('staff')}
                className={`px-3.5 py-2 text-sm font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  entryMode === 'staff'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                Dosen / KOC / Tim IT
              </button>
              <button
                type="button"
                onClick={() => setEntryMode('pb_admin')}
                className={`px-3.5 py-2 text-sm font-medium rounded-md transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                  entryMode === 'pb_admin'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Database className="w-4 h-4 text-teal-700" />
                <span>Admin</span>
              </button>
              <button
                type="button"
                onClick={() => setEntryMode('monitor')}
                className={`px-3.5 py-2 text-sm font-medium rounded-md transition-colors inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer ${
                  entryMode === 'monitor'
                    ? 'bg-white text-slate-900 shadow-sm'
                    : 'text-slate-600 hover:text-slate-900'
                }`}
              >
                <Monitor className="w-4 h-4" />
                <span>Monitor Rotasi &amp; Waktu</span>
              </button>
            </div>

            <ThemeToggleButton theme={theme} onToggle={onToggleTheme} />
          </div>
        </div>
      </header>

      <main
        className={`flex-1 min-h-[calc(100vh-80px)] w-full max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-10 py-6 sm:py-8 flex justify-center ${
          entryMode === 'monitor' || entryMode === 'pb_admin'
            ? 'items-start'
            : 'items-center'
        }`}
      >
        {entryMode === 'monitor' ? (
          <div className="w-full">
            <MonitorView />
          </div>
        ) : entryMode === 'pb_admin' ? (
          <div className="w-full">
            <PocketBaseAdminPortal
              pbUser={pbUser}
              authLoading={pbAuthLoading}
              connectionStatus={connectionStatus}
              checkingConnection={checkingConnection}
              realtimeSyncActive={realtimeSyncActive}
              pbMessage={pbMessage}
              isSuperAdminAuthenticated={isSuperAdminAuthenticated}
              superAdminUser={superAdminUser}
              superAdminToken={superAdminToken}
              superAdminConfigured={superAdminConfigured}
              onSuperAdminLogin={onSuperAdminLogin}
              onClaimSuperAdmin={onClaimSuperAdmin}
              onLogoutSuperAdmin={onLogoutSuperAdmin}
              adminToken={pbAdminToken}
              appState={pbAdminState}
              syncing={cloudSyncing}
              restoring={cloudRestoring}
              clearing={cloudClearing}
              autoSyncEnabled={autoSyncEnabled}
              lastSyncedAt={lastSyncedAt}
              cloudCounts={cloudCounts}
              nextAutoSyncSeconds={nextAutoSyncSeconds}
              onToggleAutoSync={onToggleAutoSync}
              onSyncNow={onSyncNow}
              onRestoreFromCloud={onRestoreFromCloud}
              onClearLocalAndCloud={onClearLocalAndCloud}
              onRefreshState={onRefreshAdminState}
              onFlushOfflineQueue={onFlushOfflineQueue}
              onSignInPocketBase={onSignInPocketBase}
              onSignOutPocketBase={onSignOutPocketBase}
              onTestAndRepairConnection={onTestAndRepairConnection}
            />
          </div>
        ) : (
          <div className="w-full max-w-5xl xl:max-w-6xl grid grid-cols-1 lg:grid-cols-12 bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border border-slate-200/90 dark:border-slate-800 rounded-2xl shadow-lg shadow-slate-900/5 overflow-hidden">
            {/* Left Informational Column */}
            <div className="lg:col-span-5 bg-slate-900/90 backdrop-blur-sm text-slate-100 p-6 sm:p-8 lg:p-9 flex flex-col justify-between gap-6 lg:gap-8">
              <div className="space-y-4">
                <p className="text-xs font-semibold text-teal-300 tracking-wide">
                  ROAD · Sistem Penilaian Terintegrasi
                </p>
                <h1 className="text-2xl sm:text-3xl font-bold text-white leading-tight">
                  Radiology OSCE Assessment Dashboard
                </h1>
                <p className="text-sm text-slate-300 leading-relaxed">
                  Kelola konfigurasi stase per program studi Radiologi &amp; TRP, timer hitung mundur serentak,
                  plotting penguji, penilaian rubrik tablet-friendly, serta rekap nilai dan notifikasi
                  peserta secara real-time.
                </p>
              </div>

              <div className="space-y-3 pt-6 border-t border-slate-800 text-sm text-slate-300">
                <div className="flex items-start gap-2.5">
                  <ShieldCheck className="w-4 h-4 text-teal-400 mt-0.5 shrink-0" />
                  <span>Prodi Radiologi: 7 rotasi (6 Stase Aktif + 1 Istirahat, min. 4 stase lulus)</span>
                </div>
                <div className="flex items-start gap-2.5">
                  <UserCheck className="w-4 h-4 text-teal-400 mt-0.5 shrink-0" />
                  <span>Prodi TRP: 8 rotasi (7 Stase Aktif + 1 Istirahat, min. 4 stase lulus)</span>
                </div>
              </div>
            </div>

            {/* Right Login Form */}
            <div className="lg:col-span-7 p-6 sm:p-8 lg:p-9">
              <form onSubmit={handleSubmit} className="space-y-5">
                <div>
                  <h2 className="text-xl font-bold text-slate-900">
                    {isFirstRunAdminClaim ? 'Aktivasi Awal Admin / KOC' : 'Masuk ke Ruang OSCE'}
                  </h2>
                  <p className="text-sm text-slate-500 mt-1">
                    {isFirstRunAdminClaim
                      ? 'Belum ada akun Admin / KOC. Tetapkan Username dan PIN awal untuk mengelola sistem.'
                      : 'Pilih Program Studi dan Peran Anda, lalu masukkan Username serta PIN.'}
                  </p>
                </div>

                {/* Prodi Selection */}
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    1. Pilih Program Studi
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <button
                      type="button"
                      onClick={() => setProdiId('radiologi')}
                      className={`min-h-12 px-4 py-2.5 rounded-xl border text-left transition-colors cursor-pointer ${
                        prodiId === 'radiologi'
                          ? 'border-teal-700 bg-teal-50 text-teal-950'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <div className="text-sm font-bold">Prodi Radiologi</div>
                      <div className="text-xs text-slate-500">6 Stase Aktif · 7 Rotasi</div>
                    </button>
                    <button
                      type="button"
                      onClick={() => setProdiId('trp')}
                      className={`min-h-12 px-4 py-2.5 rounded-xl border text-left transition-colors cursor-pointer ${
                        prodiId === 'trp'
                          ? 'border-teal-700 bg-teal-50 text-teal-950'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      <div className="text-sm font-bold">Prodi TRP</div>
                      <div className="text-xs text-slate-500">7 Stase Aktif · 8 Rotasi</div>
                    </button>
                  </div>
                </div>

                {/* Role Selection */}
                <div>
                  <label className="block text-sm font-semibold text-slate-700 mb-2">
                    2. Pilih Peran
                  </label>
                  <div className="grid grid-cols-3 gap-2.5">
                    <button
                      type="button"
                      onClick={() => {
                        setRole('examiner');
                        setError(null);
                      }}
                      className={`min-h-11 px-3 py-2.5 rounded-xl border text-sm font-semibold transition-colors cursor-pointer ${
                        role === 'examiner'
                          ? 'border-slate-900 bg-slate-900 text-white'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      Dosen
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRole('admin');
                        setError(null);
                      }}
                      className={`min-h-11 px-3 py-2.5 rounded-xl border text-sm font-semibold transition-colors cursor-pointer ${
                        role === 'admin'
                          ? 'border-slate-900 bg-slate-900 text-white'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      KOC
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setRole('it');
                        setError(null);
                      }}
                      className={`min-h-11 px-3 py-2.5 rounded-xl border text-sm font-semibold transition-colors cursor-pointer ${
                        role === 'it'
                          ? 'border-slate-900 bg-slate-900 text-white'
                          : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
                      }`}
                    >
                      Tim IT
                    </button>
                  </div>
                </div>

                {/* Username & PIN */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label
                      htmlFor="login-username"
                      className="block text-sm font-semibold text-slate-700 mb-1.5"
                    >
                      Username
                    </label>
                    <input
                      id="login-username"
                      type="text"
                      required
                      autoComplete="username"
                      value={username}
                      onChange={(e) => setUsername(e.target.value)}
                      placeholder={
                        role === 'examiner' ? 'Username dosen' : role === 'admin' ? 'KOC' : 'it'
                      }
                      className="w-full min-h-11 px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                  </div>
                  <div>
                    <label
                      htmlFor="login-pin"
                      className="block text-sm font-semibold text-slate-700 mb-1.5"
                    >
                      PIN Akses
                    </label>
                    <input
                      id="login-pin"
                      type="password"
                      required
                      inputMode="numeric"
                      autoComplete="current-password"
                      value={pin}
                      onChange={(e) => setPin(e.target.value)}
                      placeholder={isFirstRunAdminClaim ? 'Buat PIN (min. 4 digit)' : 'Masukkan PIN'}
                      className="w-full min-h-11 px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-sm font-mono-tabular focus:outline-none focus:ring-2 focus:ring-teal-600"
                    />
                  </div>
                </div>

                {error && (
                  <div
                    role="alert"
                    className="p-3 rounded-xl bg-red-50 border border-red-200 text-sm text-red-800"
                  >
                    {error}
                  </div>
                )}

                <button
                  type="submit"
                  disabled={loading}
                  className="w-full min-h-12 px-5 py-3 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors cursor-pointer"
                >
                  <Lock className="w-4 h-4" />
                  <span>
                    {loading
                      ? 'Memproses...'
                      : isFirstRunAdminClaim
                      ? 'Simpan Akun Admin / KOC & Masuk'
                      : 'Masuk Sistem'}
                  </span>
                </button>
              </form>
            </div>
          </div>
        )}
      </main>
    </div>
  );
};
