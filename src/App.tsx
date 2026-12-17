import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Bell,
  BookOpen,
  Calendar,
  ChevronDown,
  ChevronUp,
  ClipboardCheck,
  Clock,
  Globe,
  LogOut,
  Settings,
  Table2,
  UserCheck,
  UserCog,
  Users,
} from 'lucide-react';
import {
  AppStatePayload,
  AuthUser,
  EXAM_SESSION_NUMBERS,
  ParticipantNotification,
  PauseIncidentLog,
  ProdiConfig,
  ProdiId,
  QuestionPackageMode,
  ScoreRecord,
  TimerState,
  VoiceAnnouncementMode,
  VoiceLanguage,
} from './types/osce';
import {
  formatIndonesianDate,
  getItemExamDate,
  getItemSessionNumber,
  getTodayIsoDate,
  isValidIsoDate,
  matchesExamSchedule,
  normalizeEnabledSessions,
  normalizeQuestionPackage,
  parseFlexibleExamDate,
  sortGroupsChronologically,
} from './utils/osceHelpers';
import { LoginView } from './components/LoginView';
import { TimerBanner } from './components/TimerBanner';
import { ProdiStationSettings } from './components/admin/ProdiStationSettings';
import { QuestionBankManager } from './components/admin/QuestionBankManager';
import { StudentGroupingManager } from './components/admin/StudentGroupingManager';
import { ExaminerPlottingManager } from './components/admin/ExaminerPlottingManager';
import { LiveRecapMatrix } from './components/admin/LiveRecapMatrix';
import { QuestionEvaluationManager } from './components/admin/QuestionEvaluationManager';
import { LiveStationExaminerPanel } from './components/admin/LiveStationExaminerPanel';
import { LiveParticipantControlList } from './components/admin/LiveParticipantControlList';
import { KocPauseAlertPanel } from './components/admin/KocPauseAlertPanel';
import {
  ConnectionCheckResult,
  PbAuthUser,
  parseFriendlyDatabaseError,
  pb,
  repairConnection,
  signInPocketBaseAdmin,
  signOutPocketBaseAdmin,
  subscribePbAuthUser,
  testConnection,
} from './pocketbase';
import {
  CloudCounts,
  clearCloudMasterDataInPocketBase,
  fetchCloudCounts,
  loadAppStateFromPocketBase,
  mergeAppStatesForRecovery,
  saveExaminerPlottingToPocketBase,
  saveGroupScheduleToPocketBase,
  saveProdiActiveScheduleToPocketBase,
  subscribeKocFilteredScoresFromPocketBase,
  subscribePauseLogsFromPocketBase,
  syncAppStateToPocketBase,
  syncRuntimeTimerToPocketBase,
  upsertPauseLogToPocketBase,
  upsertSingleScoreToPocketBase,
} from './services/pocketbaseSync';
import { MASTER_AUTO_SYNC_INTERVAL_MS } from './services/pocketbaseTelemetry';
import { flushOfflineQueue } from './services/offlineSyncQueue';
import { ExaminerWorkspace } from './components/examiner/ExaminerWorkspace';
import { ThemeToggleButton } from './components/ThemeToggleButton';
import { playNotificationChime, playOsceBell } from './utils/audioBell';
import {
  AdminTabKey,
  ThemeMode,
  applyTheme,
  getInitialAdminProdi,
  getInitialAdminTab,
  getInitialTheme,
  saveAdminProdi,
  saveAdminTab,
} from './utils/theme';

type AdminTab = AdminTabKey;

function upsertPauseLogInList(
  existingList: PauseIncidentLog[] | undefined,
  incoming: PauseIncidentLog
): PauseIncidentLog[] {
  const list = Array.isArray(existingList) ? [...existingList] : [];
  const idx = list.findIndex((item) => item.id === incoming.id);
  if (idx >= 0) {
    const current = list[idx];
    const currentUpdated = new Date(current.updatedAt || current.pausedAt).getTime() || 0;
    const incomingUpdated = new Date(incoming.updatedAt || incoming.pausedAt).getTime() || 0;
    if (incomingUpdated >= currentUpdated) {
      list[idx] = incoming;
    }
    return list;
  }
  return [incoming, ...list].slice(0, 200);
}

export default function App() {
  const [authStatusLoaded, setAuthStatusLoaded] = useState(false);
  const [adminConfigured, setAdminConfigured] = useState(true);
  const [token, setToken] = useState<string | null>(null);
  const [user, setUser] = useState<AuthUser | null>(null);
  const [appState, setAppState] = useState<AppStatePayload | null>(null);
  const [theme, setTheme] = useState<ThemeMode>(() => getInitialTheme());
  const [adminTab, setAdminTab] = useState<AdminTab>(() => getInitialAdminTab());
  const [adminWorkspaceProdi, setAdminWorkspaceProdi] = useState<ProdiId>(() =>
    getInitialAdminProdi('radiologi')
  );
  const [selectedExaminerSlotKey, setSelectedExaminerSlotKey] = useState<string>('');
  const [assessorName, setAssessorName] = useState<string>('');
  const [toastNotification, setToastNotification] = useState<ParticipantNotification | null>(null);
  const [showLiveOpsPanel, setShowLiveOpsPanel] = useState<boolean>(true);

  // Super Admin session state (strictly memory-only, never persisted to localStorage)
  const [superAdminConfigured, setSuperAdminConfigured] = useState(true);
  const [superAdminToken, setSuperAdminToken] = useState<string | null>(null);
  const [superAdminUser, setSuperAdminUser] = useState<AuthUser | null>(null);

  // PocketBase Auth, Connection, & On-Premise Sync State
  const [pbUser, setPbUser] = useState<PbAuthUser | null>(null);
  const [pbAuthLoading, setPbAuthLoading] = useState(true);
  const [pbAdminToken, setPbAdminToken] = useState<string | null>(null);
  const [pbAdminState, setPbAdminState] = useState<AppStatePayload | null>(null);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionCheckResult | null>(null);
  const [checkingConnection, setCheckingConnection] = useState(false);
  const [cloudSyncing, setCloudSyncing] = useState(false);
  const [cloudRestoring, setCloudRestoring] = useState(false);
  const [cloudClearing, setCloudClearing] = useState(false);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState(true);
  const [realtimeSyncActive, setRealtimeSyncActive] = useState(false);
  const [cloudBootstrapTick, setCloudBootstrapTick] = useState(0);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [cloudCounts, setCloudCounts] = useState<CloudCounts | null>(null);
  const [nextAutoSyncSeconds, setNextAutoSyncSeconds] = useState<number | null>(
    Math.round(MASTER_AUTO_SYNC_INTERVAL_MS / 1000)
  );
  const [pbMessage, setPbMessage] = useState<{
    type: 'success' | 'info' | 'error';
    text: string;
    detail?: string;
    suggestion?: string;
  } | null>(null);

  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const lastSyncedSignatureRef = useRef<string>('');
  const suppressAutoSyncRef = useRef<boolean>(false);
  const cloudBootstrappedUidRef = useRef<string | null>(null);
  const cloudBusyRef = useRef<boolean>(false);
  const syncInFlightRef = useRef<boolean>(false);
  const pendingResyncRef = useRef<boolean>(false);
  const lastLocalCloudWriteAtRef = useRef<number>(0);
  const nextAutoSyncAtRef = useRef<number>(Date.now() + MASTER_AUTO_SYNC_INTERVAL_MS);
  const lastTimerPhaseSigRef = useRef<Record<ProdiId, string>>({ radiologi: '', trp: '' });
  const seenPauseAlertIdsRef = useRef<Set<string>>(new Set());
  const appStateRef = useRef<AppStatePayload | null>(null);
  const tokenRef = useRef<string | null>(null);
  const userRef = useRef<AuthUser | null>(null);
  const pbAdminTokenRef = useRef<string | null>(null);
  const pbAdminStateRef = useRef<AppStatePayload | null>(null);
  const superAdminTokenRef = useRef<string | null>(null);

  useEffect(() => {
    appStateRef.current = appState;
  }, [appState]);

  useEffect(() => {
    tokenRef.current = token;
  }, [token]);

  useEffect(() => {
    userRef.current = user;
  }, [user]);

  useEffect(() => {
    pbAdminTokenRef.current = pbAdminToken;
  }, [pbAdminToken]);

  useEffect(() => {
    pbAdminStateRef.current = pbAdminState;
  }, [pbAdminState]);

  useEffect(() => {
    superAdminTokenRef.current = superAdminToken;
  }, [superAdminToken]);

  const computeSyncSignature = useCallback(
    (state: Partial<AppStatePayload> | null): string => {
      if (!state || !state.prodiConfigs) return '';
      const prodiConfigs = (['radiologi', 'trp'] as ProdiId[]).map((pid) => {
        const cfg = state.prodiConfigs![pid];
        return {
          prodiId: pid,
          name: cfg.name,
          shortName: cfg.shortName,
          totalRotations: cfg.totalRotations,
          restStationPosition: cfg.restStationPosition,
          defaultCapacity: cfg.defaultCapacity,
          divisor: cfg.divisor,
          passingGrade: cfg.passingGrade,
          minPassStations: cfg.minPassStations,
          examDate: cfg.examDate || '',
          enabledSessions: normalizeEnabledSessions(cfg.enabledSessions),
          activeExamDate: isValidIsoDate(cfg.activeExamDate)
            ? String(cfg.activeExamDate)
            : cfg.examDate || '',
          activeSession: typeof cfg.activeSession === 'number' ? cfg.activeSession : 1,
          activeQuestionPackage: normalizeQuestionPackage(cfg.activeQuestionPackage),
          stations: [...(cfg.stations || [])]
            .sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
            .map((st) => ({
              id: st.id,
              order: st.order,
              name: st.name,
              activeAspects: [...(st.activeAspects || [])].sort((a, b) => a - b),
              syncedFromQuestionId: st.syncedFromQuestionId || '',
              syncedQuestionLabel: st.syncedQuestionLabel || '',
              detectedExamTitle: st.detectedExamTitle || '',
              manuallyOverridden: Boolean(st.manuallyOverridden),
              liveExaminerId: st.liveExaminerId || null,
              liveExaminerName: st.liveExaminerName || null,
              liveExaminerReason: st.liveExaminerReason || null,
            })),
        };
      });

      return JSON.stringify({
        prodiConfigs,
        students: [...(state.students || [])]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((s) => ({
            id: s.id,
            nim: s.nim,
            name: s.name,
            kelas: s.kelas || '',
            prodiId: s.prodiId,
            daySession: s.daySession || '',
            examDate: s.examDate || '',
            sessionNumber: s.sessionNumber || 1,
            groupId: s.groupId || '',
            orderInGroup: s.orderInGroup || 1,
            attendanceStatus: s.attendanceStatus || 'Hadir',
            attendanceNote: s.attendanceNote || '',
            replacedFromNim: s.replacedFromNim || '',
            replacedFromName: s.replacedFromName || '',
            replacementReason: s.replacementReason || '',
          })),
        groups: [...(state.groups || [])]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((g) => ({
            id: g.id,
            name: g.name,
            prodiId: g.prodiId,
            daySession: g.daySession || '',
            examDate: g.examDate || '',
            sessionNumber: g.sessionNumber || 1,
            capacity: g.capacity || 7,
          })),
        examiners: [...(state.examiners || [])]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((e) => ({
            id: e.id,
            name: e.name,
            username: e.username,
          })),
        plotting: [...(state.plotting || [])]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((p) => ({
            id: p.id,
            prodiId: p.prodiId,
            groupId: p.groupId,
            stationId: p.stationId,
            examinerId: p.examinerId,
          })),
        examinerSchedules: [...(state.examinerSchedules || [])]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((es) => ({
            id: es.id,
            prodiId: es.prodiId,
            examinerId: es.examinerId,
            stationId: es.stationId,
            scheduleKeys: [...(es.scheduleKeys || [])].sort(),
          })),
        scores: [...(state.scores || [])]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((sc) => ({
            id: sc.id,
            prodiId: sc.prodiId,
            studentId: sc.studentId,
            stationId: sc.stationId,
            groupId: sc.groupId,
            examinerId: sc.examinerId,
            examinerName: sc.examinerName || '',
            aspectScores: Object.entries(sc.aspectScores || {}).sort(([a], [b]) =>
              a.localeCompare(b)
            ),
            totalPoints: sc.totalPoints,
            divisor: sc.divisor,
            finalScore: sc.finalScore,
            passedStation: Boolean(sc.passedStation),
            globalRating: sc.globalRating ?? null,
            globalScore: sc.globalScore ?? null,
            quickTags: [...(sc.quickTags || [])],
            notes: sc.notes || '',
            questionFeedback: sc.questionFeedback || '',
            validated: Boolean(sc.validated),
          })),
        notifications: [...(state.notifications || []).slice(0, 200)]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((n) => ({ id: n.id, readByStudent: Boolean(n.readByStudent) })),
        questionBank: [...(state.questionBank || [])]
          .sort((a, b) => a.id.localeCompare(b.id))
          .map((q) => ({
            id: q.id,
            prodiId: q.prodiId,
            stationId: q.stationId,
            stationOrder: q.stationOrder,
            variantLabel: q.variantLabel,
            scenario: q.scenario || '',
            tasks: [...(q.tasks || [])],
            activeAspects: [...(q.activeAspects || [])].sort((a, b) => a - b),
          })),
        activeQuestionIds: {
          radiologi: Object.entries(state.activeQuestionIds?.radiologi || {})
            .filter(([, v]) => Boolean(v))
            .sort(([a], [b]) => a.localeCompare(b)),
          trp: Object.entries(state.activeQuestionIds?.trp || {})
            .filter(([, v]) => Boolean(v))
            .sort(([a], [b]) => a.localeCompare(b)),
        },
        activeGroupIds: {
          radiologi: state.activeGroupIds?.radiologi || null,
          trp: state.activeGroupIds?.trp || null,
        },
      });
    },
    []
  );

  useEffect(() => {
    applyTheme(theme);
  }, [theme]);

  const handleToggleTheme = useCallback(() => {
    setTheme((prev) => (prev === 'dark' ? 'light' : 'dark'));
  }, []);

  const handleSelectAdminTab = useCallback((tab: AdminTab) => {
    setAdminTab(tab);
    saveAdminTab(tab);
  }, []);

  const handleSelectAdminProdi = useCallback((prodiId: ProdiId) => {
    setAdminWorkspaceProdi(prodiId);
    saveAdminProdi(prodiId);
  }, []);

  const fetchAuthStatus = useCallback(async (restoreSession = false) => {
    try {
      const [statusRes, sessionRes] = await Promise.all([
        fetch('/api/auth/status'),
        restoreSession
          ? fetch('/api/auth/session', { credentials: 'include' })
          : Promise.resolve(null),
      ]);
      const data = await statusRes.json();
      setAdminConfigured(Boolean(data.adminConfigured));
      setSuperAdminConfigured(Boolean(data.superAdminConfigured));

      if (sessionRes && sessionRes.ok) {
        const sessionData = await sessionRes.json();
        if (sessionData.authenticated && sessionData.token && sessionData.user) {
          const restoredUser = sessionData.user as AuthUser;
          setToken(sessionData.token);
          setUser(restoredUser);
          if (restoredUser.role === 'admin' || restoredUser.role === 'it') {
            setAdminWorkspaceProdi(getInitialAdminProdi(restoredUser.prodiId));
            if (restoredUser.role === 'it') {
              setAdminTab('timer');
            }
          } else {
            setAdminWorkspaceProdi(restoredUser.prodiId);
          }
        }
      }
    } finally {
      setAuthStatusLoaded(true);
    }
  }, []);

  useEffect(() => {
    void fetchAuthStatus(true);
  }, [fetchAuthStatus]);

  const exchangePocketBaseAdminSession = useCallback(
    async (activePbUser: PbAuthUser): Promise<string | null> => {
      try {
        const pbToken = pb.authStore.token;
        if (!pbToken) return null;
        const sessionRes = await fetch('/api/auth/pocketbase-admin-session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pbToken,
            collectionName: activePbUser.collectionName,
          }),
        });
        const sessionJson = await sessionRes.json();
        if (!sessionRes.ok || !sessionJson.token) {
          setPbAdminToken(null);
          setPbAdminState(null);
          setPbMessage({
            type: 'error',
            text:
              sessionJson.error ||
              'Sesi PocketBase tidak valid untuk membuka portal Admin OSCE.',
          });
          return null;
        }

        const adminJwt = sessionJson.token as string;
        setPbAdminToken(adminJwt);
        const stateRes = await fetch('/api/state', {
          headers: { Authorization: `Bearer ${adminJwt}` },
        });
        if (stateRes.ok) {
          const adminState = (await stateRes.json()) as AppStatePayload;
          setPbAdminState(adminState);
        }
        return adminJwt;
      } catch {
        return null;
      }
    },
    []
  );

  const handleRefreshAdminState = useCallback(async () => {
    const adminJwt = pbAdminTokenRef.current || superAdminTokenRef.current;
    if (!adminJwt) return;
    const res = await fetch('/api/state', {
      headers: { Authorization: `Bearer ${adminJwt}` },
    });
    if (res.ok) {
      const data = (await res.json()) as AppStatePayload;
      setPbAdminState(data);
    }
  }, []);

  const handleSuperAdminLogin = useCallback(async (usernameInput: string, passwordInput: string) => {
    setPbMessage(null);
    const res = await fetch('/api/auth/superadmin-login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: usernameInput, password: passwordInput }),
    });
    const data = await res.json();
    if (!res.ok || !data.token) {
      throw new Error(data.error || 'Username atau Password/PIN Super Admin tidak valid.');
    }
    if (data.pbAuth?.token && data.pbAuth?.record) {
      pb.authStore.save(data.pbAuth.token, data.pbAuth.record);
    }
    setSuperAdminToken(data.token as string);
    setSuperAdminUser(data.user as AuthUser);
    setPbAdminToken(data.token as string);
    const stateRes = await fetch('/api/state', {
      headers: { Authorization: `Bearer ${data.token}` },
    });
    if (stateRes.ok) {
      const adminState = (await stateRes.json()) as AppStatePayload;
      setPbAdminState(adminState);
    }
    try {
      const counts = await fetchCloudCounts();
      setCloudCounts(counts);
    } catch {
      // ignore counts error if PocketBase offline
    }
  }, []);

  const handleClaimSuperAdmin = useCallback(async (usernameInput: string, pinInput: string) => {
    setPbMessage(null);
    const res = await fetch('/api/auth/claim-superadmin', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: usernameInput, pin: pinInput }),
    });
    const data = await res.json();
    if (!res.ok || !data.token) {
      throw new Error(data.error || 'Gagal mengaktifkan kredensial Super Admin awal.');
    }
    setSuperAdminConfigured(true);
    setSuperAdminToken(data.token as string);
    setSuperAdminUser(data.user as AuthUser);
    setPbAdminToken(data.token as string);
    const stateRes = await fetch('/api/state', {
      headers: { Authorization: `Bearer ${data.token}` },
    });
    if (stateRes.ok) {
      const adminState = (await stateRes.json()) as AppStatePayload;
      setPbAdminState(adminState);
    }
    try {
      const counts = await fetchCloudCounts();
      setCloudCounts(counts);
    } catch {
      // ignore counts error if PocketBase offline
    }
  }, []);

  const handleLogoutSuperAdmin = useCallback(() => {
    signOutPocketBaseAdmin();
    cloudBootstrappedUidRef.current = null;
    lastSyncedSignatureRef.current = '';
    setSuperAdminToken(null);
    setSuperAdminUser(null);
    setPbAdminToken(null);
    setPbAdminState(null);
    setCloudCounts(null);
    setPbMessage(null);
  }, []);

  // Boot PocketBase connection check, public operational counts, & auth listener
  useEffect(() => {
    let active = true;
    setCheckingConnection(true);

    const runConnectionCheck = async (): Promise<ConnectionCheckResult> => {
      const res = await testConnection();
      if (!active) return res;
      setConnectionStatus(res);
      setCheckingConnection(false);
      setRealtimeSyncActive(res.connected);
      return res;
    };

    const initialConnectionPromise = runConnectionCheck();

    const unsub = subscribePbAuthUser(async (activePbUser) => {
      if (!active) return;
      if (
        activePbUser &&
        cloudBootstrappedUidRef.current &&
        cloudBootstrappedUidRef.current !== activePbUser.id
      ) {
        cloudBootstrappedUidRef.current = null;
      }
      setPbUser(activePbUser);
      setPbAuthLoading(false);

      const initialConn = await initialConnectionPromise;
      if (!active) return;

      if (activePbUser && activePbUser.verified) {
        if (superAdminTokenRef.current) {
          await exchangePocketBaseAdminSession(activePbUser);
          if (!active || !initialConn.connected) return;
          try {
            const counts = await fetchCloudCounts();
            if (active) setCloudCounts(counts);
          } catch (err) {
            if (active) {
              const friendly = parseFriendlyDatabaseError(err);
              setPbMessage({
                type: 'error',
                text: friendly.title,
                detail: friendly.detail,
                suggestion: friendly.suggestion,
              });
            }
          }
        }
      } else {
        // Keep Super Admin token if authenticated via ADMIN_PIN, otherwise clear admin state
        if (!superAdminTokenRef.current) {
          setPbAdminToken(null);
          setPbAdminState(null);
          setCloudCounts(null);
        }
      }
    });

    return () => {
      active = false;
      unsub();
    };
  }, [exchangePocketBaseAdminSession]);

  const fetchState = useCallback(async () => {
    if (!token) return;
    const res = await fetch('/api/state', {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (res.status === 401) {
      setToken(null);
      setUser(null);
      setAppState(null);
      return;
    }
    if (res.ok) {
      const data = (await res.json()) as AppStatePayload;
      setAppState(data);
    }
  }, [token]);

  // WebSocket Real-Time Sync with Auto-Reconnect (active for KOC/Examiner OR PocketBase Admin session)
  useEffect(() => {
    const wsAuthToken = token || pbAdminToken;
    if (!wsAuthToken) {
      wsRef.current?.close();
      wsRef.current = null;
      return;
    }

    let cancelled = false;

    const connect = () => {
      if (cancelled) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      wsRef.current = ws;

      ws.onopen = () => {
        ws.send(JSON.stringify({ type: 'auth', token: wsAuthToken }));
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'state:sync') {
            const payload = msg.payload as AppStatePayload;
            if (Array.isArray(payload.pauseLogs)) {
              for (const pl of payload.pauseLogs) {
                if (pl.status === 'ACTIVE') {
                  seenPauseAlertIdsRef.current.add(pl.id);
                }
              }
            }
            if (tokenRef.current) setAppState(payload);
            if (pbAdminTokenRef.current) setPbAdminState(payload);
          } else if (msg.type === 'timer:update') {
            const { prodiId, timer } = msg as { prodiId: ProdiId; timer: TimerState };
            if (tokenRef.current) {
              setAppState((prev) =>
                prev
                  ? {
                      ...prev,
                      timers: { ...prev.timers, [prodiId]: timer },
                    }
                  : prev
              );
            }
            if (pbAdminTokenRef.current) {
              setPbAdminState((prev) =>
                prev
                  ? {
                      ...prev,
                      timers: { ...prev.timers, [prodiId]: timer },
                    }
                  : prev
              );
            }
          } else if (msg.type === 'pause_log:updated') {
            const pauseLog = msg.pauseLog as PauseIncidentLog;
            if (pauseLog) {
              if (
                tokenRef.current &&
                (userRef.current?.role === 'admin' || userRef.current?.role === 'it') &&
                pauseLog.status === 'ACTIVE' &&
                !seenPauseAlertIdsRef.current.has(pauseLog.id)
              ) {
                seenPauseAlertIdsRef.current.add(pauseLog.id);
                playOsceBell('EMERGENCY_PAUSE', false);
              }
              if (tokenRef.current) {
                setAppState((prev) =>
                  prev
                    ? {
                        ...prev,
                        pauseLogs: upsertPauseLogInList(prev.pauseLogs, pauseLog),
                      }
                    : prev
                );
              }
              if (pbAdminTokenRef.current) {
                setPbAdminState((prev) =>
                  prev
                    ? {
                        ...prev,
                        pauseLogs: upsertPauseLogInList(prev.pauseLogs, pauseLog),
                      }
                    : prev
                );
              }
            }
          } else if (msg.type === 'notification:created') {
            const notif = msg.notification as ParticipantNotification;
            if (tokenRef.current) {
              if (userRef.current?.role === 'admin') {
                setToastNotification(notif);
                playNotificationChime(false);
              }
              setAppState((prev) => {
                if (!prev) return prev;
                const exists = prev.notifications.some((n) => n.id === notif.id);
                if (exists) return prev;
                return {
                  ...prev,
                  notifications: [notif, ...prev.notifications].slice(0, 500),
                };
              });
            }
            if (pbAdminTokenRef.current) {
              setPbAdminState((prev) => {
                if (!prev) return prev;
                const exists = prev.notifications.some((n) => n.id === notif.id);
                if (exists) return prev;
                return {
                  ...prev,
                  notifications: [notif, ...prev.notifications].slice(0, 500),
                };
              });
            }
          }
        } catch {
          // ignore
        }
      };

      ws.onclose = () => {
        if (!cancelled) {
          reconnectTimerRef.current = window.setTimeout(connect, 2000);
        }
      };
    };

    if (token) {
      void fetchState();
    } else if (pbAdminToken) {
      void handleRefreshAdminState();
    }
    connect();

    return () => {
      cancelled = true;
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      wsRef.current?.close();
    };
  }, [token, pbAdminToken, fetchState, handleRefreshAdminState]);

  const handleAuthenticated = (newToken: string, newUser: AuthUser) => {
    setToken(newToken);
    setUser(newUser);
    setAdminConfigured(true);
    setAdminWorkspaceProdi(newUser.prodiId);
    if (newUser.role === 'admin' || newUser.role === 'it') {
      saveAdminProdi(newUser.prodiId);
      if (newUser.role === 'it') {
        setAdminTab('timer');
      }
    }
  };

  const handleLogout = () => {
    wsRef.current?.close();
    cloudBootstrappedUidRef.current = null;
    lastSyncedSignatureRef.current = '';
    setRealtimeSyncActive(false);
    setToken(null);
    setUser(null);
    setAppState(null);
    void fetch('/api/auth/logout', { method: 'POST', credentials: 'include' }).finally(() => {
      void fetchAuthStatus(false);
    });
  };

  const handleSaveProdiConfig = async (prodiId: ProdiId, updated: ProdiConfig) => {
    if (!token) return;
    const res = await fetch(`/api/admin/prodi-config/${prodiId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(updated),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Gagal menyimpan konfigurasi.');
    }
    await fetchState();
  };

  const handleSyncStationsFromQuestions = async (prodiId: ProdiId, stationId?: string) => {
    if (!token) return;
    const res = await fetch(`/api/admin/prodi-config/${prodiId}/sync-from-questions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(stationId ? { stationId } : {}),
    });
    const data = await res.json();
    if (!res.ok) {
      throw new Error(data.error || 'Gagal menyinkronkan konfigurasi dari Bank Soal.');
    }
    await fetchState();
  };

  const handleTimerAction = async (
    prodiId: ProdiId,
    action:
      | 'start'
      | 'pause'
      | 'resume'
      | 'reset'
      | 'next_rotation'
      | 'set_rotation'
      | 'announce_prep',
    rotation?: number
  ) => {
    if (!token) return;
    const res = await fetch(`/api/admin/timer/${prodiId}/action`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ action, rotation }),
    });
    if (res.ok) {
      try {
        const data = (await res.json()) as TimerState & {
          resolvedPauseLogs?: PauseIncidentLog[];
        };
        const activeGroupId = appStateRef.current?.activeGroupIds[prodiId] ?? null;
        void syncRuntimeTimerToPocketBase(prodiId, data, activeGroupId, pbUser).catch(() => {});
        if (Array.isArray(data.resolvedPauseLogs) && data.resolvedPauseLogs.length > 0) {
          setAppState((prev) => {
            if (!prev) return prev;
            let nextPauseLogs = prev.pauseLogs || [];
            for (const rLog of data.resolvedPauseLogs!) {
              nextPauseLogs = upsertPauseLogInList(nextPauseLogs, rLog);
            }
            return { ...prev, pauseLogs: nextPauseLogs };
          });
          for (const rLog of data.resolvedPauseLogs) {
            void upsertPauseLogToPocketBase(rLog).catch(() => {});
          }
        }
      } catch {
        // non-fatal parse fallback
      }
      if (action === 'start' || action === 'reset') {
        await fetchState();
      }
    }
  };

  const handleTimerConfig = async (
    prodiId: ProdiId,
    payload: {
      readDuration: number;
      examDuration: number;
      transitionDuration: number;
      totalRotations: number;
      autoAdvanceRotation: boolean;
      voiceAnnouncementMode: VoiceAnnouncementMode;
      voiceLanguage?: VoiceLanguage;
    }
  ) => {
    if (!token) return;
    const res = await fetch(`/api/admin/timer/${prodiId}/config`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      try {
        const updatedTimer = (await res.json()) as TimerState;
        const activeGroupId = appStateRef.current?.activeGroupIds[prodiId] ?? null;
        void syncRuntimeTimerToPocketBase(prodiId, updatedTimer, activeGroupId, pbUser).catch(() => {});
      } catch {
        // non-fatal parse fallback
      }
    }
  };

  const handleSetVoiceLanguage = async (prodiId: ProdiId, voiceLanguage: VoiceLanguage) => {
    if (!token) return;
    setAppState((prev) =>
      prev
        ? {
            ...prev,
            timers: {
              ...prev.timers,
              [prodiId]: {
                ...prev.timers[prodiId],
                voiceLanguage,
              },
            },
          }
        : prev
    );
    await fetch(`/api/admin/timer/${prodiId}/config`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ voiceLanguage }),
    });
  };

  const handleEmergencyPause = async (
    prodiId: ProdiId,
    groupId: string | undefined,
    stationId: string | undefined,
    reason: string
  ) => {
    if (!token) return;
    const res = await fetch(`/api/timer/${prodiId}/emergency-pause`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        groupId,
        stationId,
        reason,
        assessorName: user?.isSharedExaminer ? assessorName : undefined,
      }),
    });
    const data = (await res.json()) as TimerState & {
      error?: string;
      activePauseLog?: PauseIncidentLog;
    };
    if (!res.ok) {
      throw new Error(data.error || 'Gagal menghentikan ujian.');
    }
    const activeGroupId = appStateRef.current?.activeGroupIds[prodiId] ?? null;
    void syncRuntimeTimerToPocketBase(prodiId, data, activeGroupId, pbUser).catch(() => {});
    if (data.activePauseLog) {
      const pauseLog = data.activePauseLog;
      setAppState((prev) =>
        prev
          ? {
              ...prev,
              pauseLogs: upsertPauseLogInList(prev.pauseLogs, pauseLog),
            }
          : prev
      );
      void upsertPauseLogToPocketBase(pauseLog).catch(() => {});
    }
  };

  const handleReplyToPauseLog = async (logId: string, message: string) => {
    if (!token) return;
    const res = await fetch(`/api/admin/pause-logs/${logId}/reply`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ message }),
    });
    const data = (await res.json()) as { error?: string; pauseLog?: PauseIncidentLog };
    if (!res.ok || !data.pauseLog) {
      throw new Error(data.error || 'Gagal mengirim balasan KOC.');
    }
    const updatedLog = data.pauseLog;
    setAppState((prev) =>
      prev
        ? {
            ...prev,
            pauseLogs: upsertPauseLogInList(prev.pauseLogs, updatedLog),
          }
        : prev
    );
    void upsertPauseLogToPocketBase(updatedLog).catch(() => {});
  };

  const handleResolvePauseLog = async (logId: string) => {
    if (!token) return;
    const res = await fetch(`/api/admin/pause-logs/${logId}/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
    });
    const data = (await res.json()) as { error?: string; pauseLog?: PauseIncidentLog };
    if (!res.ok || !data.pauseLog) {
      throw new Error(data.error || 'Gagal menyelesaikan notifikasi pause.');
    }
    const resolvedLog = data.pauseLog;
    setAppState((prev) =>
      prev
        ? {
            ...prev,
            pauseLogs: upsertPauseLogInList(prev.pauseLogs, resolvedLog),
          }
        : prev
    );
    void upsertPauseLogToPocketBase(resolvedLog).catch(() => {});
  };

  const handleSetActiveGroup = async (prodiId: ProdiId, groupId: string | null) => {
    if (!token) return;
    const res = await fetch(`/api/admin/active-group/${prodiId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ groupId }),
    });
    if (res.ok) {
      const cfg = appStateRef.current?.prodiConfigs?.[prodiId];
      if (cfg) {
        void saveProdiActiveScheduleToPocketBase(prodiId, cfg, groupId, pbUser).catch(() => {});
      }
    }
    await fetchState();
  };

  const handleSetActiveSchedule = async (
    prodiId: ProdiId,
    payload: {
      activeExamDate?: string;
      activeSession?: number;
      activeQuestionPackage?: QuestionPackageMode;
    }
  ) => {
    if (!token) return;
    const res = await fetch(`/api/admin/active-schedule/${prodiId}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });
    if (res.ok) {
      try {
        const json = (await res.json()) as {
          prodiConfig?: ProdiConfig;
          activeGroupIds?: Record<ProdiId, string | null>;
        };
        if (json.prodiConfig) {
          void saveProdiActiveScheduleToPocketBase(
            prodiId,
            json.prodiConfig,
            json.activeGroupIds?.[prodiId] ?? null,
            pbUser
          ).catch(() => {});
        }
      } catch {
        // non-fatal parse fallback
      }
    }
    await fetchState();
  };

  const handleFlushOfflineQueue = useCallback(async () => {
    const activeToken = tokenRef.current || pbAdminTokenRef.current;
    const result = await flushOfflineQueue({
      onFlushScore: async (item) => {
        const p = item.payload;
        let savedRecord = p.localScoreRecord;
        if (activeToken) {
          const res = await fetch('/api/scores', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${activeToken}`,
            },
            body: JSON.stringify({
              prodiId: p.prodiId,
              studentId: p.studentId,
              stationId: p.stationId,
              groupId: p.groupId,
              aspectScores: p.aspectScores,
              globalRating: p.globalRating,
              quickTags: p.quickTags,
              notes: p.notes,
              questionFeedback: p.questionFeedback,
              validated: p.validated,
              assessorName: p.examinerName,
            }),
          });
          if (res.ok) {
            const json = await res.json();
            if (json.record) savedRecord = json.record as ScoreRecord;
          }
        }
        if (savedRecord) {
          await upsertSingleScoreToPocketBase(savedRecord, pbUser);
        }
        return true;
      },
      onFlushGroupSchedule: async (item) => {
        const p = item.payload;
        if (activeToken) {
          await fetch(`/api/admin/groups/${p.groupId}/schedule`, {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${activeToken}`,
            },
            body: JSON.stringify({
              examDate: p.examDate,
              sessionNumber: p.sessionNumber,
            }),
          }).catch(() => {});
        }
        await saveGroupScheduleToPocketBase(
          {
            id: p.groupId,
            name: p.groupName,
            prodiId: p.prodiId,
            examDate: p.examDate,
            sessionNumber: p.sessionNumber,
            daySession: p.daySession,
            capacity: p.capacity,
          },
          pbUser
        );
        return true;
      },
      onFlushExaminerPlotting: async (item) => {
        const p = item.payload;
        if (activeToken) {
          await fetch('/api/admin/plotting/examiner-schedule', {
            method: 'PUT',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${activeToken}`,
            },
            body: JSON.stringify({
              prodiId: p.prodiId,
              examinerId: p.schedule.examinerId,
              stationId: p.schedule.stationId,
              scheduleKeys: p.schedule.scheduleKeys,
            }),
          }).catch(() => {});
        }
        await saveExaminerPlottingToPocketBase(
          p.prodiId,
          p.schedule,
          p.groupIds,
          pbUser,
          p.assignments
        );
        return true;
      },
    });

    if (result.flushed > 0) {
      setLastSyncedAt(new Date().toISOString());
      setPbMessage({
        type: 'success',
        text: `${result.flushed} item dari antrean offline berhasil diunggah otomatis ke server PocketBase.`,
      });
      if (tokenRef.current) await fetchState();
      if (pbAdminTokenRef.current) await handleRefreshAdminState();
      try {
        const counts = await fetchCloudCounts();
        setCloudCounts(counts);
      } catch {
        // ignore silent count refresh error
      }
    }
  }, [fetchState, pbUser, handleRefreshAdminState]);

  // Auto-flush offline local queue whenever LAN/Wi-Fi connection returns
  useEffect(() => {
    const onOnline = () => {
      void handleFlushOfflineQueue();
    };
    window.addEventListener('online', onOnline);
    return () => {
      window.removeEventListener('online', onOnline);
    };
  }, [handleFlushOfflineQueue]);

  const handleTestAndRepairConnection = async () => {
    setCheckingConnection(true);
    setPbMessage(null);
    const res = await repairConnection();
    setConnectionStatus(res);
    setRealtimeSyncActive(res.connected);
    setCheckingConnection(false);
    if (res.connected) {
      setPbMessage({
        type: 'success',
        text: `Koneksi server PocketBase lokal pulih (${res.serverUrl}). Sinkronisasi LAN tetap aktif.`,
      });
      try {
        const counts = await fetchCloudCounts();
        setCloudCounts(counts);
        await handleFlushOfflineQueue();
      } catch {
        // handled silently if counts fail
      }
    } else {
      setPbMessage({
        type: 'error',
        text: 'Koneksi ke Server PocketBase Lokal masih bermasalah.',
        detail: res.diagnosticMessage,
        suggestion:
          'Pastikan layanan PocketBase aktif di server lokal kampus & Wi-Fi/LAN terhubung. Nilai yang diinput tetap aman di antrean lokal (offline).',
      });
    }
  };

  const handleSignInPocketBase = async (identity: string, password: string) => {
    setPbMessage(null);
    try {
      const signedIn = await signInPocketBaseAdmin(identity, password);
      const counts = await fetchCloudCounts();
      setCloudCounts(counts);
      setPbMessage({
        type: 'success',
        text: `Berhasil terhubung ke PocketBase sebagai ${signedIn.email}.`,
      });
    } catch (err) {
      const friendly = parseFriendlyDatabaseError(err);
      setPbMessage({
        type: 'error',
        text: friendly.title,
        detail: friendly.detail,
        suggestion: friendly.suggestion,
      });
    }
  };

  const handleSignOutPocketBase = async () => {
    signOutPocketBaseAdmin();
    cloudBootstrappedUidRef.current = null;
    lastSyncedSignatureRef.current = '';
    setPbAdminToken(null);
    setPbAdminState(null);
    setPbMessage({
      type: 'info',
      text: 'Sesi Admin PocketBase ditutup. Sinkronisasi operasional LAN tetap aktif berjalan otomatis.',
    });
    try {
      const counts = await fetchCloudCounts();
      setCloudCounts(counts);
    } catch {
      // ignore
    }
  };

  const handleSyncToPocketBase = useCallback(
    async (silent = false) => {
      if (syncInFlightRef.current) {
        pendingResyncRef.current = true;
        return;
      }

      const getAuthoritativeState = () =>
        userRef.current?.role === 'admin' && appStateRef.current
          ? appStateRef.current
          : pbAdminStateRef.current;

      const initialState = getAuthoritativeState();
      if (!initialState) {
        if (!silent) {
          setPbMessage({
            type: 'info',
            text: 'Masuk sebagai KOC atau Admin PocketBase terlebih dahulu untuk mendorong perubahan master data lokal ke PocketBase.',
          });
        }
        return;
      }

      syncInFlightRef.current = true;
      cloudBusyRef.current = true;
      setCloudSyncing(true);
      if (!silent) setPbMessage(null);

      try {
        // Flush any queued offline items first so nothing is missed
        await handleFlushOfflineQueue();

        do {
          pendingResyncRef.current = false;
          const currentState = getAuthoritativeState();
          if (!currentState) break;

          const result = await syncAppStateToPocketBase(currentState, pbUser);
          lastLocalCloudWriteAtRef.current = Date.now();
          lastSyncedSignatureRef.current = computeSyncSignature(currentState);
          nextAutoSyncAtRef.current = Date.now() + MASTER_AUTO_SYNC_INTERVAL_MS;
          setNextAutoSyncSeconds(Math.round(MASTER_AUTO_SYNC_INTERVAL_MS / 1000));
          setLastSyncedAt(result.syncedAt);
          setCloudCounts(result.counts);

          const syncToken =
            userRef.current?.role === 'admin' && tokenRef.current
              ? tokenRef.current
              : pbAdminTokenRef.current;
          if (syncToken) {
            void fetch('/api/admin/mark-cloud-synced', {
              method: 'POST',
              headers: { Authorization: `Bearer ${syncToken}` },
            }).catch(() => {});
          }

          if (!silent && !pendingResyncRef.current) {
            setPbMessage({
              type: 'success',
              text: `Data berhasil disimpan permanen ke PocketBase (${result.counts.students} peserta, ${result.counts.examiners} penguji, ${result.counts.questions} soal, ${result.counts.scores} nilai).`,
            });
          }
        } while (pendingResyncRef.current);
      } catch (err) {
        if (!silent) {
          const friendly = parseFriendlyDatabaseError(err);
          setPbMessage({
            type: 'error',
            text: friendly.title,
            detail: friendly.detail,
            suggestion: friendly.suggestion,
          });
        }
      } finally {
        syncInFlightRef.current = false;
        cloudBusyRef.current = false;
        setCloudSyncing(false);
      }
    },
    [pbUser, computeSyncSignature, handleFlushOfflineQueue]
  );

  const handleRestoreFromPocketBase = async () => {
    const activeToken =
      user?.role === 'admin' && tokenRef.current ? tokenRef.current : pbAdminTokenRef.current;
    const activeState =
      user?.role === 'admin' && appStateRef.current
        ? appStateRef.current
        : pbAdminStateRef.current;

    setCloudRestoring(true);
    setPbMessage(null);
    suppressAutoSyncRef.current = true;
    cloudBusyRef.current = true;
    try {
      const fallbackConfigs: Record<ProdiId, ProdiConfig> = activeState?.prodiConfigs || {
        radiologi: {
          prodiId: 'radiologi',
          name: 'Prodi Radiologi',
          shortName: 'Radiologi',
          totalRotations: 7,
          restStationPosition: 7,
          defaultCapacity: 7,
          divisor: 12,
          passingGrade: 70,
          minPassStations: 4,
          stations: [],
        },
        trp: {
          prodiId: 'trp',
          name: 'Prodi Teknologi Radiologi Pencitraan (TRP)',
          shortName: 'TRP',
          totalRotations: 8,
          restStationPosition: 8,
          defaultCapacity: 8,
          divisor: 12,
          passingGrade: 70,
          minPassStations: 4,
          stations: [],
        },
      };

      const pbData = await loadAppStateFromPocketBase(fallbackConfigs);

      if (activeToken && activeState) {
        // Non-destructive merge ensures permanent groupSchedules & examinerPlottingSchedules are never reset
        const mergedForRestore = mergeAppStatesForRecovery(pbData, activeState);
        const res = await fetch('/api/admin/cloud-restore', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${activeToken}`,
          },
          body: JSON.stringify(mergedForRestore),
        });
        const json = await res.json();
        if (!res.ok) {
          throw new Error(json.error || 'Gagal memulihkan data ke server aplikasi.');
        }

        const stateRes = await fetch('/api/state', {
          headers: { Authorization: `Bearer ${activeToken}` },
        });
        if (stateRes.ok) {
          const refreshed = (await stateRes.json()) as AppStatePayload;
          lastSyncedSignatureRef.current = computeSyncSignature(refreshed);
          if (tokenRef.current && user?.role === 'admin') setAppState(refreshed);
          if (pbAdminTokenRef.current) setPbAdminState(refreshed);
        }

        setCloudCounts(pbData.counts);
        setLastSyncedAt(new Date().toISOString());
        setPbMessage({
          type: 'success',
          text: `Data berhasil dimuat dari PocketBase tanpa mereset jadwal kelompok & plotting (${pbData.counts.students} peserta, ${pbData.counts.examiners} penguji, ${pbData.counts.questions} soal, ${pbData.counts.scores} nilai).`,
          detail:
            json.defaultPinAssignedCount > 0
              ? `${json.defaultPinAssignedCount} penguji yang dipulihkan dari PocketBase diberi PIN default "1234" untuk keamanan.`
              : undefined,
        });
      } else {
        // Public operational read without admin login
        setCloudCounts(pbData.counts);
        setLastSyncedAt(new Date().toISOString());
        setPbMessage({
          type: 'success',
          text: `Sinkronisasi publik berhasil membaca data PocketBase (${pbData.counts.students} peserta, ${pbData.counts.examiners} penguji, ${pbData.counts.questions} soal, ${pbData.counts.scores} nilai).`,
        });
      }
    } catch (err) {
      const friendly = parseFriendlyDatabaseError(err);
      setPbMessage({
        type: 'error',
        text: friendly.title,
        detail: friendly.detail,
        suggestion: friendly.suggestion,
      });
    } finally {
      suppressAutoSyncRef.current = false;
      cloudBusyRef.current = false;
      setCloudRestoring(false);
    }
  };

  const handleResetAllData = async () => {
    const activeToken =
      user?.role === 'admin' && tokenRef.current ? tokenRef.current : pbAdminTokenRef.current;
    if (!activeToken) return;
    setCloudClearing(true);
    suppressAutoSyncRef.current = true;
    cloudBusyRef.current = true;
    try {
      const resetRes = await fetch('/api/admin/reset-data', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${activeToken}`,
        },
        body: JSON.stringify({ scope: 'all' }),
      });
      if (!resetRes.ok) {
        throw new Error('Gagal mereset data lokal.');
      }

      const stateRes = await fetch('/api/state', {
        headers: { Authorization: `Bearer ${activeToken}` },
      });
      const cleanState = stateRes.ok ? ((await stateRes.json()) as AppStatePayload) : null;
      if (cleanState) {
        if (tokenRef.current && user?.role === 'admin') setAppState(cleanState);
        if (pbAdminTokenRef.current) setPbAdminState(cleanState);
        lastSyncedSignatureRef.current = computeSyncSignature(cleanState);
      }

      if (pbUser && pbUser.verified && cleanState) {
        await clearCloudMasterDataInPocketBase(pbUser, cleanState);
        lastLocalCloudWriteAtRef.current = Date.now();
        const counts = await fetchCloudCounts();
        setCloudCounts(counts);
        setLastSyncedAt(new Date().toISOString());
        setPbMessage({
          type: 'success',
          text: 'Data peserta, penguji, soal, plotting, dan nilai berhasil direset ke kondisi awal di server aplikasi maupun PocketBase.',
        });
      } else {
        setPbMessage({
          type: 'info',
          text: 'Data peserta, penguji, soal, plotting, dan nilai di server aplikasi berhasil direset ke kondisi awal.',
        });
      }
    } catch (err) {
      const friendly = parseFriendlyDatabaseError(err);
      setPbMessage({
        type: 'error',
        text: friendly.title,
        detail: friendly.detail,
        suggestion: friendly.suggestion,
      });
    } finally {
      suppressAutoSyncRef.current = false;
      cloudBusyRef.current = false;
      setCloudClearing(false);
    }
  };

  const isAdminCloudContext =
    user?.role === 'admin' ||
    Boolean((pbAdminToken || superAdminToken) && (pbUser?.verified || superAdminToken));
  const activeAdminToken =
    user?.role === 'admin' && token ? token : pbAdminToken || superAdminToken;
  const activeAdminState =
    user?.role === 'admin' && appState ? appState : pbAdminState;

  // One-time PocketBase bootstrap hydration (works in BOTH PB Admin AND Public KOC Sync)
  useEffect(() => {
    const bootstrapKey = pbUser?.verified ? pbUser.id : 'osce_public_sync';
    if (
      !isAdminCloudContext ||
      !activeAdminToken ||
      !activeAdminState ||
      !connectionStatus?.connected ||
      cloudBootstrappedUidRef.current === bootstrapKey
    ) {
      return;
    }

    let cancelled = false;
    const bootstrapFromPocketBase = async () => {
      suppressAutoSyncRef.current = true;
      cloudBusyRef.current = true;
      setCloudRestoring(true);
      try {
        const [metaRes, pbData] = await Promise.all([
          fetch('/api/admin/cloud-sync-meta', {
            headers: { Authorization: `Bearer ${activeAdminToken}` },
          }).catch(() => null),
          loadAppStateFromPocketBase(activeAdminState.prodiConfigs),
        ]);
        if (cancelled) return;

        let hydratedFromCloud = false;
        if (metaRes && metaRes.ok) {
          const metaJson = (await metaRes.json()) as { hydratedFromCloud?: boolean };
          hydratedFromCloud = Boolean(metaJson.hydratedFromCloud);
        }

        const pbTotal =
          pbData.counts.questions +
          pbData.counts.groups +
          pbData.counts.students +
          pbData.counts.examiners +
          pbData.counts.plotting +
          pbData.counts.scores +
          pbData.counts.notifications;

        const localTotal =
          activeAdminState.questionBank.length +
          activeAdminState.groups.length +
          activeAdminState.students.length +
          activeAdminState.examiners.length +
          activeAdminState.plotting.length +
          activeAdminState.scores.length +
          activeAdminState.notifications.length;

        const pbHasData = pbTotal > 0 || pbData.hasCloudProdiConfigs;
        const pbSig = computeSyncSignature(pbData);
        const localSig = computeSyncSignature(activeAdminState);

        setCloudCounts(pbData.counts);

        if (pbHasData && localTotal === 0 && (!hydratedFromCloud || pbSig !== localSig)) {
          const res = await fetch('/api/admin/cloud-restore', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${activeAdminToken}`,
            },
            body: JSON.stringify(pbData),
          });
          if (res.ok && !cancelled) {
            const stateRes = await fetch('/api/state', {
              headers: { Authorization: `Bearer ${activeAdminToken}` },
            });
            if (stateRes.ok && !cancelled) {
              const refreshed = (await stateRes.json()) as AppStatePayload;
              lastSyncedSignatureRef.current = computeSyncSignature(refreshed);
              if (tokenRef.current && user?.role === 'admin') setAppState(refreshed);
              if (pbAdminTokenRef.current) setPbAdminState(refreshed);
              setLastSyncedAt(new Date().toISOString());
              if (pbTotal > 0) {
                setPbMessage({
                  type: 'success',
                  text: `Data permanen berhasil dipulihkan otomatis dari PocketBase (${pbData.counts.students} peserta, ${pbData.counts.examiners} penguji, ${pbData.counts.questions} soal, ${pbData.counts.scores} nilai).`,
                });
              }
            }
          }
        } else if (pbTotal > 0 && localTotal > 0 && pbSig !== localSig) {
          // Non-destructive merge ensures permanent PocketBase groupSchedules & examinerPlottingSchedules
          // are never lost on page refresh, tab switch, or cold start.
          const mergedPayload = mergeAppStatesForRecovery(pbData, activeAdminState);
          const mergedSig = computeSyncSignature(mergedPayload);
          if (mergedSig !== localSig) {
            const res = await fetch('/api/admin/cloud-restore', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${activeAdminToken}`,
              },
              body: JSON.stringify(mergedPayload),
            });
            if (res.ok && !cancelled) {
              const stateRes = await fetch('/api/state', {
                headers: { Authorization: `Bearer ${activeAdminToken}` },
              });
              if (stateRes.ok && !cancelled) {
                const refreshed = (await stateRes.json()) as AppStatePayload;
                lastSyncedSignatureRef.current = '';
                if (tokenRef.current && user?.role === 'admin') setAppState(refreshed);
                if (pbAdminTokenRef.current) setPbAdminState(refreshed);
                setLastSyncedAt(new Date().toISOString());
              }
            }
          } else {
            lastSyncedSignatureRef.current = '';
          }
        } else if (pbTotal === 0 && (localTotal > 0 || !pbData.hasCloudProdiConfigs)) {
          // Brand-new or empty PocketBase database:
          // Immediately persist all existing local exam data & settings permanently to PocketBase.
          const pushed = await syncAppStateToPocketBase(activeAdminState, pbUser);
          if (!cancelled) {
            lastLocalCloudWriteAtRef.current = Date.now();
            lastSyncedSignatureRef.current = localSig;
            setCloudCounts(pushed.counts);
            setLastSyncedAt(pushed.syncedAt);
            void fetch('/api/admin/mark-cloud-synced', {
              method: 'POST',
              headers: { Authorization: `Bearer ${activeAdminToken}` },
            }).catch(() => {});
            setPbMessage({
              type: 'success',
              text: `Seluruh data & pengaturan ujian berhasil disimpan permanen ke PocketBase (${pushed.counts.students} peserta, ${pushed.counts.examiners} penguji, ${pushed.counts.questions} soal, ${pushed.counts.scores} nilai).`,
            });
          }
        } else {
          lastSyncedSignatureRef.current = pbSig === localSig ? localSig : '';
          if (pbSig === localSig && pbTotal > 0) {
            void fetch('/api/admin/mark-cloud-synced', {
              method: 'POST',
              headers: { Authorization: `Bearer ${activeAdminToken}` },
            }).catch(() => {});
            setLastSyncedAt(new Date().toISOString());
          }
        }

        if (!cancelled) {
          cloudBootstrappedUidRef.current = bootstrapKey;
          setCloudBootstrapTick((t) => t + 1);
          nextAutoSyncAtRef.current = Date.now() + MASTER_AUTO_SYNC_INTERVAL_MS;
          setNextAutoSyncSeconds(Math.round(MASTER_AUTO_SYNC_INTERVAL_MS / 1000));
        }
      } catch (err) {
        if (!cancelled) {
          const friendly = parseFriendlyDatabaseError(err);
          setPbMessage({
            type: 'error',
            text: friendly.title,
            detail: friendly.detail,
            suggestion: friendly.suggestion,
          });
        }
      } finally {
        suppressAutoSyncRef.current = false;
        cloudBusyRef.current = false;
        if (!cancelled) setCloudRestoring(false);
      }
    };

    void bootstrapFromPocketBase();
    return () => {
      cancelled = true;
    };
  }, [
    isAdminCloudContext,
    activeAdminToken,
    activeAdminState,
    pbUser,
    user?.role,
    connectionStatus?.connected,
    computeSyncSignature,
  ]);

  // 5-Minute Background Auto-Sync (300,000 ms) for Master Data & Dashboard (zero quota limits)
  useEffect(() => {
    if (!autoSyncEnabled) {
      setNextAutoSyncSeconds(null);
      return;
    }

    nextAutoSyncAtRef.current = Date.now() + MASTER_AUTO_SYNC_INTERVAL_MS;
    setNextAutoSyncSeconds(Math.round(MASTER_AUTO_SYNC_INTERVAL_MS / 1000));

    const countdownInterval = window.setInterval(() => {
      const remaining = Math.max(0, Math.ceil((nextAutoSyncAtRef.current - Date.now()) / 1000));
      setNextAutoSyncSeconds(remaining);
    }, 1000);

    const masterSyncInterval = window.setInterval(() => {
      nextAutoSyncAtRef.current = Date.now() + MASTER_AUTO_SYNC_INTERVAL_MS;
      setNextAutoSyncSeconds(Math.round(MASTER_AUTO_SYNC_INTERVAL_MS / 1000));

      if (
        suppressAutoSyncRef.current ||
        cloudBusyRef.current ||
        syncInFlightRef.current ||
        !navigator.onLine
      ) {
        return;
      }

      const currentState =
        userRef.current?.role === 'admin' && appStateRef.current
          ? appStateRef.current
          : pbAdminStateRef.current;
      if (!currentState) {
        if (document.visibilityState === 'visible') {
          void fetchCloudCounts()
            .then((counts) => setCloudCounts(counts))
            .catch(() => {});
        }
        return;
      }

      const sig = computeSyncSignature(currentState);
      if (sig && sig !== lastSyncedSignatureRef.current) {
        void handleSyncToPocketBase(true);
      } else {
        void handleFlushOfflineQueue();
      }
    }, MASTER_AUTO_SYNC_INTERVAL_MS);

    return () => {
      window.clearInterval(countdownInterval);
      window.clearInterval(masterSyncInterval);
    };
  }, [
    autoSyncEnabled,
    cloudBootstrapTick,
    computeSyncSignature,
    handleFlushOfflineQueue,
    handleSyncToPocketBase,
  ]);

  // Sync Runtime Rotation Timer Anchor to PocketBase ONLY on status / phase / rotation / startedAt / activeGroup transitions (KOC & Tim IT)
  useEffect(() => {
    const activeRole = userRef.current?.role;
    if (activeRole !== 'admin' && activeRole !== 'it') return;
    const state = appStateRef.current;
    if (!state) return;
    (['radiologi', 'trp'] as ProdiId[]).forEach((pid) => {
      const timer = state.timers[pid];
      const activeGroupId = state.activeGroupIds[pid] ?? null;
      const sig = [
        timer.status ?? '',
        timer.phase,
        timer.currentRotation,
        timer.totalRotations,
        timer.startedAt ?? 0,
        timer.phaseDurationSeconds ?? 0,
        timer.remainingSecondsOnPause ?? '',
        timer.readDuration,
        timer.examDuration,
        timer.transitionDuration ?? 10,
        timer.pausedBy?.pauseLogId || '',
        timer.lastBellEvent && timer.lastBellEvent.type !== 'COUNTDOWN_TICK'
          ? timer.lastBellEvent.seq
          : 0,
        activeGroupId || '',
      ].join('|');
      if (lastTimerPhaseSigRef.current[pid] && lastTimerPhaseSigRef.current[pid] !== sig) {
        void syncRuntimeTimerToPocketBase(pid, timer, activeGroupId, pbUser).catch(() => {});
      }
      lastTimerPhaseSigRef.current[pid] = sig;
    });
  }, [
    pbUser,
    appState?.timers.radiologi.status,
    appState?.timers.radiologi.phase,
    appState?.timers.radiologi.currentRotation,
    appState?.timers.radiologi.totalRotations,
    appState?.timers.radiologi.startedAt,
    appState?.timers.radiologi.phaseDurationSeconds,
    appState?.timers.radiologi.remainingSecondsOnPause,
    appState?.timers.radiologi.readDuration,
    appState?.timers.radiologi.examDuration,
    appState?.timers.radiologi.transitionDuration,
    appState?.timers.radiologi.pausedBy?.pauseLogId,
    appState?.timers.radiologi.lastBellEvent?.seq,
    appState?.timers.radiologi.lastBellEvent?.type,
    appState?.activeGroupIds.radiologi,
    appState?.timers.trp.status,
    appState?.timers.trp.phase,
    appState?.timers.trp.currentRotation,
    appState?.timers.trp.totalRotations,
    appState?.timers.trp.startedAt,
    appState?.timers.trp.phaseDurationSeconds,
    appState?.timers.trp.remainingSecondsOnPause,
    appState?.timers.trp.readDuration,
    appState?.timers.trp.examDuration,
    appState?.timers.trp.transitionDuration,
    appState?.timers.trp.pausedBy?.pauseLogId,
    appState?.timers.trp.lastBellEvent?.seq,
    appState?.timers.trp.lastBellEvent?.type,
    appState?.activeGroupIds.trp,
  ]);

  // Real-Time PocketBase pauseLogs subscription for KOC & Examiner cross-tablet sync
  useEffect(() => {
    if (!token || !user) return;
    const unsub = subscribePauseLogsFromPocketBase({
      prodiId: user.role === 'examiner' ? user.prodiId : undefined,
      onLogs: (incomingLogs) => {
        if (incomingLogs.length === 0) return;
        if (userRef.current?.role === 'admin' || userRef.current?.role === 'it') {
          for (const pl of incomingLogs) {
            if (pl.status === 'ACTIVE' && !seenPauseAlertIdsRef.current.has(pl.id)) {
              seenPauseAlertIdsRef.current.add(pl.id);
              const ageMs = Date.now() - (new Date(pl.pausedAt).getTime() || 0);
              if (ageMs < 60000) {
                playOsceBell('EMERGENCY_PAUSE', false);
              }
            }
          }
        }
        setAppState((prev) => {
          if (!prev) return prev;
          let nextLogs = prev.pauseLogs || [];
          let changed = false;
          for (const incoming of incomingLogs) {
            const existing = nextLogs.find((item) => item.id === incoming.id);
            const existingTime = existing
              ? new Date(existing.updatedAt || existing.pausedAt).getTime() || 0
              : -1;
            const incomingTime = new Date(incoming.updatedAt || incoming.pausedAt).getTime() || 0;
            if (!existing || incomingTime > existingTime) {
              nextLogs = upsertPauseLogInList(nextLogs, incoming);
              changed = true;
            }
          }
          return changed ? { ...prev, pauseLogs: nextLogs } : prev;
        });
      },
    });
    return () => {
      unsub();
    };
  }, [token, user]);

  // Filtered KOC Live Score Listener: subscribes ONLY on KOC Timer & Monitoring Dashboard,
  // strictly scoped to today's/active examDate (never historical past days) and detached on Matriks Rekap Nilai Live.
  const kocActiveExamDate = appState?.prodiConfigs?.[adminWorkspaceProdi]?.activeExamDate ?? '';
  const kocActiveSession = appState?.prodiConfigs?.[adminWorkspaceProdi]?.activeSession ?? 0;
  const todayIso = getTodayIsoDate();
  const kocListenerExamDate =
    isValidIsoDate(kocActiveExamDate) && kocActiveExamDate >= todayIso
      ? kocActiveExamDate
      : todayIso;

  useEffect(() => {
    if (user?.role !== 'admin' || adminTab !== 'timer' || !appStateRef.current) {
      return;
    }

    const unsub = subscribeKocFilteredScoresFromPocketBase({
      prodiId: adminWorkspaceProdi,
      examDate: kocListenerExamDate,
      sessionNumber: kocActiveSession,
      onScores: (pbScores) => {
        if (pbScores.length === 0) return;
        setAppState((prev) => {
          if (!prev) return prev;
          const byKey = new Map<string, ScoreRecord>();
          for (const sc of prev.scores) {
            byKey.set(`${sc.prodiId}::${sc.studentId}::${sc.stationId}`, sc);
          }
          let changed = false;
          for (const incoming of pbScores) {
            const key = `${incoming.prodiId}::${incoming.studentId}::${incoming.stationId}`;
            const existing = byKey.get(key);
            if (
              !existing ||
              (incoming.updatedAt &&
                (!existing.updatedAt || incoming.updatedAt > existing.updatedAt))
            ) {
              byKey.set(key, incoming);
              changed = true;
            }
          }
          if (!changed) return prev;
          return {
            ...prev,
            scores: Array.from(byKey.values()),
          };
        });
      },
    });

    return () => {
      unsub();
    };
  }, [user?.role, adminTab, adminWorkspaceProdi, kocListenerExamDate, kocActiveSession]);

  if (!authStatusLoaded) {
    return (
      <div className="road-jtrr-backdrop min-h-screen w-full bg-cover bg-center bg-no-repeat bg-fixed flex items-center justify-center p-4">
        <div className="px-5 py-3 rounded-xl bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border border-slate-200 dark:border-slate-800 text-sm font-medium text-slate-700 dark:text-slate-200 shadow-sm">
          Memuat sistem ROAD — Radiology OSCE Assessment Dashboard...
        </div>
      </div>
    );
  }

  if (!token || !user) {
    return (
      <LoginView
        adminConfigured={adminConfigured}
        theme={theme}
        onToggleTheme={handleToggleTheme}
        onAuthenticated={handleAuthenticated}
        pbUser={pbUser}
        pbAuthLoading={pbAuthLoading}
        connectionStatus={connectionStatus}
        checkingConnection={checkingConnection}
        realtimeSyncActive={realtimeSyncActive}
        pbMessage={pbMessage}
        pbAdminToken={pbAdminToken || superAdminToken}
        pbAdminState={pbAdminState}
        cloudSyncing={cloudSyncing}
        cloudRestoring={cloudRestoring}
        cloudClearing={cloudClearing}
        autoSyncEnabled={autoSyncEnabled}
        lastSyncedAt={lastSyncedAt}
        cloudCounts={cloudCounts}
        nextAutoSyncSeconds={nextAutoSyncSeconds}
        onToggleAutoSync={setAutoSyncEnabled}
        onSyncNow={() => handleSyncToPocketBase(false)}
        onRestoreFromCloud={handleRestoreFromPocketBase}
        onClearLocalAndCloud={handleResetAllData}
        onRefreshAdminState={handleRefreshAdminState}
        onFlushOfflineQueue={handleFlushOfflineQueue}
        onSignInPocketBase={handleSignInPocketBase}
        onSignOutPocketBase={handleSignOutPocketBase}
        onTestAndRepairConnection={handleTestAndRepairConnection}
        isSuperAdminAuthenticated={Boolean(superAdminToken && superAdminUser)}
        superAdminUser={superAdminUser}
        superAdminToken={superAdminToken}
        superAdminConfigured={superAdminConfigured}
        onSuperAdminLogin={handleSuperAdminLogin}
        onClaimSuperAdmin={handleClaimSuperAdmin}
        onLogoutSuperAdmin={handleLogoutSuperAdmin}
      />
    );
  }

  if (!appState) {
    return (
      <div className="road-jtrr-backdrop min-h-screen w-full bg-cover bg-center bg-no-repeat bg-fixed flex items-center justify-center p-4">
        <div className="px-5 py-3 rounded-xl bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border border-slate-200 dark:border-slate-800 text-sm font-medium text-slate-700 dark:text-slate-200 shadow-sm">
          Menghubungkan ke server real-time...
        </div>
      </div>
    );
  }

  const isTimerController = user.role === 'admin' || user.role === 'it';
  const activeProdiId: ProdiId = isTimerController ? adminWorkspaceProdi : user.prodiId;
  const activeProdiConfig = appState.prodiConfigs[activeProdiId];
  const activeTimer = appState.timers[activeProdiId];

  // Extract active station & group for examiner emergency pause attribution
  const [exGroupId, exStationId] = selectedExaminerSlotKey.split('::');

  return (
    <div className="road-jtrr-backdrop min-h-screen w-full bg-cover bg-center bg-no-repeat bg-fixed flex flex-col">
      {/* 3-Zone Top Bar Contract */}
      <header className="bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border-b border-slate-200/90 dark:border-slate-800/90 px-4 sm:px-6 lg:px-10 py-3 sticky top-0 z-30 shadow-xs">
        <div className="w-full max-w-[1440px] mx-auto flex flex-wrap items-center justify-between gap-3">
          {/* Zone 1: Brand */}
          <div className="flex items-center gap-3 min-w-0">
            <img
              src="/assets/aistudio/1_c0dece82.png"
              alt="Logo Kemenkes Poltekkes Semarang"
              className="w-14 h-14 sm:w-16 sm:h-16 object-contain shrink-0"
            />
            <div className="flex flex-col leading-tight min-w-0">
              <span className="font-display font-extrabold text-sm tracking-tight text-slate-900">
                ROAD
              </span>
              <span className="text-[11px] font-semibold text-teal-800">
                Radiology OSCE Assessment Dashboard
              </span>
              <span className="text-[10px] font-medium text-slate-600">
                JTRR · Poltekkes Kemenkes Semarang
              </span>
            </div>
          </div>

          {/* Zone 2: Clean Single-Line Nav Links (Admin Tabs only; Tim IT locked to Timer & Monitoring) */}
          {user.role === 'admin' ? (
            <nav className="hidden xl:flex items-center gap-4 text-sm font-medium">
              {[
                { id: 'timer' as AdminTab, label: 'Timer & Monitoring' },
                { id: 'stations' as AdminTab, label: 'Pengaturan Stase' },
                { id: 'questions' as AdminTab, label: 'Bank Soal OSCE' },
                { id: 'students' as AdminTab, label: 'Peserta & Kelompok' },
                { id: 'plotting' as AdminTab, label: 'Penguji & Plotting' },
                { id: 'recap' as AdminTab, label: 'Laporan Nilai Mahasiswa' },
                { id: 'evaluation' as AdminTab, label: 'Laporan Evaluasi Soal' },
              ].map((item) => (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectAdminTab(item.id)}
                  className={`py-1.5 border-b-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    adminTab === item.id
                      ? 'border-teal-700 text-slate-900 font-semibold'
                      : 'border-transparent text-slate-600 hover:text-slate-900'
                  }`}
                >
                  {item.label}
                </button>
              ))}
            </nav>
          ) : user.role === 'it' ? (
            <div className="hidden md:flex items-center gap-2 text-sm text-slate-600 whitespace-nowrap">
              <span className="font-semibold text-teal-800 border-b-2 border-teal-700 py-1">
                Timer &amp; Monitoring
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-semibold text-slate-900">{activeProdiConfig.name}</span>
            </div>
          ) : (
            <div className="hidden md:flex items-center gap-2 text-sm text-slate-600 whitespace-nowrap">
              <span className="font-semibold text-slate-900">{activeProdiConfig.name}</span>
              <span aria-hidden="true">·</span>
              <span>Bilik Dosen Penguji</span>
            </div>
          )}

          {/* Zone 3: Quick Prodi Switcher (Admin & Tim IT) + Theme Toggle + User & Logout */}
          <div className="flex items-center gap-2.5 shrink-0">
            {isTimerController && (
              <div
                className="flex items-center gap-1 p-1 bg-slate-100 border border-slate-200 rounded-lg shrink-0"
                title="Pengalih Workspace Program Studi"
              >
                <button
                  type="button"
                  onClick={() => handleSelectAdminProdi('radiologi')}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-bold whitespace-nowrap transition-colors cursor-pointer ${
                    adminWorkspaceProdi === 'radiologi'
                      ? 'bg-teal-700 text-white shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  Radiologi
                </button>
                <button
                  type="button"
                  onClick={() => handleSelectAdminProdi('trp')}
                  className={`px-2.5 py-1.5 rounded-md text-xs font-bold whitespace-nowrap transition-colors cursor-pointer ${
                    adminWorkspaceProdi === 'trp'
                      ? 'bg-teal-700 text-white shadow-xs'
                      : 'text-slate-600 hover:text-slate-900'
                  }`}
                >
                  TRP
                </button>
              </div>
            )}

            <ThemeToggleButton theme={theme} onToggle={handleToggleTheme} />

            <div
              className={`${
                user.role === 'it' ? 'block' : 'hidden xl:block'
              } text-right text-xs whitespace-nowrap`}
            >
              <div className="font-semibold text-slate-900">{user.name}</div>
              <div className={user.role === 'it' ? 'font-semibold text-teal-700' : 'text-slate-500'}>
                {user.role === 'admin'
                  ? `KOC · ${activeProdiConfig.shortName}`
                  : user.role === 'it'
                  ? `Tim IT · ${activeProdiConfig.shortName}`
                  : activeProdiConfig.shortName}
              </div>
            </div>

            <button
              type="button"
              onClick={handleLogout}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LogOut className="w-4 h-4" />
              <span>Keluar</span>
            </button>
          </div>
        </div>
      </header>

      {/* Tablet / Mobile Navigation Strip for Admin */}
      {user.role === 'admin' && (
        <div className="xl:hidden bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border-b border-slate-200/90 dark:border-slate-800/90 px-4 py-2 overflow-x-auto">
          <div className="flex items-center gap-2">
            {[
              { id: 'timer' as AdminTab, label: 'Timer', icon: Clock },
              { id: 'stations' as AdminTab, label: 'Stase Prodi', icon: Settings },
              { id: 'questions' as AdminTab, label: 'Bank Soal', icon: BookOpen },
              { id: 'students' as AdminTab, label: 'Peserta', icon: Users },
              { id: 'plotting' as AdminTab, label: 'Plotting', icon: UserCheck },
              { id: 'recap' as AdminTab, label: 'Laporan Nilai', icon: Table2 },
              { id: 'evaluation' as AdminTab, label: 'Laporan Evaluasi Soal', icon: ClipboardCheck },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => handleSelectAdminTab(item.id)}
                  className={`min-h-10 px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                    adminTab === item.id
                      ? 'bg-slate-900 text-white'
                      : 'bg-slate-100 text-slate-700'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Main Content */}
      <main className="flex-1 w-full max-w-[1440px] mx-auto px-4 sm:px-6 lg:px-10 py-5 sm:py-6 space-y-6">
        {/* Emergency Pause Notification Panel with Real-Time Quick Reply & Resume (KOC/Admin & Tim IT) */}
        {isTimerController && (
          <KocPauseAlertPanel
            pauseLogs={appState.pauseLogs || []}
            timers={appState.timers}
            onReply={handleReplyToPauseLog}
            onResumeProdi={(pid) => handleTimerAction(pid, 'resume')}
            onResolveLog={handleResolvePauseLog}
          />
        )}

        {/* Live Validation Notification Toast (KOC/Admin only — hidden on Examiner view) */}
        {toastNotification && user.role === 'admin' && (
          <div
            role="status"
            className="bg-teal-50 border border-teal-300 rounded-xl p-4 flex items-start justify-between gap-4"
          >
            <div className="flex items-start gap-3">
              <Bell className="w-5 h-5 text-teal-700 mt-0.5 shrink-0" />
              <div className="text-sm">
                <span className="font-bold text-teal-950">
                  Notifikasi Peserta Terkirim ({toastNotification.nim} ·{' '}
                  {toastNotification.studentName}):{' '}
                </span>
                <span className="text-teal-900">{toastNotification.message}</span>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setToastNotification(null)}
              className="text-xs font-semibold text-teal-800 hover:underline shrink-0"
            >
              Tutup
            </button>
          </div>
        )}

        {/* Active Workspace Bar & Voice Language Selector on Timer tab (Admin & Tim IT) */}
        {(user.role === 'it' || (user.role === 'admin' && adminTab === 'timer')) && (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex flex-wrap items-center gap-2.5">
              <div className="inline-flex items-center gap-2 px-3.5 py-2 rounded-lg bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border border-slate-200 text-xs sm:text-sm font-semibold text-slate-800">
                <span className="w-2 h-2 rounded-full bg-teal-600" />
                <span>
                  Workspace Aktif: {activeProdiConfig.name} ({activeProdiConfig.totalRotations} Rotasi)
                </span>
              </div>

              <div
                className="inline-flex flex-wrap items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border border-slate-200"
                role="group"
                aria-label="Pilihan Bahasa Suara Pengumuman"
              >
                <Globe className="w-3.5 h-3.5 text-teal-700 shrink-0" />
                <span className="text-xs font-semibold text-slate-600">
                  Bahasa Suara:
                </span>
                <div className="inline-flex items-center p-0.5 bg-slate-100 rounded-md gap-0.5">
                  <button
                    type="button"
                    onClick={() => handleSetVoiceLanguage(activeProdiId, 'id')}
                    className={`px-2.5 py-1 rounded text-xs font-semibold transition-colors cursor-pointer ${
                      (activeTimer.voiceLanguage ?? 'id') === 'id'
                        ? 'bg-teal-700 text-white shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Indonesia (ID)
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSetVoiceLanguage(activeProdiId, 'en')}
                    className={`px-2.5 py-1 rounded text-xs font-semibold transition-colors cursor-pointer ${
                      activeTimer.voiceLanguage === 'en'
                        ? 'bg-teal-700 text-white shadow-sm'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    English (EN)
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* Centralized Real-Time Countdown Timer (Always Visible on Timer tab for Admin, Tim IT, and Examiners) */}
        {(user.role === 'examiner' || user.role === 'it' || adminTab === 'timer') && (() => {
          const bannerGroupId = isTimerController
            ? appState.activeGroupIds[activeProdiId] ?? ''
            : exGroupId;
          const bannerGroup = bannerGroupId
            ? appState.groups.find((g) => g.id === bannerGroupId) || null
            : null;
          return (
            <TimerBanner
              timer={activeTimer}
              prodiConfig={activeProdiConfig}
              role={user.role}
              activeGroupId={bannerGroupId}
              activeGroupLabel={bannerGroup ? `${bannerGroup.name} (1 Sirkuit)` : undefined}
              activeStationId={exStationId}
              onAdminAction={(action, rotation) =>
                handleTimerAction(activeProdiId, action, rotation)
              }
              onAdminConfig={(payload) => handleTimerConfig(activeProdiId, payload)}
              onEmergencyPause={(reason) =>
                handleEmergencyPause(activeProdiId, exGroupId, exStationId, reason)
              }
            />
          );
        })()}

        {/* Timer & Monitoring Content (Admin Timer tab & Tim IT locked view) */}
        {(user.role === 'it' || (user.role === 'admin' && adminTab === 'timer')) && (
          <div className="space-y-6">
            {/* KOC Schedule Filter (Tanggal Ujian & Sesi 1–10) + Active Group Selector + Filtered Stats & Recap */}
            {(() => {
              const kocExamDate = activeProdiConfig.activeExamDate ?? activeProdiConfig.examDate ?? '';
              const kocSession =
                typeof activeProdiConfig.activeSession === 'number'
                  ? activeProdiConfig.activeSession
                  : 1;
              const kocPackage = normalizeQuestionPackage(activeProdiConfig.activeQuestionPackage);
              const enabledSessions = normalizeEnabledSessions(activeProdiConfig.enabledSessions);

              const allProdiGroups = sortGroupsChronologically(
                appState.groups.filter((g) => g.prodiId === activeProdiId),
                kocExamDate
              );
              const filteredProdiGroups = allProdiGroups.filter((g) =>
                matchesExamSchedule(g, kocExamDate, kocSession)
              );

              // Registered distinct schedules derived from actual groups/students/plotting
              const scheduleMap = new Map<
                string,
                {
                  key: string;
                  examDate: string;
                  sessionNumber: number;
                  groups: typeof allProdiGroups;
                  studentCount: number;
                }
              >();
              for (const g of allProdiGroups) {
                const gDate = getItemExamDate(g, '');
                const gSes = getItemSessionNumber(g, 1);
                const key = `${gDate}|${gSes}`;
                const existing = scheduleMap.get(key) || {
                  key,
                  examDate: gDate,
                  sessionNumber: gSes,
                  groups: [],
                  studentCount: 0,
                };
                existing.groups.push(g);
                existing.studentCount += appState.students.filter((s) => s.groupId === g.id).length;
                scheduleMap.set(key, existing);
              }
              const registeredSchedules = Array.from(scheduleMap.values()).sort((a, b) => {
                if (a.examDate !== b.examDate) {
                  if (!a.examDate) return 1;
                  if (!b.examDate) return -1;
                  return a.examDate.localeCompare(b.examDate);
                }
                return a.sessionNumber - b.sessionNumber;
              });

              const countPlottedStationsForGroup = (groupId: string): number => {
                const stationSet = new Set<string>();
                for (const p of appState.plotting) {
                  if (p.prodiId === activeProdiId && p.groupId === groupId) {
                    stationSet.add(p.stationId);
                  }
                }
                if (stationSet.size > 0) return stationSet.size;
                const grp = allProdiGroups.find((g) => g.id === groupId);
                if (!grp) return 0;
                const gDate = getItemExamDate(grp, '');
                const gSes = getItemSessionNumber(grp, 1);
                for (const es of appState.examinerSchedules || []) {
                  if (es.prodiId !== activeProdiId) continue;
                  const keys = Array.isArray(es.scheduleKeys) ? es.scheduleKeys : [];
                  for (const rk of keys) {
                    const [dRaw = '', sRaw = '', stRaw = ''] = String(rk || '').split('|');
                    const dNorm = parseFlexibleExamDate(dRaw);
                    const sNorm = Number(sRaw) || 0;
                    if ((!dNorm || dNorm === gDate) && (sNorm === 0 || sNorm === gSes)) {
                      const targetStId = stRaw || es.stationId;
                      if (targetStId) stationSet.add(targetStId);
                    }
                  }
                }
                return stationSet.size;
              };

              const groupById = new Map(allProdiGroups.map((g) => [g.id, g]));
              const filteredStudents = appState.students.filter((s) => {
                if (s.prodiId !== activeProdiId) return false;
                const grp = groupById.get(s.groupId);
                return matchesExamSchedule(
                  grp
                    ? {
                        ...s,
                        examDate: s.examDate || grp.examDate,
                        sessionNumber: s.sessionNumber || grp.sessionNumber,
                      }
                    : s,
                  kocExamDate,
                  kocSession
                );
              });
              const filteredStudentIds = new Set(filteredStudents.map((s) => s.id));
              const filteredValidatedScoresCount = appState.scores.filter(
                (sc) =>
                  sc.prodiId === activeProdiId &&
                  sc.validated &&
                  filteredStudentIds.has(sc.studentId)
              ).length;

              const currentActiveGroupId = appState.activeGroupIds[activeProdiId] ?? null;
              const currentActiveGroup =
                allProdiGroups.find((g) => g.id === currentActiveGroupId) || null;
              const activeGroupStudentCount = currentActiveGroup
                ? appState.students.filter((s) => s.groupId === currentActiveGroup.id).length
                : 0;

              return (
                <>
                  {/* Filter Tanggal Ujian & Sesi Berlangsung (Tersinkron ke Monitor & Bilik Penguji) */}
                  <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                      <div>
                        <div className="inline-flex items-center gap-1.5 text-xs font-semibold text-teal-800">
                          <Calendar className="w-3.5 h-3.5" />
                          <span>Jadwal Ujian Berlangsung KOC · {activeProdiConfig.name}</span>
                        </div>
                        <div className="text-sm font-bold text-slate-900 mt-0.5">
                          {isValidIsoDate(kocExamDate)
                            ? formatIndonesianDate(kocExamDate)
                            : 'Semua Tanggal Ujian'}{' '}
                          · {kocSession >= 1 && kocSession <= 10 ? `Sesi ${kocSession}` : 'Semua Sesi (1–10)'}
                          {' · '}
                          {kocPackage === 'pre'
                            ? 'Pre Istirahat (Paket A)'
                            : kocPackage === 'post'
                            ? 'Post Istirahat (Paket B)'
                            : 'Paket Aktif per Stase'}
                          {' · '}
                          <span className="text-teal-800 font-mono-tabular">
                            {activeProdiConfig.stations.length} Stase / {activeProdiConfig.totalRotations} Rotasi
                          </span>
                        </div>
                        <p className="text-xs text-slate-500 mt-0.5">
                          Tersinkron langsung dari Data Peserta, Plotting Penguji (1 Kelompok = 1 Sirkuit),
                          Menu Stase &amp; Soal Aktif ke layar Monitor Rotasi dan seluruh bilik Dosen Penguji.
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <div className="flex items-center gap-1.5">
                          <input
                            type="date"
                            value={isValidIsoDate(kocExamDate) ? kocExamDate : ''}
                            onChange={(e) =>
                              handleSetActiveSchedule(activeProdiId, {
                                activeExamDate: e.target.value,
                                activeSession: kocSession,
                              })
                            }
                            aria-label="Filter Tanggal Ujian KOC"
                            className="min-h-10 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-900"
                          />
                          {kocExamDate && (
                            <button
                              type="button"
                              onClick={() =>
                                handleSetActiveSchedule(activeProdiId, {
                                  activeExamDate: '',
                                  activeSession: kocSession,
                                })
                              }
                              className="min-h-10 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                            >
                              Semua Tgl
                            </button>
                          )}
                        </div>

                        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg border border-slate-200">
                          <button
                            type="button"
                            onClick={() =>
                              handleSetActiveSchedule(activeProdiId, {
                                activeExamDate: kocExamDate,
                                activeSession: 0,
                              })
                            }
                            className={`min-h-8 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                              kocSession === 0
                                ? 'bg-teal-700 text-white shadow-xs'
                                : 'text-slate-600 hover:text-slate-900'
                            }`}
                          >
                            Semua Sesi
                          </button>
                          {EXAM_SESSION_NUMBERS.map((num) => {
                            const isSelected = kocSession === num;
                            const isEnabled = enabledSessions.includes(num);
                            const sessionGroupCount = allProdiGroups.filter((g) =>
                              matchesExamSchedule(g, kocExamDate, num)
                            ).length;
                            return (
                              <button
                                key={num}
                                type="button"
                                onClick={() =>
                                  handleSetActiveSchedule(activeProdiId, {
                                    activeExamDate: kocExamDate,
                                    activeSession: num,
                                  })
                                }
                                title={
                                  sessionGroupCount > 0
                                    ? `Sesi ${num}: ${sessionGroupCount} kelompok terdaftar`
                                    : isEnabled
                                    ? `Sesi ${num} aktif di konfigurasi Prodi`
                                    : `Sesi ${num} belum memiliki kelompok pada tanggal ini`
                                }
                                className={`min-h-8 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer inline-flex items-center gap-1 ${
                                  isSelected
                                    ? 'bg-teal-700 text-white shadow-xs'
                                    : sessionGroupCount > 0
                                    ? 'bg-white text-teal-900 border border-teal-200 hover:bg-teal-50'
                                    : isEnabled
                                    ? 'text-slate-800 hover:bg-white'
                                    : 'text-slate-400 hover:text-slate-700'
                                }`}
                              >
                                <span>Sesi {num}</span>
                                {sessionGroupCount > 0 && (
                                  <span
                                    className={`text-[10px] px-1 rounded font-mono-tabular ${
                                      isSelected
                                        ? 'bg-teal-900/40 text-white'
                                        : 'bg-teal-100 text-teal-800'
                                    }`}
                                  >
                                    {sessionGroupCount}
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>

                        <div className="flex flex-wrap items-center gap-1 p-1 bg-slate-100 rounded-lg border border-slate-200">
                          {(
                            [
                              { id: '' as QuestionPackageMode, label: 'Per Stase' },
                              { id: 'pre' as QuestionPackageMode, label: 'Pre Istirahat (Paket A)' },
                              { id: 'post' as QuestionPackageMode, label: 'Post Istirahat (Paket B)' },
                            ] as const
                          ).map((pkgOpt) => (
                            <button
                              key={pkgOpt.id || 'default'}
                              type="button"
                              onClick={() =>
                                handleSetActiveSchedule(activeProdiId, {
                                  activeExamDate: kocExamDate,
                                  activeSession: kocSession,
                                  activeQuestionPackage: pkgOpt.id,
                                })
                              }
                              className={`min-h-8 px-2.5 py-1 rounded-md text-xs font-semibold transition-colors cursor-pointer ${
                                kocPackage === pkgOpt.id
                                  ? 'bg-slate-900 text-white shadow-xs'
                                  : 'text-slate-700 hover:bg-white'
                              }`}
                            >
                              {pkgOpt.label}
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>

                    {/* Quick Jump Pills for Registered Group Schedules */}
                    {registeredSchedules.length > 0 && (
                      <div className="pt-2.5 border-t border-slate-100 flex flex-wrap items-center gap-2">
                        <span className="text-[11px] font-semibold text-slate-500">
                          Jadwal Terdaftar (Peserta &amp; Plotting):
                        </span>
                        {registeredSchedules.map((sch) => {
                          const isCurrent =
                            (!kocExamDate || kocExamDate === sch.examDate) &&
                            (kocSession === 0 || kocSession === sch.sessionNumber);
                          return (
                            <button
                              key={sch.key}
                              type="button"
                              onClick={() =>
                                handleSetActiveSchedule(activeProdiId, {
                                  activeExamDate: sch.examDate,
                                  activeSession: sch.sessionNumber,
                                })
                              }
                              className={`px-2.5 py-1 rounded-lg border text-xs font-semibold transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
                                isCurrent
                                  ? 'border-teal-700 bg-teal-50 text-teal-900'
                                  : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-700'
                              }`}
                            >
                              <span>
                                {isValidIsoDate(sch.examDate)
                                  ? formatIndonesianDate(sch.examDate)
                                  : 'Tanpa Tanggal'}{' '}
                                · Sesi {sch.sessionNumber}
                              </span>
                              <span className="text-[10px] font-mono-tabular px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-600">
                                {sch.groups.length} klp · {sch.studentCount} mhs
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}

                    {/* Mismatch warning if selected schedule has 0 groups while registered schedules exist */}
                    {filteredProdiGroups.length === 0 && registeredSchedules.length > 0 && (
                      <div className="p-3 rounded-lg border border-amber-300 bg-amber-50 flex flex-wrap items-center justify-between gap-2 text-xs text-amber-950">
                        <span>
                          Tidak ada kelompok pada tanggal/sesi yang sedang dipilih. Tersedia{' '}
                          <strong>{allProdiGroups.length} kelompok</strong> pada jadwal terdaftar.
                        </span>
                        <button
                          type="button"
                          onClick={() =>
                            handleSetActiveSchedule(activeProdiId, {
                              activeExamDate: registeredSchedules[0].examDate,
                              activeSession: registeredSchedules[0].sessionNumber,
                            })
                          }
                          className="px-3 py-1.5 rounded-lg bg-amber-700 hover:bg-amber-800 text-white font-semibold cursor-pointer shrink-0"
                        >
                          Sinkronkan ke {formatIndonesianDate(registeredSchedules[0].examDate)} · Sesi{' '}
                          {registeredSchedules[0].sessionNumber}
                        </button>
                      </div>
                    )}
                  </div>

                  {/* Active Group Selector for Current Exam Session */}
                  <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
                    <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
                      <div>
                        <div className="text-xs font-semibold text-teal-800">
                          Kelompok Aktif yang Sedang Ujian (1 Kelompok = 1 Sirkuit) ·{' '}
                          {activeProdiConfig.name}
                        </div>
                        <div className="text-sm font-bold text-slate-900 mt-0.5">
                          {currentActiveGroup ? (
                            <>
                              {currentActiveGroup.name} · {currentActiveGroup.daySession} (
                              {activeGroupStudentCount} peserta · Terplot{' '}
                              {countPlottedStationsForGroup(currentActiveGroup.id)}/
                              {activeProdiConfig.stations.length} stase)
                            </>
                          ) : (
                            'Belum ada kelompok aktif yang dipilih KOC'
                          )}
                        </div>
                        <p className="text-xs text-slate-500 mt-0.5">
                          Menampilkan {filteredProdiGroups.length} kelompok pada jadwal dipilih.
                          Pemilihan kelompok aktif menyinkronkan antrean nomor urut &amp; penguji
                          ter-plotting ke seluruh bilik dosen penguji.
                        </p>
                      </div>

                      <div className="flex flex-wrap items-center gap-2">
                        <select
                          value={currentActiveGroupId || ''}
                          onChange={(e) =>
                            handleSetActiveGroup(
                              activeProdiId,
                              e.target.value ? e.target.value : null
                            )
                          }
                          className="min-h-10 min-w-60 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-medium text-slate-900"
                        >
                          <option value="">
                            -- Pilih Kelompok Aktif ({activeProdiConfig.shortName}) --
                          </option>
                          {filteredProdiGroups.map((g) => {
                            const count = appState.students.filter((s) => s.groupId === g.id).length;
                            const plottedCount = countPlottedStationsForGroup(g.id);
                            return (
                              <option key={g.id} value={g.id}>
                                {g.name} · {g.daySession} ({count} peserta · Plot {plottedCount}/
                                {activeProdiConfig.stations.length} stase)
                              </option>
                            );
                          })}
                        </select>
                      </div>
                    </div>

                    {filteredProdiGroups.length > 0 && (
                      <div className="pt-2.5 border-t border-slate-100 flex flex-wrap items-center gap-2">
                        <span className="text-[11px] font-semibold text-slate-500">
                          Sirkuit Kelompok pada Jadwal Ini:
                        </span>
                        {filteredProdiGroups.map((g) => {
                          const isSelected = g.id === currentActiveGroupId;
                          const count = appState.students.filter((s) => s.groupId === g.id).length;
                          const plottedCount = countPlottedStationsForGroup(g.id);
                          return (
                            <button
                              key={g.id}
                              type="button"
                              onClick={() => handleSetActiveGroup(activeProdiId, g.id)}
                              className={`px-2.5 py-1 rounded-lg border text-xs font-semibold transition-colors cursor-pointer inline-flex items-center gap-1.5 ${
                                isSelected
                                  ? 'border-teal-700 bg-teal-700 text-white'
                                  : 'border-slate-200 bg-slate-50 hover:bg-slate-100 text-slate-800'
                              }`}
                            >
                              <span>{g.name}</span>
                              <span
                                className={`text-[10px] font-mono-tabular px-1.5 py-0.5 rounded ${
                                  isSelected
                                    ? 'bg-teal-900/50 text-teal-50'
                                    : 'bg-white border border-slate-200 text-slate-600'
                                }`}
                              >
                                {count} mhs · {plottedCount}/{activeProdiConfig.stations.length} stase
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Kontrol Operasional Live Hari-H (Penguji Stase & Peserta Sesi Aktif) */}
                  <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
                    <button
                      type="button"
                      onClick={() => setShowLiveOpsPanel((v) => !v)}
                      className="w-full px-4 sm:px-5 py-3.5 bg-slate-50/80 hover:bg-slate-100/80 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer"
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <UserCog className="w-4 h-4 text-teal-700 shrink-0" />
                        <div className="min-w-0">
                          <div className="text-sm font-bold text-slate-900 truncate">
                            Kontrol Operasional Live Hari-H (Penguji Stase &amp; Peserta Sesi Aktif)
                          </div>
                          <div className="text-xs text-slate-500 truncate">
                            Ganti penguji stase secara real-time, tukar urutan peserta, ganti peserta, atau tandai ketidakhadiran tanpa menghentikan timer.
                          </div>
                        </div>
                      </div>
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-teal-800 shrink-0">
                        <span>{showLiveOpsPanel ? 'Sembunyikan' : 'Tampilkan'}</span>
                        {showLiveOpsPanel ? (
                          <ChevronUp className="w-4 h-4" />
                        ) : (
                          <ChevronDown className="w-4 h-4" />
                        )}
                      </span>
                    </button>

                    {showLiveOpsPanel && (
                      <div className="p-4 sm:p-5 space-y-5 border-t border-slate-200 bg-slate-50/40">
                        <LiveStationExaminerPanel
                          config={activeProdiConfig}
                          examiners={appState.examiners}
                          groups={appState.groups}
                          plotting={appState.plotting}
                          activeGroupId={currentActiveGroupId}
                          activeQuestionIds={appState.activeQuestionIds[activeProdiId] || {}}
                          token={token}
                          onRefreshState={fetchState}
                        />

                        <div className="bg-white border border-slate-200 rounded-xl p-4 sm:p-5 space-y-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <h3 className="text-sm sm:text-base font-bold text-slate-900">
                                {currentActiveGroup
                                  ? `Penyesuaian Peserta Live — ${currentActiveGroup.name} (${currentActiveGroup.daySession})`
                                  : 'Penyesuaian Peserta Live Sesi Aktif'}
                              </h3>
                              <p className="text-xs text-slate-500 mt-0.5">
                                Urutan rotasi stase di bilik penguji otomatis mengikuti susunan terbaru selama peserta belum dinilai.
                              </p>
                            </div>
                          </div>

                          {currentActiveGroup ? (
                            <LiveParticipantControlList
                              group={currentActiveGroup}
                              students={appState.students}
                              scores={appState.scores}
                              token={token}
                              onRefreshState={fetchState}
                            />
                          ) : (
                            <div className="py-5 px-4 rounded-xl border border-dashed border-slate-300 bg-slate-50 text-center text-xs text-slate-500">
                              Pilih <strong>Kelompok Aktif</strong> di atas terlebih dahulu untuk mengelola urutan, pertukaran, atau kehadiran peserta pada sesi berjalan.
                            </div>
                          )}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Quick Overview Cards & Live Recap Matrix (KOC/Admin only — hidden for Tim IT) */}
                  {user.role === 'admin' && (
                    <>
                      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
                        <div className="bg-white border border-slate-200 rounded-xl p-4">
                          <div className="text-xs font-semibold text-slate-500">
                            Peserta Jadwal Aktif
                          </div>
                          <div className="text-2xl font-bold font-mono-tabular text-slate-900 mt-1">
                            {filteredStudents.length}
                          </div>
                        </div>
                        <div className="bg-white border border-slate-200 rounded-xl p-4">
                          <div className="text-xs font-semibold text-slate-500">
                            Kelompok Jadwal Aktif
                          </div>
                          <div className="text-2xl font-bold font-mono-tabular text-slate-900 mt-1">
                            {filteredProdiGroups.length}
                          </div>
                        </div>
                        <div className="bg-white border border-slate-200 rounded-xl p-4">
                          <div className="text-xs font-semibold text-slate-500">Master Penguji</div>
                          <div className="text-2xl font-bold font-mono-tabular text-slate-900 mt-1">
                            {appState.examiners.length}
                          </div>
                        </div>
                        <div className="bg-white border border-slate-200 rounded-xl p-4">
                          <div className="text-xs font-semibold text-slate-500">
                            Nilai Tervalidasi (Sesi)
                          </div>
                          <div className="text-2xl font-bold font-mono-tabular text-teal-700 mt-1">
                            {filteredValidatedScoresCount}
                          </div>
                        </div>
                      </div>

                      <LiveRecapMatrix
                        configs={appState.prodiConfigs}
                        students={appState.students}
                        groups={appState.groups}
                        scores={appState.scores}
                        notifications={appState.notifications}
                        prodiId={activeProdiId}
                        token={token}
                        controlledExamDate={kocExamDate}
                        controlledSession={kocSession}
                        isScheduleControlled={true}
                        onRefreshState={fetchState}
                        onOpenEvaluationReport={() => handleSelectAdminTab('evaluation')}
                      />
                    </>
                  )}
                </>
              );
            })()}
          </div>
        )}

        {user.role === 'admin' && adminTab === 'stations' && (
          <ProdiStationSettings
            configs={appState.prodiConfigs}
            prodiId={activeProdiId}
            activeQuestionIds={appState.activeQuestionIds[activeProdiId] || {}}
            groups={appState.groups}
            examiners={appState.examiners}
            plotting={appState.plotting}
            examinerSchedules={appState.examinerSchedules || []}
            questionBank={appState.questionBank}
            activeGroupId={appState.activeGroupIds[activeProdiId] ?? null}
            onSaveConfig={handleSaveProdiConfig}
            onSyncFromQuestions={handleSyncStationsFromQuestions}
          />
        )}

        {user.role === 'admin' && adminTab === 'questions' && (
          <QuestionBankManager
            configs={appState.prodiConfigs}
            questionBank={appState.questionBank}
            activeQuestionIds={appState.activeQuestionIds}
            prodiId={activeProdiId}
            token={token}
            onRefreshState={fetchState}
          />
        )}

        {user.role === 'admin' && adminTab === 'students' && (
          <StudentGroupingManager
            configs={appState.prodiConfigs}
            groups={appState.groups}
            students={appState.students}
            scores={appState.scores}
            plotting={appState.plotting}
            prodiId={activeProdiId}
            token={token}
            onRefreshState={fetchState}
          />
        )}

        {user.role === 'admin' && adminTab === 'plotting' && (
          <ExaminerPlottingManager
            configs={appState.prodiConfigs}
            examiners={appState.examiners}
            groups={appState.groups}
            plotting={appState.plotting}
            examinerSchedules={appState.examinerSchedules || []}
            activeGroupId={appState.activeGroupIds[activeProdiId] ?? null}
            activeQuestionIds={appState.activeQuestionIds[activeProdiId] || {}}
            prodiId={activeProdiId}
            token={token}
            onRefreshState={fetchState}
          />
        )}

        {user.role === 'admin' && adminTab === 'recap' && (
          <LiveRecapMatrix
            configs={appState.prodiConfigs}
            students={appState.students}
            groups={appState.groups}
            scores={appState.scores}
            notifications={appState.notifications}
            prodiId={activeProdiId}
            token={token}
            onRefreshState={fetchState}
            onOpenEvaluationReport={() => handleSelectAdminTab('evaluation')}
          />
        )}

        {user.role === 'admin' && adminTab === 'evaluation' && (
          <QuestionEvaluationManager
            configs={appState.prodiConfigs}
            questionBank={appState.questionBank}
            activeQuestionIds={appState.activeQuestionIds}
            students={appState.students}
            groups={appState.groups}
            examiners={appState.examiners}
            plotting={appState.plotting}
            examinerSchedules={appState.examinerSchedules || []}
            questionEvaluations={appState.questionEvaluations || []}
            scores={appState.scores}
            prodiId={activeProdiId}
            token={token}
            onRefreshState={fetchState}
            onOpenScoreReport={() => handleSelectAdminTab('recap')}
          />
        )}

        {/* Examiner Workspace */}
        {user.role === 'examiner' && (
          <ExaminerWorkspace
            user={user}
            prodiConfig={activeProdiConfig}
            timer={activeTimer}
            groups={appState.groups}
            students={appState.students}
            examiners={appState.examiners}
            plotting={appState.plotting}
            examinerSchedules={appState.examinerSchedules || []}
            scores={appState.scores}
            questionEvaluations={appState.questionEvaluations || []}
            pauseLogs={appState.pauseLogs || []}
            questionBank={appState.questionBank}
            activeQuestionIds={appState.activeQuestionIds[activeProdiConfig.prodiId] || {}}
            activeGroupId={appState.activeGroupIds[activeProdiConfig.prodiId] ?? null}
            token={token}
            selectedSlotKey={selectedExaminerSlotKey}
            onSelectSlotKey={setSelectedExaminerSlotKey}
            assessorName={assessorName}
            onAssessorNameChange={setAssessorName}
            onRefreshState={fetchState}
          />
        )}
      </main>
    </div>
  );
}
