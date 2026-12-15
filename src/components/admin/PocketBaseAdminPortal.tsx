import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Award,
  BookOpen,
  Check,
  Eye,
  EyeOff,
  KeyRound,
  Lock,
  LogIn,
  LogOut,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  UserCheck,
  Users,
  X,
} from 'lucide-react';
import {
  ConnectionCheckResult,
  PbAuthUser,
  parseFriendlyDatabaseError,
} from '../../pocketbase';
import {
  AdminMonitorSnapshot,
  CloudCounts,
  deleteDocFromPocketBase,
  loadAdminMonitorPortalSnapshot,
  subscribeKocAccountsFromPocketBase,
  upsertExaminerInPocketBase,
} from '../../services/pocketbaseSync';
import {
  AppStatePayload,
  AuthUser,
  KocAccount,
  KocProdiScope,
  ProdiId,
} from '../../types/osce';
import { formatIndonesianDate, isValidIsoDate } from '../../utils/osceHelpers';
import { PocketBaseSyncCard } from './PocketBaseSyncCard';

type MonitorSection = 'koc' | 'students' | 'questions' | 'examiners' | 'scores';

interface PocketBaseAdminPortalProps {
  pbUser: PbAuthUser | null;
  authLoading: boolean;
  connectionStatus: ConnectionCheckResult | null;
  checkingConnection: boolean;
  realtimeSyncActive?: boolean;
  pbMessage: {
    type: 'success' | 'info' | 'error';
    text: string;
    detail?: string;
    suggestion?: string;
  } | null;
  isSuperAdminAuthenticated: boolean;
  superAdminUser: AuthUser | null;
  superAdminToken: string | null;
  superAdminConfigured: boolean;
  onSuperAdminLogin: (username: string, password: string) => Promise<void>;
  onClaimSuperAdmin: (username: string, pin: string) => Promise<void>;
  onLogoutSuperAdmin: () => void;
  onSignInPocketBase: (identity: string, password: string) => Promise<void>;
  onSignOutPocketBase: () => Promise<void>;
  onTestAndRepairConnection: () => Promise<void>;
  adminToken?: string | null;
  appState?: AppStatePayload | null;
  syncing?: boolean;
  restoring?: boolean;
  clearing?: boolean;
  autoSyncEnabled?: boolean;
  lastSyncedAt?: string | null;
  nextAutoSyncSeconds?: number | null;
  cloudCounts?: CloudCounts | null;
  onToggleAutoSync?: (enabled: boolean) => void;
  onSyncNow?: () => Promise<void>;
  onRestoreFromCloud?: () => Promise<void>;
  onClearLocalAndCloud?: () => Promise<void>;
  onFlushOfflineQueue?: () => Promise<void>;
  onRefreshState?: () => Promise<void>;
}

export const PocketBaseAdminPortal: React.FC<PocketBaseAdminPortalProps> = ({
  pbUser,
  authLoading,
  connectionStatus,
  checkingConnection,
  realtimeSyncActive = false,
  pbMessage,
  isSuperAdminAuthenticated,
  superAdminUser,
  superAdminToken,
  superAdminConfigured,
  onSuperAdminLogin,
  onClaimSuperAdmin,
  onLogoutSuperAdmin,
  onSignInPocketBase,
  onSignOutPocketBase,
  onTestAndRepairConnection,
  adminToken = null,
  appState = null,
  syncing = false,
  restoring = false,
  clearing = false,
  autoSyncEnabled = true,
  lastSyncedAt = null,
  nextAutoSyncSeconds = null,
  cloudCounts = null,
  onToggleAutoSync,
  onSyncNow,
  onRestoreFromCloud,
  onClearLocalAndCloud,
  onFlushOfflineQueue,
}) => {
  const [activeSection, setActiveSection] = useState<MonitorSection>('koc');
  const [snapshot, setSnapshot] = useState<AdminMonitorSnapshot | null>(null);
  const [streamActive, setStreamActive] = useState(false);
  const [prodiFilter, setProdiFilter] = useState<'all' | ProdiId>('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [confirmDeleteKey, setConfirmDeleteKey] = useState<string | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [localFeedback, setLocalFeedback] = useState<{
    type: 'success' | 'error' | 'info';
    text: string;
    detail?: string;
  } | null>(null);

  // Super Admin login & first-run claim form states
  const [loginIdentity, setLoginIdentity] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [showLoginPass, setShowLoginPass] = useState(false);
  const [claimMode, setClaimMode] = useState(false);
  const [loginBusy, setLoginBusy] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);

  // KOC Account Management states (server + PocketBase koc_accounts)
  const [kocAccounts, setKocAccounts] = useState<KocAccount[]>([]);
  const [kocLoading, setKocLoading] = useState(false);
  const [kocUsername, setKocUsername] = useState('');
  const [kocFullName, setKocFullName] = useState('');
  const [kocRole, setKocRole] = useState<'admin' | 'it'>('admin');
  const [kocScope, setKocScope] = useState<KocProdiScope>('all');
  const [kocPin, setKocPin] = useState('');
  const [showKocPin, setShowKocPin] = useState(false);
  const [kocNotes, setKocNotes] = useState('');

  // Inline PIN editor for an existing KOC account
  const [editingPinId, setEditingPinId] = useState<string | null>(null);
  const [editingPinValue, setEditingPinValue] = useState('');

  // Form states for Quick Add Examiner in PocketBase
  const [exName, setExName] = useState('');
  const [exUsername, setExUsername] = useState('');

  const [snapshotLoading, setSnapshotLoading] = useState(false);

  const effectiveAdminToken = superAdminToken || adminToken;

  const fetchKocAccountsFromServer = useCallback(async () => {
    if (!isSuperAdminAuthenticated || !effectiveAdminToken) {
      setKocAccounts([]);
      return;
    }
    setKocLoading(true);
    try {
      const res = await fetch('/api/admin/koc-accounts', {
        headers: {
          Authorization: `Bearer ${effectiveAdminToken}`,
        },
      });
      if (res.ok) {
        const data = (await res.json()) as { accounts?: KocAccount[] };
        if (Array.isArray(data.accounts)) {
          setKocAccounts(data.accounts);
        }
      }
    } catch {
      // Keep current list on transient error
    } finally {
      setKocLoading(false);
    }
  }, [isSuperAdminAuthenticated, effectiveAdminToken]);

  const reloadPortalSnapshot = useCallback(async () => {
    if (!isSuperAdminAuthenticated) {
      setSnapshot(null);
      setStreamActive(false);
      return;
    }
    setSnapshotLoading(true);
    try {
      const next = await loadAdminMonitorPortalSnapshot(pbUser);
      setSnapshot(next);
      setStreamActive(true);
    } catch {
      setStreamActive(false);
    } finally {
      setSnapshotLoading(false);
    }
  }, [isSuperAdminAuthenticated, pbUser]);

  useEffect(() => {
    if (!isSuperAdminAuthenticated) {
      setSnapshot(null);
      setKocAccounts([]);
      setStreamActive(false);
      return;
    }
    void reloadPortalSnapshot();
    void fetchKocAccountsFromServer();
  }, [isSuperAdminAuthenticated, reloadPortalSnapshot, fetchKocAccountsFromServer]);

  // Real-time PocketBase subscription for koc_accounts when unlocked
  useEffect(() => {
    if (!isSuperAdminAuthenticated) return;
    const unsub = subscribeKocAccountsFromPocketBase((pbAccounts) => {
      if (pbAccounts.length > 0) {
        setKocAccounts(pbAccounts);
      }
    });
    return () => {
      unsub();
    };
  }, [isSuperAdminAuthenticated]);

  const isLive = Boolean(isSuperAdminAuthenticated && (streamActive || realtimeSyncActive));

  const groupNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const g of snapshot?.groups || []) {
      map.set(g.id, g.name);
    }
    return map;
  }, [snapshot?.groups]);

  const studentById = useMemo(() => {
    const map = new Map<string, { name: string; nim: string }>();
    for (const s of snapshot?.students || []) {
      map.set(s.id, { name: s.name, nim: s.nim });
    }
    return map;
  }, [snapshot?.students]);

  const stationNameById = useMemo(() => {
    const map = new Map<string, string>();
    if (appState?.prodiConfigs) {
      for (const pid of ['radiologi', 'trp'] as ProdiId[]) {
        for (const st of appState.prodiConfigs[pid].stations) {
          map.set(st.id, `Stase ${st.order}: ${st.name}`);
        }
      }
    }
    return map;
  }, [appState]);

  const normalizedQuery = searchTerm.trim().toLowerCase();

  const filteredStudents = useMemo(() => {
    const rows = snapshot?.students || [];
    return rows.filter((s) => {
      if (prodiFilter !== 'all' && s.prodiId !== prodiFilter) return false;
      if (!normalizedQuery) return true;
      return (
        s.nim.toLowerCase().includes(normalizedQuery) ||
        s.name.toLowerCase().includes(normalizedQuery) ||
        (s.kelas || '').toLowerCase().includes(normalizedQuery)
      );
    });
  }, [snapshot?.students, prodiFilter, normalizedQuery]);

  const filteredQuestions = useMemo(() => {
    const rows = snapshot?.questions || [];
    return rows.filter((q) => {
      if (prodiFilter !== 'all' && q.prodiId !== prodiFilter) return false;
      if (!normalizedQuery) return true;
      return (
        q.variantLabel.toLowerCase().includes(normalizedQuery) ||
        q.scenario.toLowerCase().includes(normalizedQuery) ||
        String(q.stationOrder).includes(normalizedQuery)
      );
    });
  }, [snapshot?.questions, prodiFilter, normalizedQuery]);

  const filteredExaminers = useMemo(() => {
    const rows = snapshot?.examiners || [];
    if (!normalizedQuery) return rows;
    return rows.filter(
      (ex) =>
        ex.name.toLowerCase().includes(normalizedQuery) ||
        ex.username.toLowerCase().includes(normalizedQuery)
    );
  }, [snapshot?.examiners, normalizedQuery]);

  const filteredScores = useMemo(() => {
    const rows = snapshot?.scores || [];
    return rows.filter((sc) => {
      if (prodiFilter !== 'all' && sc.prodiId !== prodiFilter) return false;
      if (!normalizedQuery) return true;
      const stu = studentById.get(sc.studentId);
      return (
        (stu?.name || '').toLowerCase().includes(normalizedQuery) ||
        (stu?.nim || '').toLowerCase().includes(normalizedQuery) ||
        sc.examinerName.toLowerCase().includes(normalizedQuery) ||
        sc.studentId.toLowerCase().includes(normalizedQuery)
      );
    });
  }, [snapshot?.scores, prodiFilter, normalizedQuery, studentById]);

  const handleSuperAdminSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!loginIdentity.trim() || !loginPassword.trim()) return;
    setLoginBusy(true);
    setLoginError(null);
    try {
      if (claimMode) {
        await onClaimSuperAdmin(loginIdentity.trim(), loginPassword.trim());
      } else {
        await onSuperAdminLogin(loginIdentity.trim(), loginPassword.trim());
      }
      setLoginPassword('');
      setClaimMode(false);
    } catch (err) {
      setLoginError(
        err instanceof Error
          ? err.message
          : 'Username atau Password/PIN Super Admin tidak valid.'
      );
    } finally {
      setLoginBusy(false);
    }
  };

  const handleCreateKocAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!effectiveAdminToken || !kocUsername.trim() || !kocFullName.trim() || kocPin.trim().length < 4) {
      return;
    }
    setActionBusy(true);
    setLocalFeedback(null);
    try {
      const res = await fetch('/api/admin/koc-accounts', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${effectiveAdminToken}`,
        },
        body: JSON.stringify({
          username: kocUsername.trim(),
          fullName: kocFullName.trim(),
          role: kocRole,
          prodiScope: kocScope,
          pin: kocPin.trim(),
          active: true,
          notes: kocNotes.trim(),
        }),
      });
      const data = (await res.json()) as { account?: KocAccount; error?: string };
      if (!res.ok) {
        setLocalFeedback({
          type: 'error',
          text: data.error || 'Gagal menambahkan akun KOC.',
        });
        return;
      }
      if (data.account) {
        setKocAccounts((prev) => [...prev.filter((a) => a.id !== data.account!.id), data.account!]);
      } else {
        await fetchKocAccountsFromServer();
      }
      setKocUsername('');
      setKocFullName('');
      setKocRole('admin');
      setKocScope('all');
      setKocPin('');
      setKocNotes('');
      setLocalFeedback({
        type: 'success',
        text: `Akun KOC "${data.account?.username || kocUsername.trim()}" berhasil ditambahkan dan disinkronkan ke PocketBase.`,
      });
    } catch {
      setLocalFeedback({
        type: 'error',
        text: 'Gagal menghubungi server aplikasi saat menyimpan akun KOC.',
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleToggleKocActive = async (item: KocAccount) => {
    if (!effectiveAdminToken) return;
    setActionBusy(true);
    setLocalFeedback(null);
    try {
      const res = await fetch(`/api/admin/koc-accounts/${encodeURIComponent(item.id)}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${effectiveAdminToken}`,
        },
        body: JSON.stringify({ active: !item.active }),
      });
      const data = (await res.json()) as { account?: KocAccount; error?: string };
      if (!res.ok) {
        setLocalFeedback({
          type: 'error',
          text: data.error || 'Gagal memperbarui status akun KOC.',
        });
        return;
      }
      if (data.account) {
        setKocAccounts((prev) => prev.map((a) => (a.id === item.id ? data.account! : a)));
      }
      setLocalFeedback({
        type: 'info',
        text: `Status akun KOC "${item.username}" diubah menjadi ${!item.active ? 'Aktif' : 'Nonaktif'}.`,
      });
    } catch {
      setLocalFeedback({
        type: 'error',
        text: 'Gagal mengubah status akun KOC.',
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleSaveKocPin = async (item: KocAccount) => {
    const cleanPin = editingPinValue.trim();
    if (!effectiveAdminToken || cleanPin.length < 4) return;
    setActionBusy(true);
    setLocalFeedback(null);
    try {
      const res = await fetch(`/api/admin/koc-accounts/${encodeURIComponent(item.id)}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${effectiveAdminToken}`,
        },
        body: JSON.stringify({ pin: cleanPin }),
      });
      const data = (await res.json()) as { account?: KocAccount; error?: string };
      if (!res.ok) {
        setLocalFeedback({
          type: 'error',
          text: data.error || 'Gagal mengubah PIN akun KOC.',
        });
        return;
      }
      if (data.account) {
        setKocAccounts((prev) => prev.map((a) => (a.id === item.id ? data.account! : a)));
      }
      setEditingPinId(null);
      setEditingPinValue('');
      setLocalFeedback({
        type: 'success',
        text: `PIN akses KOC "${item.username}" berhasil diperbarui.`,
      });
    } catch {
      setLocalFeedback({
        type: 'error',
        text: 'Gagal menghubungi server aplikasi saat memperbarui PIN.',
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleDeleteKocAccount = async (item: KocAccount) => {
    if (!effectiveAdminToken) return;
    setActionBusy(true);
    setLocalFeedback(null);
    try {
      const res = await fetch(`/api/admin/koc-accounts/${encodeURIComponent(item.id)}`, {
        method: 'DELETE',
        headers: {
          Authorization: `Bearer ${effectiveAdminToken}`,
        },
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok) {
        setLocalFeedback({
          type: 'error',
          text: data.error || 'Gagal menghapus akun KOC.',
        });
        return;
      }
      setKocAccounts((prev) => prev.filter((a) => a.id !== item.id));
      setConfirmDeleteKey(null);
      setLocalFeedback({
        type: 'info',
        text: `Akun KOC "${item.username}" telah dihapus permanen.`,
      });
    } catch {
      setLocalFeedback({
        type: 'error',
        text: 'Gagal menghapus akun KOC.',
      });
    } finally {
      setActionBusy(false);
    }
  };

  const handleAddExaminer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pbUser || !exName.trim() || !exUsername.trim()) return;
    setActionBusy(true);
    setLocalFeedback(null);
    try {
      await upsertExaminerInPocketBase(pbUser, {
        name: exName.trim(),
        username: exUsername.trim(),
      });
      setExName('');
      setExUsername('');
      await reloadPortalSnapshot();
      setLocalFeedback({
        type: 'success',
        text: 'Data penguji berhasil disimpan ke PocketBase.',
      });
    } catch (err) {
      const friendly = parseFriendlyDatabaseError(err);
      setLocalFeedback({ type: 'error', text: friendly.title, detail: friendly.detail });
    } finally {
      setActionBusy(false);
    }
  };

  const handleDeleteDoc = async (
    col: 'koc_accounts' | 'students' | 'questions' | 'examiners' | 'scores',
    docId: string
  ) => {
    setActionBusy(true);
    setLocalFeedback(null);
    try {
      await deleteDocFromPocketBase(col, docId);
      setConfirmDeleteKey(null);
      await reloadPortalSnapshot();
      setLocalFeedback({
        type: 'info',
        text: 'Rekaman berhasil dihapus dari PocketBase.',
      });
    } catch (err) {
      const friendly = parseFriendlyDatabaseError(err);
      setLocalFeedback({ type: 'error', text: friendly.title, detail: friendly.detail });
    } finally {
      setActionBusy(false);
    }
  };

  const radStudentsCount = snapshot?.counts.byProdi?.radiologi.students ?? 0;
  const trpStudentsCount = snapshot?.counts.byProdi?.trp.students ?? 0;
  const radQuestionsCount = snapshot?.counts.byProdi?.radiologi.questions ?? 0;
  const trpQuestionsCount = snapshot?.counts.byProdi?.trp.questions ?? 0;
  const radScoresCount = snapshot?.counts.byProdi?.radiologi.scores ?? 0;
  const trpScoresCount = snapshot?.counts.byProdi?.trp.scores ?? 0;

  const summaryItems: Array<{
    key: MonitorSection;
    label: string;
    count: number | string;
    prodiSplit?: { rad: number; trp: number };
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    {
      key: 'koc',
      label: 'Akun KOC',
      count: kocAccounts.length,
      icon: KeyRound,
    },
    {
      key: 'students',
      label: 'Peserta',
      count: snapshot ? snapshot.counts.students : '—',
      prodiSplit: snapshot ? { rad: radStudentsCount, trp: trpStudentsCount } : undefined,
      icon: Users,
    },
    {
      key: 'questions',
      label: 'Bank Soal',
      count: snapshot ? snapshot.counts.questions : '—',
      prodiSplit: snapshot ? { rad: radQuestionsCount, trp: trpQuestionsCount } : undefined,
      icon: BookOpen,
    },
    {
      key: 'examiners',
      label: 'Penguji',
      count: snapshot ? snapshot.counts.examiners : '—',
      icon: UserCheck,
    },
    {
      key: 'scores',
      label: 'Hasil Ujian',
      count: snapshot ? snapshot.counts.scores : '—',
      prodiSplit: snapshot ? { rad: radScoresCount, trp: trpScoresCount } : undefined,
      icon: Award,
    },
  ];

  const feedbackBanner: {
    type: 'success' | 'info' | 'error';
    text: string;
    detail?: string;
    suggestion?: string;
  } | null = localFeedback || pbMessage;

  if (!isSuperAdminAuthenticated) {
    return (
      <div className="max-w-lg mx-auto py-4">
        <section className="bg-white border border-slate-200 rounded-2xl p-6 sm:p-8 shadow-xs space-y-5">
          <div className="text-center space-y-2">
            <div className="w-12 h-12 rounded-2xl bg-slate-900 text-white flex items-center justify-center mx-auto">
              <Lock className="w-6 h-6" />
            </div>
            <h2 className="text-lg font-bold text-slate-900">
              {claimMode ? 'Aktivasi PIN Super Admin Awal' : 'Login Super Admin'}
            </h2>
            <p className="text-xs sm:text-sm text-slate-500">
              {claimMode
                ? 'Buat Username & Password/PIN Super Admin untuk mengunci panel pengaturan server dan manajemen akun KOC.'
                : 'Halaman Admin dikunci. Masukkan kredensial Super Admin (ADMIN_USERNAME & ADMIN_PIN atau akun Superuser PocketBase) untuk mengakses pengaturan server, statistik database, dan manajemen akun KOC.'}
            </p>
          </div>

          {loginError && (
            <div className="p-3 rounded-xl border border-red-200 bg-red-50 text-xs text-red-700 font-medium">
              {loginError}
            </div>
          )}

          <form onSubmit={handleSuperAdminSubmit} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Username / Email Super Admin
              </label>
              <input
                type="text"
                required
                autoFocus
                value={loginIdentity}
                onChange={(e) => {
                  setLoginIdentity(e.target.value);
                  setLoginError(null);
                }}
                placeholder="Username Admin atau email Superuser PocketBase"
                className="w-full min-h-11 px-3.5 py-2.5 rounded-xl border border-slate-300 bg-slate-50 text-sm focus:outline-none focus:ring-2 focus:ring-teal-700"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-700 mb-1.5">
                Password / PIN Admin
              </label>
              <div className="relative">
                <input
                  type={showLoginPass ? 'text' : 'password'}
                  required
                  value={loginPassword}
                  onChange={(e) => {
                    setLoginPassword(e.target.value);
                    setLoginError(null);
                  }}
                  placeholder={claimMode ? 'Minimal 4 karakter' : 'Masukkan Password atau PIN Super Admin'}
                  className="w-full min-h-11 pl-3.5 pr-10 py-2.5 rounded-xl border border-slate-300 bg-slate-50 text-sm focus:outline-none focus:ring-2 focus:ring-teal-700"
                />
                <button
                  type="button"
                  onClick={() => setShowLoginPass((v) => !v)}
                  className="absolute right-2.5 top-1/2 -translate-y-1/2 p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                  tabIndex={-1}
                >
                  {showLoginPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                </button>
              </div>
            </div>

            <button
              type="submit"
              disabled={loginBusy || authLoading || !loginIdentity.trim() || !loginPassword.trim()}
              className="w-full min-h-11 px-5 py-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-sm font-semibold text-white inline-flex items-center justify-center gap-2 cursor-pointer"
            >
              <LogIn className="w-4 h-4" />
              <span>
                {loginBusy || authLoading
                  ? 'Memverifikasi...'
                  : claimMode
                    ? 'Simpan & Masuk Super Admin'
                    : 'Masuk Super Admin'}
              </span>
            </button>
          </form>

          {!superAdminConfigured && (
            <div className="pt-2 border-t border-slate-100 text-center">
              <button
                type="button"
                onClick={() => {
                  setClaimMode((v) => !v);
                  setLoginError(null);
                }}
                className="text-xs font-semibold text-teal-700 hover:text-teal-800 cursor-pointer"
              >
                {claimMode
                  ? 'Kembali ke Login Super Admin / PocketBase'
                  : 'Belum ada ADMIN_PIN di server? Aktivasi PIN Super Admin Awal'}
              </button>
            </div>
          )}
        </section>
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Super Admin Authenticated Header + Logout Admin Button */}
      <div className="bg-slate-900 text-white rounded-2xl px-4 sm:px-5 py-3.5 flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-xl bg-teal-600/20 border border-teal-400/30 text-teal-300 flex items-center justify-center shrink-0">
            <ShieldCheck className="w-5 h-5" />
          </div>
          <div>
            <div className="text-xs font-bold uppercase tracking-wider text-teal-300">
              Panel Super Admin Terbuka
            </div>
            <div className="text-sm font-semibold text-white">
              {superAdminUser?.username || pbUser?.email || 'Super Admin'}
            </div>
          </div>
        </div>
        <button
          type="button"
          onClick={onLogoutSuperAdmin}
          className="min-h-9 px-3.5 py-1.5 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
        >
          <LogOut className="w-3.5 h-3.5" />
          <span>Logout Admin</span>
        </button>
      </div>

      {/* On-Premise Storage + Real-Time Telemetry & LAN Sync Card (unlocked after Super Admin login) */}
      <PocketBaseSyncCard
        pbUser={pbUser}
        authLoading={authLoading}
        connectionStatus={connectionStatus}
        checkingConnection={checkingConnection}
        syncing={syncing}
        restoring={restoring}
        clearing={clearing}
        autoSyncEnabled={autoSyncEnabled}
        realtimeActive={isLive}
        lastSyncedAt={lastSyncedAt}
        nextAutoSyncSeconds={nextAutoSyncSeconds}
        cloudCounts={cloudCounts}
        actionMessage={feedbackBanner}
        actionsDisabled={!appState}
        hasAdminSession={isSuperAdminAuthenticated}
        onToggleAutoSync={(enabled) => onToggleAutoSync?.(enabled)}
        onSignInPocketBase={onSignInPocketBase}
        onSignOutPocketBase={onSignOutPocketBase}
        onTestAndRepairConnection={onTestAndRepairConnection}
        onSyncNow={onSyncNow || (async () => {})}
        onRestoreFromCloud={onRestoreFromCloud || (async () => {})}
        onClearLocalAndCloud={onClearLocalAndCloud || (async () => {})}
        onFlushOfflineQueue={onFlushOfflineQueue}
      />

      <>
        {/* 5 Summary Selector Cards (with separated Radiologi & TRP info for Peserta, Bank Soal, Hasil Ujian) */}
        <div className="flex items-center justify-between gap-2">
          <div className="text-xs font-semibold text-slate-600">
            Ringkasan Data Server PocketBase &amp; Manajemen Akun KOC
          </div>
          <button
            type="button"
            disabled={snapshotLoading || kocLoading}
            onClick={() => {
              void reloadPortalSnapshot();
              void fetchKocAccountsFromServer();
            }}
            className="min-h-8 px-3 py-1 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 disabled:opacity-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${snapshotLoading || kocLoading ? 'animate-spin' : ''}`} />
            <span>{snapshotLoading || kocLoading ? 'Memuat...' : 'Muat Ulang Data'}</span>
          </button>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
          {summaryItems.map((item) => {
            const Icon = item.icon;
            const isSelected = activeSection === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => {
                  setActiveSection(item.key);
                  setSearchTerm('');
                  setConfirmDeleteKey(null);
                }}
                className={`p-4 rounded-xl border text-left transition-colors cursor-pointer ${
                  isSelected
                    ? 'border-teal-700 bg-teal-50/70 shadow-xs'
                    : 'border-slate-200 bg-white hover:bg-slate-50'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-600">{item.label}</span>
                  <Icon
                    className={`w-4 h-4 ${isSelected ? 'text-teal-700' : 'text-slate-400'}`}
                  />
                </div>
                <div className="text-2xl font-bold font-mono-tabular text-slate-900 mt-1">
                  {item.count}
                </div>
                {item.prodiSplit ? (
                  <div className="mt-1.5 pt-1.5 border-t border-slate-200/80 grid grid-cols-2 gap-1.5 text-[11px]">
                    <div className="px-1.5 py-0.5 rounded bg-teal-50 border border-teal-200/70 text-teal-900 font-semibold font-mono-tabular">
                      Rad: {item.prodiSplit.rad}
                    </div>
                    <div className="px-1.5 py-0.5 rounded bg-indigo-50 border border-indigo-200/70 text-indigo-900 font-semibold font-mono-tabular">
                      TRP: {item.prodiSplit.trp}
                    </div>
                  </div>
                ) : (
                  <div className="text-[11px] text-slate-500 mt-1">Koleksi koc_accounts</div>
                )}
              </button>
            );
          })}
        </div>

        {/* Active Section Panel */}
        <section className="bg-white border border-slate-200 rounded-2xl p-5 space-y-4">
          {/* Search & Prodi Filter Bar for Data Sections */}
          {activeSection !== 'koc' && (
            <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div className="relative flex-1 min-w-56 max-w-sm">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  placeholder="Cari nama, NIM, atau kata kunci..."
                  className="w-full min-h-10 pl-9 pr-3 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
                />
              </div>

              {activeSection !== 'examiners' && (
                <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg">
                  {(
                    [
                      { id: 'all', label: 'Radiologi & TRP' },
                      { id: 'radiologi', label: 'Prodi Radiologi' },
                      { id: 'trp', label: 'Prodi TRP' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setProdiFilter(opt.id)}
                      className={`px-3 py-1.5 rounded-md text-xs font-semibold cursor-pointer ${
                        prodiFilter === opt.id
                          ? 'bg-white text-slate-900 shadow-xs'
                          : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 1. Manajemen Akun KOC (Koordinator OSCE) */}
          {activeSection === 'koc' && (
            <div className="space-y-5">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    Manajemen Akun KOC (Koordinator OSCE)
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Daftar akun KOC tersimpan permanen ke koleksi PocketBase <code className="font-mono bg-slate-100 px-1 rounded">koc_accounts</code> secara real-time. Login KOC di halaman depan akan memvalidasi Username, PIN, Status Aktif, dan Prodi akses dari daftar ini.
                  </p>
                </div>
              </div>

              {/* Add New KOC Account Form */}
              <form
                onSubmit={handleCreateKocAccount}
                className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 space-y-3"
              >
                <div className="text-xs font-bold text-slate-700 uppercase tracking-wide">
                  Tambah Akun KOC Baru
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5">
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                      Peran Akun
                    </label>
                    <select
                      value={kocRole}
                      onChange={(e) => setKocRole(e.target.value === 'it' ? 'it' : 'admin')}
                      className="w-full min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold"
                    >
                      <option value="admin">KOC (Penuh)</option>
                      <option value="it">Tim IT (Timer &amp; Monitoring)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                      Username
                    </label>
                    <input
                      type="text"
                      required
                      value={kocUsername}
                      onChange={(e) => setKocUsername(e.target.value)}
                      placeholder={kocRole === 'it' ? 'mis. it_osce' : 'mis. koc_rad1'}
                      className="w-full min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-mono-tabular"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                      Nama Lengkap / Keterangan Prodi
                    </label>
                    <input
                      type="text"
                      required
                      value={kocFullName}
                      onChange={(e) => setKocFullName(e.target.value)}
                      placeholder={
                        kocRole === 'it' ? 'mis. Tim IT Ruang Kontrol' : 'mis. Koordinator OSCE Radiologi'
                      }
                      className="w-full min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs"
                    />
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                      Prodi Akses
                    </label>
                    <select
                      value={kocScope}
                      onChange={(e) => setKocScope(e.target.value as KocProdiScope)}
                      className="w-full min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold"
                    >
                      <option value="all">Semua Prodi (Radiologi &amp; TRP)</option>
                      <option value="radiologi">Prodi Radiologi</option>
                      <option value="trp">Prodi TRP</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                      PIN Akses (Min. 4 karakter)
                    </label>
                    <div className="relative">
                      <input
                        type={showKocPin ? 'text' : 'password'}
                        required
                        minLength={4}
                        value={kocPin}
                        onChange={(e) => setKocPin(e.target.value)}
                        placeholder={kocRole === 'it' ? 'PIN Tim IT' : 'PIN KOC baru'}
                        className="w-full min-h-9 pl-3 pr-8 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-mono-tabular"
                      />
                      <button
                        type="button"
                        onClick={() => setShowKocPin((v) => !v)}
                        className="absolute right-2 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-700 cursor-pointer"
                        tabIndex={-1}
                      >
                        {showKocPin ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                      </button>
                    </div>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <input
                    type="text"
                    value={kocNotes}
                    onChange={(e) => setKocNotes(e.target.value)}
                    placeholder="Catatan tambahan / shift (opsional)"
                    className="flex-1 min-w-44 min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs"
                  />
                  <button
                    type="submit"
                    disabled={
                      actionBusy ||
                      !kocUsername.trim() ||
                      !kocFullName.trim() ||
                      kocPin.trim().length < 4
                    }
                    className="min-h-9 px-4 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Tambah Akun KOC</span>
                  </button>
                </div>
              </form>

              {kocAccounts.length === 0 && (
                <div className="p-3.5 rounded-xl border border-amber-200 bg-amber-50 text-xs text-amber-900">
                  Belum ada akun KOC kustom di koleksi <code className="font-mono font-semibold">koc_accounts</code>. Saat daftar kosong (instalasi awal), halaman depan masih menerima akun KOC standar bawaan. Segera tambahkan akun KOC di atas untuk mengaktifkan kontrol akses terperinci.
                </div>
              )}

              {/* Registered KOC Accounts Table */}
              <div className="overflow-x-auto border border-slate-200 rounded-xl">
                <table className="w-full text-xs text-left border-collapse">
                  <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                    <tr>
                      <th className="px-3.5 py-2.5">Username</th>
                      <th className="px-3.5 py-2.5">Nama Lengkap / Keterangan Prodi</th>
                      <th className="px-3.5 py-2.5">Prodi Akses</th>
                      <th className="px-3.5 py-2.5">PIN</th>
                      <th className="px-3.5 py-2.5">Status Aktif</th>
                      <th className="px-3.5 py-2.5 text-right">Aksi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {kocAccounts.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-8 text-center text-slate-400">
                          Belum ada akun KOC terdaftar di koleksi <code className="font-mono">koc_accounts</code>.
                        </td>
                      </tr>
                    ) : (
                      kocAccounts.map((item) => {
                        const isEditingThisPin = editingPinId === item.id;
                        return (
                          <tr key={item.id} className="hover:bg-slate-50/70">
                            <td className="px-3.5 py-2.5 font-mono-tabular font-bold text-slate-900 whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <span>{item.username}</span>
                                <span
                                  className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                    item.role === 'it'
                                      ? 'bg-sky-50 text-sky-800 border border-sky-200'
                                      : 'bg-slate-100 text-slate-700 border border-slate-200'
                                  }`}
                                >
                                  {item.role === 'it' ? 'Tim IT' : 'KOC'}
                                </span>
                              </div>
                            </td>
                            <td className="px-3.5 py-2.5">
                              <div className="font-medium text-slate-900">{item.fullName}</div>
                              {item.notes && (
                                <div className="text-[11px] text-slate-500 mt-0.5">{item.notes}</div>
                              )}
                            </td>
                            <td className="px-3.5 py-2.5 whitespace-nowrap">
                              <span
                                className={`px-2 py-0.5 rounded font-semibold ${
                                  item.prodiScope === 'radiologi'
                                    ? 'bg-teal-50 text-teal-800 border border-teal-200'
                                    : item.prodiScope === 'trp'
                                      ? 'bg-indigo-50 text-indigo-800 border border-indigo-200'
                                      : 'bg-slate-100 text-slate-700 border border-slate-200'
                                }`}
                              >
                                {item.prodiScope === 'all'
                                  ? 'Semua Prodi'
                                  : item.prodiScope === 'radiologi'
                                    ? 'Prodi Radiologi'
                                    : 'Prodi TRP'}
                              </span>
                            </td>
                            <td className="px-3.5 py-2.5 whitespace-nowrap">
                              {isEditingThisPin ? (
                                <div className="inline-flex items-center gap-1.5">
                                  <input
                                    type="password"
                                    value={editingPinValue}
                                    onChange={(e) => setEditingPinValue(e.target.value)}
                                    placeholder="PIN baru"
                                    className="w-24 px-2 py-1 rounded border border-teal-500 bg-white text-xs font-mono-tabular"
                                    autoFocus
                                  />
                                  <button
                                    type="button"
                                    disabled={actionBusy || editingPinValue.trim().length < 4}
                                    onClick={() => void handleSaveKocPin(item)}
                                    className="p-1.5 rounded bg-teal-700 hover:bg-teal-800 disabled:opacity-40 text-white cursor-pointer"
                                    title="Simpan PIN baru"
                                  >
                                    <Check className="w-3.5 h-3.5" />
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditingPinId(null);
                                      setEditingPinValue('');
                                    }}
                                    className="p-1.5 rounded border border-slate-200 text-slate-500 hover:text-slate-700 cursor-pointer"
                                    title="Batal"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                </div>
                              ) : (
                                <div className="inline-flex items-center gap-2">
                                  <span className="font-mono-tabular text-slate-500 tracking-widest">
                                    {item.pinMask || '••••'}
                                  </span>
                                  <button
                                    type="button"
                                    disabled={actionBusy}
                                    onClick={() => {
                                      setEditingPinId(item.id);
                                      setEditingPinValue('');
                                    }}
                                    className="px-2 py-0.5 rounded border border-slate-200 bg-white hover:bg-slate-50 text-[11px] font-semibold text-teal-700 cursor-pointer"
                                  >
                                    Ubah PIN
                                  </button>
                                </div>
                              )}
                            </td>
                            <td className="px-3.5 py-2.5 whitespace-nowrap">
                              <button
                                type="button"
                                disabled={actionBusy}
                                onClick={() => void handleToggleKocActive(item)}
                                className={`px-2.5 py-0.5 rounded text-[11px] font-bold cursor-pointer ${
                                  item.active
                                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                    : 'bg-slate-100 text-slate-500 border border-slate-200'
                                }`}
                              >
                                {item.active ? 'Aktif' : 'Nonaktif'}
                              </button>
                            </td>
                            <td className="px-3.5 py-2.5 text-right whitespace-nowrap">
                              {confirmDeleteKey === `koc:${item.id}` ? (
                                <span className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={actionBusy}
                                    onClick={() => void handleDeleteKocAccount(item)}
                                    className="px-2.5 py-1 rounded bg-red-600 hover:bg-red-700 text-white text-[11px] font-semibold cursor-pointer"
                                  >
                                    Konfirmasi Hapus
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteKey(null)}
                                    className="px-2 py-1 rounded border border-slate-200 text-[11px] text-slate-600 cursor-pointer"
                                  >
                                    Batal
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  disabled={actionBusy}
                                  onClick={() => setConfirmDeleteKey(`koc:${item.id}`)}
                                  className="p-1.5 rounded text-slate-400 hover:text-red-600 cursor-pointer"
                                  title="Hapus akun KOC"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

            {/* 2. Peserta (Dipisahkan per Prodi: Radiologi & TRP) */}
            {activeSection === 'students' && (
              <div className="space-y-5">
                {(['radiologi', 'trp'] as ProdiId[])
                  .filter((pid) => prodiFilter === 'all' || prodiFilter === pid)
                  .map((pid) => {
                    const rows = filteredStudents.filter((s) => s.prodiId === pid);
                    const isRad = pid === 'radiologi';
                    return (
                      <div key={pid} className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`w-2.5 h-2.5 rounded-full ${
                                isRad ? 'bg-teal-600' : 'bg-indigo-600'
                              }`}
                            />
                            <h4 className="text-sm font-bold text-slate-900">
                              {isRad ? 'Prodi Radiologi' : 'Prodi TRP'}
                            </h4>
                          </div>
                          <span
                            className={`px-2.5 py-0.5 rounded-md border text-xs font-semibold font-mono-tabular ${
                              isRad
                                ? 'bg-teal-50 border-teal-200 text-teal-900'
                                : 'bg-indigo-50 border-indigo-200 text-indigo-900'
                            }`}
                          >
                            {rows.length} Peserta
                          </span>
                        </div>
                        <div className="overflow-x-auto border border-slate-200 rounded-xl">
                          <table className="w-full text-xs text-left border-collapse">
                            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                              <tr>
                                <th className="px-3.5 py-2.5">NIM</th>
                                <th className="px-3.5 py-2.5">Nama Peserta</th>
                                <th className="px-3.5 py-2.5">Kelas</th>
                                <th className="px-3.5 py-2.5">Kelompok</th>
                                <th className="px-3.5 py-2.5">Jadwal &amp; Sesi</th>
                                <th className="px-3.5 py-2.5 text-right">Aksi</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {rows.length === 0 ? (
                                <tr>
                                  <td colSpan={6} className="px-4 py-6 text-center text-slate-400">
                                    Tidak ada data peserta {isRad ? 'Prodi Radiologi' : 'Prodi TRP'}.
                                  </td>
                                </tr>
                              ) : (
                                rows.map((st) => (
                                  <tr key={st.id} className="hover:bg-slate-50/70">
                                    <td className="px-3.5 py-2.5 font-mono-tabular font-semibold text-slate-800 whitespace-nowrap">
                                      {st.nim}
                                    </td>
                                    <td className="px-3.5 py-2.5 font-medium text-slate-900">
                                      {st.name}
                                    </td>
                                    <td className="px-3.5 py-2.5 text-slate-600">
                                      {st.kelas || '-'}
                                    </td>
                                    <td className="px-3.5 py-2.5 text-slate-700">
                                      {groupNameById.get(st.groupId) || st.groupId} (#
                                      {st.orderInGroup})
                                    </td>
                                    <td className="px-3.5 py-2.5 text-slate-600 whitespace-nowrap">
                                      {isValidIsoDate(st.examDate)
                                        ? `${formatIndonesianDate(st.examDate)} · Sesi ${st.sessionNumber ?? 1}`
                                        : st.daySession || `Sesi ${st.sessionNumber ?? 1}`}
                                    </td>
                                    <td className="px-3.5 py-2.5 text-right">
                                      {confirmDeleteKey === `stu:${st.id}` ? (
                                        <span className="inline-flex items-center gap-1.5">
                                          <button
                                            type="button"
                                            disabled={actionBusy}
                                            onClick={() => void handleDeleteDoc('students', st.id)}
                                            className="px-2 py-1 rounded bg-red-600 text-white text-[11px] font-semibold cursor-pointer"
                                          >
                                            Hapus
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => setConfirmDeleteKey(null)}
                                            className="px-1.5 py-1 text-[11px] text-slate-600 cursor-pointer"
                                          >
                                            Batal
                                          </button>
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={actionBusy}
                                          onClick={() => setConfirmDeleteKey(`stu:${st.id}`)}
                                          className="p-1.5 rounded text-slate-400 hover:text-red-600 cursor-pointer"
                                          title="Hapus peserta dari PocketBase"
                                        >
                                          <Trash2 className="w-3.5 h-3.5" />
                                        </button>
                                      )}
                                    </td>
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    );
                  })}
              </div>
            )}

            {/* 3. Bank Soal (Dipisahkan per Prodi: Radiologi & TRP) */}
            {activeSection === 'questions' && (
              <div className="space-y-5">
                {(['radiologi', 'trp'] as ProdiId[])
                  .filter((pid) => prodiFilter === 'all' || prodiFilter === pid)
                  .map((pid) => {
                    const rows = filteredQuestions.filter((q) => q.prodiId === pid);
                    const isRad = pid === 'radiologi';
                    return (
                      <div key={pid} className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`w-2.5 h-2.5 rounded-full ${
                                isRad ? 'bg-teal-600' : 'bg-indigo-600'
                              }`}
                            />
                            <h4 className="text-sm font-bold text-slate-900">
                              {isRad ? 'Bank Soal Prodi Radiologi' : 'Bank Soal Prodi TRP'}
                            </h4>
                          </div>
                          <span
                            className={`px-2.5 py-0.5 rounded-md border text-xs font-semibold font-mono-tabular ${
                              isRad
                                ? 'bg-teal-50 border-teal-200 text-teal-900'
                                : 'bg-indigo-50 border-indigo-200 text-indigo-900'
                            }`}
                          >
                            {rows.length} Soal
                          </span>
                        </div>
                        <div className="overflow-x-auto border border-slate-200 rounded-xl">
                          <table className="w-full text-xs text-left border-collapse">
                            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                              <tr>
                                <th className="px-3.5 py-2.5">Stase</th>
                                <th className="px-3.5 py-2.5">Paket</th>
                                <th className="px-3.5 py-2.5">Skenario Soal</th>
                                <th className="px-3.5 py-2.5">Aspek</th>
                                <th className="px-3.5 py-2.5 text-right">Aksi</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {rows.length === 0 ? (
                                <tr>
                                  <td colSpan={5} className="px-4 py-6 text-center text-slate-400">
                                    Tidak ada bank soal {isRad ? 'Prodi Radiologi' : 'Prodi TRP'}.
                                  </td>
                                </tr>
                              ) : (
                                rows.map((q) => (
                                  <tr key={q.id} className="hover:bg-slate-50/70">
                                    <td className="px-3.5 py-2.5 font-mono-tabular font-semibold text-slate-800 whitespace-nowrap">
                                      Stase {q.stationOrder}
                                    </td>
                                    <td className="px-3.5 py-2.5 font-semibold text-slate-900 whitespace-nowrap">
                                      {q.variantLabel}
                                    </td>
                                    <td className="px-3.5 py-2.5 text-slate-600 max-w-md truncate">
                                      {q.scenario || '-'}
                                    </td>
                                    <td className="px-3.5 py-2.5 font-mono-tabular text-slate-600 whitespace-nowrap">
                                      {(q.activeAspects || []).length} aspek
                                    </td>
                                    <td className="px-3.5 py-2.5 text-right">
                                      {confirmDeleteKey === `q:${q.id}` ? (
                                        <span className="inline-flex items-center gap-1.5">
                                          <button
                                            type="button"
                                            disabled={actionBusy}
                                            onClick={() => void handleDeleteDoc('questions', q.id)}
                                            className="px-2 py-1 rounded bg-red-600 text-white text-[11px] font-semibold cursor-pointer"
                                          >
                                            Hapus
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => setConfirmDeleteKey(null)}
                                            className="px-1.5 py-1 text-[11px] text-slate-600 cursor-pointer"
                                          >
                                            Batal
                                          </button>
                                        </span>
                                      ) : (
                                        <button
                                          type="button"
                                          disabled={actionBusy}
                                          onClick={() => setConfirmDeleteKey(`q:${q.id}`)}
                                          className="p-1.5 rounded text-slate-400 hover:text-red-600 cursor-pointer"
                                          title="Hapus soal dari PocketBase"
                                        >
                                          <Trash2 className="w-3.5 h-3.5" />
                                        </button>
                                      )}
                                    </td>
                                  </tr>
                                ))
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    );
                  })}
              </div>
            )}

            {/* 4. Penguji */}
            {activeSection === 'examiners' && (
              <div className="space-y-4">
                <form
                  onSubmit={handleAddExaminer}
                  className="p-4 rounded-xl border border-slate-200 bg-slate-50/70 flex flex-wrap items-end gap-2.5"
                >
                  <div className="flex-1 min-w-48">
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                      Nama Dosen Penguji
                    </label>
                    <input
                      type="text"
                      required
                      value={exName}
                      onChange={(e) => setExName(e.target.value)}
                      placeholder="mis. Dr. Budi Santoso, M.Tr.Rad"
                      className="w-full min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs"
                    />
                  </div>
                  <div className="w-48">
                    <label className="block text-[11px] font-semibold text-slate-600 mb-1">
                      Username Penguji
                    </label>
                    <input
                      type="text"
                      required
                      value={exUsername}
                      onChange={(e) => setExUsername(e.target.value)}
                      placeholder="mis. budi_rad"
                      className="w-full min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-mono-tabular"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={actionBusy || !exName.trim() || !exUsername.trim()}
                    className="min-h-9 px-4 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    <span>Tambah Penguji ke PocketBase</span>
                  </button>
                </form>

                <div className="overflow-x-auto border border-slate-200 rounded-xl">
                  <table className="w-full text-xs text-left border-collapse">
                    <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                      <tr>
                        <th className="px-3.5 py-2.5">Nama Penguji</th>
                        <th className="px-3.5 py-2.5">Username</th>
                        <th className="px-3.5 py-2.5">ID Rekaman</th>
                        <th className="px-3.5 py-2.5 text-right">Aksi</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100">
                      {filteredExaminers.length === 0 ? (
                        <tr>
                          <td colSpan={4} className="px-4 py-8 text-center text-slate-400">
                            Belum ada data dosen penguji tersimpan di PocketBase.
                          </td>
                        </tr>
                      ) : (
                        filteredExaminers.map((ex) => (
                          <tr key={ex.id} className="hover:bg-slate-50/70">
                            <td className="px-3.5 py-2.5 font-semibold text-slate-900">{ex.name}</td>
                            <td className="px-3.5 py-2.5 font-mono-tabular text-teal-800">
                              {ex.username}
                            </td>
                            <td className="px-3.5 py-2.5 font-mono-tabular text-slate-500">
                              {ex.id}
                            </td>
                            <td className="px-3.5 py-2.5 text-right">
                              {confirmDeleteKey === `ex:${ex.id}` ? (
                                <span className="inline-flex items-center gap-1.5">
                                  <button
                                    type="button"
                                    disabled={actionBusy}
                                    onClick={() => void handleDeleteDoc('examiners', ex.id)}
                                    className="px-2 py-1 rounded bg-red-600 text-white text-[11px] font-semibold cursor-pointer"
                                  >
                                    Hapus
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteKey(null)}
                                    className="px-1.5 py-1 text-[11px] text-slate-600 cursor-pointer"
                                  >
                                    Batal
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  disabled={actionBusy}
                                  onClick={() => setConfirmDeleteKey(`ex:${ex.id}`)}
                                  className="p-1.5 rounded text-slate-400 hover:text-red-600 cursor-pointer"
                                  title="Hapus penguji dari PocketBase"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              )}
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {/* 5. Hasil Ujian (Dipisahkan per Prodi: Radiologi & TRP) */}
            {activeSection === 'scores' && (
              <div className="space-y-5">
                {(['radiologi', 'trp'] as ProdiId[])
                  .filter((pid) => prodiFilter === 'all' || prodiFilter === pid)
                  .map((pid) => {
                    const rows = filteredScores.filter((sc) => sc.prodiId === pid);
                    const isRad = pid === 'radiologi';
                    return (
                      <div key={pid} className="space-y-2">
                        <div className="flex items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span
                              className={`w-2.5 h-2.5 rounded-full ${
                                isRad ? 'bg-teal-600' : 'bg-indigo-600'
                              }`}
                            />
                            <h4 className="text-sm font-bold text-slate-900">
                              {isRad ? 'Hasil Ujian Prodi Radiologi' : 'Hasil Ujian Prodi TRP'}
                            </h4>
                          </div>
                          <span
                            className={`px-2.5 py-0.5 rounded-md border text-xs font-semibold font-mono-tabular ${
                              isRad
                                ? 'bg-teal-50 border-teal-200 text-teal-900'
                                : 'bg-indigo-50 border-indigo-200 text-indigo-900'
                            }`}
                          >
                            {rows.length} Nilai
                          </span>
                        </div>
                        <div className="overflow-x-auto border border-slate-200 rounded-xl">
                          <table className="w-full text-xs text-left border-collapse">
                            <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                              <tr>
                                <th className="px-3.5 py-2.5">Peserta</th>
                                <th className="px-3.5 py-2.5">Stase</th>
                                <th className="px-3.5 py-2.5">Penguji</th>
                                <th className="px-3.5 py-2.5 text-right">Nilai</th>
                                <th className="px-3.5 py-2.5 text-center">Global</th>
                                <th className="px-3.5 py-2.5">Status</th>
                                <th className="px-3.5 py-2.5 text-right">Aksi</th>
                              </tr>
                            </thead>
                            <tbody className="divide-y divide-slate-100">
                              {rows.length === 0 ? (
                                <tr>
                                  <td colSpan={7} className="px-4 py-6 text-center text-slate-400">
                                    Belum ada hasil penilaian ujian{' '}
                                    {isRad ? 'Prodi Radiologi' : 'Prodi TRP'}.
                                  </td>
                                </tr>
                              ) : (
                                rows.map((sc) => {
                                  const stu = studentById.get(sc.studentId);
                                  return (
                                    <tr key={sc.pbDocId} className="hover:bg-slate-50/70">
                                      <td className="px-3.5 py-2.5">
                                        <div className="font-semibold text-slate-900">
                                          {stu ? stu.name : sc.studentId}
                                        </div>
                                        {stu && (
                                          <div className="text-[11px] font-mono-tabular text-slate-500">
                                            {stu.nim}
                                          </div>
                                        )}
                                      </td>
                                      <td className="px-3.5 py-2.5 text-slate-700">
                                        {stationNameById.get(sc.stationId) || sc.stationId}
                                      </td>
                                      <td className="px-3.5 py-2.5 text-slate-600">
                                        {sc.examinerName || sc.examinerId}
                                      </td>
                                      <td className="px-3.5 py-2.5 text-right font-mono-tabular font-bold text-slate-900">
                                        {sc.finalScore.toFixed(1)}
                                      </td>
                                      <td className="px-3.5 py-2.5 text-center font-mono-tabular font-semibold">
                                        {sc.globalRating || '-'}
                                      </td>
                                      <td className="px-3.5 py-2.5 whitespace-nowrap">
                                        <span
                                          className={`px-2 py-0.5 rounded text-[11px] font-bold ${
                                            sc.passedStation
                                              ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                                              : 'bg-red-50 text-red-700 border border-red-200'
                                          }`}
                                        >
                                          {sc.passedStation ? 'Lulus' : 'TL'}
                                        </span>{' '}
                                        {sc.validated && (
                                          <span className="px-1.5 py-0.5 rounded bg-teal-50 text-teal-800 text-[10px] font-semibold">
                                            Valid
                                          </span>
                                        )}
                                      </td>
                                      <td className="px-3.5 py-2.5 text-right">
                                        {confirmDeleteKey === `sc:${sc.pbDocId}` ? (
                                          <span className="inline-flex items-center gap-1.5">
                                            <button
                                              type="button"
                                              disabled={actionBusy}
                                              onClick={() =>
                                                void handleDeleteDoc('scores', sc.pbDocId)
                                              }
                                              className="px-2 py-1 rounded bg-red-600 text-white text-[11px] font-semibold cursor-pointer"
                                            >
                                              Hapus
                                            </button>
                                            <button
                                              type="button"
                                              onClick={() => setConfirmDeleteKey(null)}
                                              className="px-1.5 py-1 text-[11px] text-slate-600 cursor-pointer"
                                            >
                                              Batal
                                            </button>
                                          </span>
                                        ) : (
                                          <button
                                            type="button"
                                            disabled={actionBusy}
                                            onClick={() =>
                                              setConfirmDeleteKey(`sc:${sc.pbDocId}`)
                                            }
                                            className="p-1.5 rounded text-slate-400 hover:text-red-600 cursor-pointer"
                                            title="Hapus nilai dari PocketBase"
                                          >
                                            <Trash2 className="w-3.5 h-3.5" />
                                          </button>
                                        )}
                                      </td>
                                    </tr>
                                  );
                                })
                              )}
                            </tbody>
                          </table>
                        </div>
                      </div>
                    );
                  })}
              </div>
            )}
          </section>
      </>
    </div>
  );
};
