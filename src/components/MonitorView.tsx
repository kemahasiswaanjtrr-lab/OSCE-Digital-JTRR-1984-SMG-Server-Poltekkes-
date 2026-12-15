import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Calendar,
  AlertTriangle,
  ArrowRight,
  Bell,
  CheckCircle2,
  Clock,
  Coffee,
  Globe,
  Monitor,
  Pause,
  Play,
  SkipForward,
  User,
  Users,
  Volume2,
} from 'lucide-react';
import {
  ProdiId,
  PublicMonitorPayload,
  TimerState,
  VoiceLanguage,
} from '../types/osce';
import {
  computeLocalRemainingSeconds,
  computeRotationAssignments,
  deriveTimerStatus,
  formatDurationMMSS,
  formatIndonesianDate,
  isValidIsoDate,
  matchesExamSchedule,
} from '../utils/osceHelpers';
import {
  cancelPendingAnnouncement,
  playOsceCue,
  unlockAudio,
} from '../utils/audioBell';
import {
  loadAppStateFromPocketBase,
  loadRuntimeTimersFromPocketBase,
  subscribeRuntimeTimersFromPocketBase,
} from '../services/pocketbaseSync';

interface PhaseVisualStyle {
  bannerBg: string;
  badgeBg: string;
  badgeLabel: string;
  digitColor: string;
  icon: React.ReactNode;
}

const MONITOR_PHASE_STYLES: Record<TimerState['phase'], PhaseVisualStyle> = {
  IDLE: {
    bannerBg: 'bg-white border-slate-200',
    badgeBg: 'bg-slate-200 text-slate-800',
    badgeLabel: 'SIAP DIMULAI',
    digitColor: 'text-slate-900',
    icon: <Clock className="w-5 h-5 text-slate-600" />,
  },
  READING: {
    bannerBg: 'bg-sky-50 border-sky-300',
    badgeBg: 'bg-sky-700 text-white',
    badgeLabel: 'FASE BACA SOAL',
    digitColor: 'text-sky-950',
    icon: <Clock className="w-5 h-5 text-white" />,
  },
  EXAM: {
    bannerBg: 'bg-emerald-50 border-emerald-300',
    badgeBg: 'bg-emerald-700 text-white',
    badgeLabel: 'UJIAN BERLANGSUNG',
    digitColor: 'text-emerald-950',
    icon: <Play className="w-5 h-5 text-white" />,
  },
  WARNING: {
    bannerBg: 'bg-amber-50 border-amber-400',
    badgeBg: 'bg-amber-600 text-white',
    badgeLabel: 'PERINGATAN 2 MENIT TERAKHIR',
    digitColor: 'text-amber-950',
    icon: <AlertTriangle className="w-5 h-5 text-white" />,
  },
  TRANSITION: {
    bannerBg: 'bg-orange-50 border-orange-400 ring-2 ring-orange-200',
    badgeBg: 'bg-orange-600 text-white',
    badgeLabel: 'WAKTU HABIS — SILAKAN BERPINDAH STASE',
    digitColor: 'text-orange-950',
    icon: <SkipForward className="w-5 h-5 text-white" />,
  },
  PAUSED: {
    bannerBg: 'bg-red-50 border-red-400',
    badgeBg: 'bg-red-700 text-white',
    badgeLabel: 'TIMER DIJEDA / PAUSED',
    digitColor: 'text-red-950',
    icon: <Pause className="w-5 h-5 text-white" />,
  },
  FINISHED: {
    bannerBg: 'bg-slate-900 border-slate-800 text-white',
    badgeBg: 'bg-emerald-600 text-white',
    badgeLabel: 'UJIAN SELESAI — SILAKAN KEMBALI KE RUANG KARANTINA',
    digitColor: 'text-white',
    icon: <CheckCircle2 className="w-5 h-5 text-white" />,
  },
};

function detectPreferredProdi(payload: PublicMonitorPayload): ProdiId {
  const runningPhases = new Set<TimerState['phase']>([
    'READING',
    'EXAM',
    'WARNING',
    'TRANSITION',
    'PAUSED',
  ]);
  const radRunning = runningPhases.has(payload.timers.radiologi.phase);
  const trpRunning = runningPhases.has(payload.timers.trp.phase);
  if (radRunning && trpRunning) {
    return (payload.timers.trp.lastUpdatedAt ?? 0) > (payload.timers.radiologi.lastUpdatedAt ?? 0)
      ? 'trp'
      : 'radiologi';
  }
  if (radRunning) return 'radiologi';
  if (trpRunning) return 'trp';
  if (payload.activeGroupIds.radiologi) return 'radiologi';
  if (payload.activeGroupIds.trp) return 'trp';
  return 'radiologi';
}

export const MonitorView: React.FC = () => {
  const [monitorData, setMonitorData] = useState<PublicMonitorPayload | null>(null);
  const [selectedProdi, setSelectedProdi] = useState<ProdiId>('radiologi');
  const [lastAnnouncement, setLastAnnouncement] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const lastBellSeqRef = useRef<Record<ProdiId, number>>({
    radiologi: 0,
    trp: 0,
  });
  const initialSyncDoneRef = useRef(false);

  // Unlock Web Audio on first user gesture so projector speaker plays bells cleanly
  useEffect(() => {
    const unlock = () => unlockAudio();
    window.addEventListener('pointerdown', unlock, { once: true, passive: true });
    window.addEventListener('keydown', unlock, { once: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', unlock);
      window.removeEventListener('keydown', unlock);
      cancelPendingAnnouncement();
    };
  }, []);

  // Fetch initial monitor snapshot + subscribe to real-time WebSocket updates
  useEffect(() => {
    let cancelled = false;
    let ws: WebSocket | null = null;
    let reconnectTimer: number | null = null;

    let wsConnected = false;
    let unsubCloudTimers: (() => void) | null = null;
    let cloudFallbackStartTimer: number | null = null;

    const buildDefaultTimer = (prodiId: ProdiId, totalRotations: number): TimerState => ({
      prodiId,
      readDuration: 60,
      examDuration: 420,
      transitionDuration: 10,
      totalRotations,
      autoAdvanceRotation: true,
      voiceAnnouncementMode: 'central_only',
      voiceLanguage: 'id',
      status: 'IDLE',
      rotation: 1,
      currentRotation: 1,
      phase: 'IDLE',
      previousPhase: null,
      startedAt: 0,
      remainingSecondsOnPause: 0,
      remainingSeconds: 0,
      pausedBy: null,
      lastUpdatedAt: Date.now(),
      lastBellEvent: null,
    });

    const mergePublicPocketBaseFallback = async (
      baseData: PublicMonitorPayload | null
    ): Promise<PublicMonitorPayload | null> => {
      try {
        const fallbackConfigs = baseData?.prodiConfigs || {
          radiologi: {
            prodiId: 'radiologi' as ProdiId,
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
            prodiId: 'trp' as ProdiId,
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

        const [cloudData, cloudTimers] = await Promise.all([
          loadAppStateFromPocketBase(fallbackConfigs),
          loadRuntimeTimersFromPocketBase(),
        ]);

        const resolvedConfigs =
          baseData && baseData.prodiConfigs.radiologi.stations.length > 0
            ? baseData.prodiConfigs
            : cloudData.prodiConfigs ?? fallbackConfigs;

        const baseTimers: Record<ProdiId, TimerState> = baseData?.timers || {
          radiologi: buildDefaultTimer('radiologi', resolvedConfigs.radiologi.totalRotations),
          trp: buildDefaultTimer('trp', resolvedConfigs.trp.totalRotations),
        };

        const mergedTimers: Record<ProdiId, TimerState> = {
          radiologi:
            cloudTimers.radiologi && baseTimers.radiologi.phase === 'IDLE'
              ? {
                  ...baseTimers.radiologi,
                  status: cloudTimers.radiologi.status ?? baseTimers.radiologi.status,
                  phase: cloudTimers.radiologi.phase ?? baseTimers.radiologi.phase,
                  rotation: cloudTimers.radiologi.rotation ?? baseTimers.radiologi.rotation,
                  currentRotation:
                    cloudTimers.radiologi.currentRotation ?? baseTimers.radiologi.currentRotation,
                  totalRotations:
                    cloudTimers.radiologi.totalRotations ?? baseTimers.radiologi.totalRotations,
                  startedAt: cloudTimers.radiologi.startedAt ?? baseTimers.radiologi.startedAt,
                  remainingSecondsOnPause:
                    cloudTimers.radiologi.remainingSecondsOnPause ??
                    baseTimers.radiologi.remainingSecondsOnPause,
                  remainingSeconds:
                    cloudTimers.radiologi.remainingSeconds ?? baseTimers.radiologi.remainingSeconds,
                  readDuration:
                    cloudTimers.radiologi.readDuration ?? baseTimers.radiologi.readDuration,
                  examDuration:
                    cloudTimers.radiologi.examDuration ?? baseTimers.radiologi.examDuration,
                  transitionDuration:
                    cloudTimers.radiologi.transitionDuration ??
                    baseTimers.radiologi.transitionDuration,
                }
              : baseTimers.radiologi,
          trp:
            cloudTimers.trp && baseTimers.trp.phase === 'IDLE'
              ? {
                  ...baseTimers.trp,
                  status: cloudTimers.trp.status ?? baseTimers.trp.status,
                  phase: cloudTimers.trp.phase ?? baseTimers.trp.phase,
                  rotation: cloudTimers.trp.rotation ?? baseTimers.trp.rotation,
                  currentRotation:
                    cloudTimers.trp.currentRotation ?? baseTimers.trp.currentRotation,
                  totalRotations:
                    cloudTimers.trp.totalRotations ?? baseTimers.trp.totalRotations,
                  startedAt: cloudTimers.trp.startedAt ?? baseTimers.trp.startedAt,
                  remainingSecondsOnPause:
                    cloudTimers.trp.remainingSecondsOnPause ??
                    baseTimers.trp.remainingSecondsOnPause,
                  remainingSeconds:
                    cloudTimers.trp.remainingSeconds ?? baseTimers.trp.remainingSeconds,
                  readDuration: cloudTimers.trp.readDuration ?? baseTimers.trp.readDuration,
                  examDuration: cloudTimers.trp.examDuration ?? baseTimers.trp.examDuration,
                  transitionDuration:
                    cloudTimers.trp.transitionDuration ?? baseTimers.trp.transitionDuration,
                }
              : baseTimers.trp,
        };

        const useCloudGroups = !baseData || baseData.groups.length === 0;
        const useCloudStudents = !baseData || baseData.students.length === 0;

        return {
          prodiConfigs: resolvedConfigs,
          timers: mergedTimers,
          groups: useCloudGroups ? cloudData.groups ?? [] : baseData.groups,
          students: useCloudStudents ? cloudData.students ?? [] : baseData.students,
          activeGroupIds: {
            radiologi:
              baseData?.activeGroupIds.radiologi ||
              cloudTimers.radiologi?.activeGroupId ||
              cloudData.activeGroupIds?.radiologi ||
              null,
            trp:
              baseData?.activeGroupIds.trp ||
              cloudTimers.trp?.activeGroupId ||
              cloudData.activeGroupIds?.trp ||
              null,
          },
        };
      } catch {
        return baseData;
      }
    };

    const loadInitial = async () => {
      try {
        const res = await fetch('/api/monitor');
        if (!res.ok) throw new Error('Gagal memuat data monitor.');
        const data = (await res.json()) as PublicMonitorPayload;
        if (cancelled) return;

        // If local server is cold/empty, automatically hydrate from PocketBase without Admin login
        const finalData =
          data.groups.length === 0
            ? (await mergePublicPocketBaseFallback(data)) || data
            : data;
        if (cancelled) return;

        setMonitorData(finalData);
        setLoadError(null);
        lastBellSeqRef.current.radiologi = finalData.timers.radiologi.lastBellEvent?.seq ?? 0;
        lastBellSeqRef.current.trp = finalData.timers.trp.lastBellEvent?.seq ?? 0;
        if (!initialSyncDoneRef.current) {
          initialSyncDoneRef.current = true;
          setSelectedProdi(detectPreferredProdi(finalData));
        }
      } catch {
        // Server unreachable: serve directly from PocketBase operational data
        const cloudOnly = await mergePublicPocketBaseFallback(null);
        if (!cancelled) {
          if (cloudOnly) {
            setMonitorData(cloudOnly);
            setLoadError(null);
            if (!initialSyncDoneRef.current) {
              initialSyncDoneRef.current = true;
              setSelectedProdi(detectPreferredProdi(cloudOnly));
            }
          } else {
            setLoadError('Tidak dapat terhubung ke server monitor OSCE.');
          }
        }
      }
    };

    const attachCloudTimerListener = () => {
      if (cancelled || wsConnected || unsubCloudTimers) return;
      unsubCloudTimers = subscribeRuntimeTimersFromPocketBase((prodiId, cloudTimer) => {
        if (cancelled || wsConnected) return;
        setMonitorData((prev) => {
          if (!prev) return prev;
          const prevTimer = prev.timers[prodiId];
          return {
            ...prev,
            timers: {
              ...prev.timers,
              [prodiId]: {
                ...prevTimer,
                status: cloudTimer.status ?? prevTimer.status,
                phase: cloudTimer.phase ?? prevTimer.phase,
                rotation: cloudTimer.rotation ?? prevTimer.rotation,
                currentRotation: cloudTimer.currentRotation ?? prevTimer.currentRotation,
                totalRotations: cloudTimer.totalRotations ?? prevTimer.totalRotations,
                startedAt: cloudTimer.startedAt ?? prevTimer.startedAt,
                remainingSecondsOnPause:
                  cloudTimer.remainingSecondsOnPause ?? prevTimer.remainingSecondsOnPause,
                remainingSeconds: cloudTimer.remainingSeconds ?? prevTimer.remainingSeconds,
                readDuration: cloudTimer.readDuration ?? prevTimer.readDuration,
                examDuration: cloudTimer.examDuration ?? prevTimer.examDuration,
                transitionDuration: cloudTimer.transitionDuration ?? prevTimer.transitionDuration,
                pausedBy:
                  cloudTimer.pausedBy !== undefined ? cloudTimer.pausedBy : prevTimer.pausedBy,
                lastBellEvent:
                  cloudTimer.lastBellEvent !== undefined
                    ? cloudTimer.lastBellEvent
                    : prevTimer.lastBellEvent,
                lastUpdatedAt: Date.now(),
              },
            },
            activeGroupIds: {
              ...prev.activeGroupIds,
              [prodiId]: cloudTimer.activeGroupId ?? prev.activeGroupIds[prodiId],
            },
          };
        });
      });
    };

    const detachCloudTimerListener = () => {
      if (unsubCloudTimers) {
        unsubCloudTimers();
        unsubCloudTimers = null;
      }
    };

    const connectWs = () => {
      if (cancelled) return;
      const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
      ws = new WebSocket(`${proto}//${window.location.host}/ws`);

      ws.onopen = () => {
        wsConnected = true;
        detachCloudTimerListener();
        ws?.send(JSON.stringify({ type: 'subscribe_monitor' }));
      };

      ws.onmessage = (evt) => {
        try {
          const msg = JSON.parse(evt.data);
          if (msg.type === 'monitor:sync') {
            const payload = msg.payload as PublicMonitorPayload;
            setMonitorData(payload);
            setLoadError(null);
          } else if (msg.type === 'timer:update') {
            const { prodiId, timer } = msg as { prodiId: ProdiId; timer: TimerState };
            setMonitorData((prev) =>
              prev
                ? {
                    ...prev,
                    timers: { ...prev.timers, [prodiId]: timer },
                  }
                : prev
            );
          }
        } catch {
          // ignore malformed frames
        }
      };

      ws.onclose = () => {
        wsConnected = false;
        attachCloudTimerListener();
        if (!cancelled) {
          reconnectTimer = window.setTimeout(connectWs, 2000);
        }
      };
    };

    loadInitial();
    connectWs();

    // If WS does not connect shortly after mount, subscribe to event-only PocketBase runtimeTimers
    cloudFallbackStartTimer = window.setTimeout(() => {
      if (!wsConnected) {
        attachCloudTimerListener();
      }
    }, 1500);

    return () => {
      cancelled = true;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      if (cloudFallbackStartTimer) clearTimeout(cloudFallbackStartTimer);
      detachCloudTimerListener();
      ws?.close();
    };
  }, []);

  // Always auto-follow whichever prodi/session is currently running
  useEffect(() => {
    if (!monitorData) return;
    setSelectedProdi(detectPreferredProdi(monitorData));
  }, [monitorData]);

  const activeTimer = monitorData?.timers[selectedProdi] ?? null;
  const activeConfig = monitorData?.prodiConfigs[selectedProdi] ?? null;
  const activeVoiceLanguage: VoiceLanguage = activeTimer?.voiceLanguage ?? 'id';
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const isActiveTimerRunning = activeTimer
    ? (activeTimer.status ?? deriveTimerStatus(activeTimer.phase)) === 'RUNNING'
    : false;

  // Local client-side countdown tick derived strictly from (startedAt, remainingSecondsOnPause)
  useEffect(() => {
    setNowMs(Date.now());
    if (!isActiveTimerRunning) return;
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 250);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [
    isActiveTimerRunning,
    activeTimer?.startedAt,
    activeTimer?.remainingSecondsOnPause,
    activeTimer?.phase,
  ]);

  // Play OSCE bell + voice announcements in KOC's active language on monitored prodi (exactly once per event)
  useEffect(() => {
    if (!activeTimer) return;
    if (!activeTimer.lastBellEvent) {
      if (activeTimer.phase === 'IDLE') {
        lastBellSeqRef.current[selectedProdi] = 0;
      }
      return;
    }
    const { seq, type } = activeTimer.lastBellEvent;
    if (seq > lastBellSeqRef.current[selectedProdi]) {
      lastBellSeqRef.current[selectedProdi] = seq;
      const voiceMode = activeTimer.voiceAnnouncementMode ?? 'central_only';
      const spoken = playOsceCue(type, {
        playBell: true,
        playVoice: voiceMode !== 'off',
        lang: activeVoiceLanguage,
        dedupKey: `monitor:${selectedProdi}:${seq}:${type}`,
      });
      if (spoken) {
        setLastAnnouncement(spoken);
      }
    }
  }, [
    activeTimer?.phase,
    activeTimer?.lastBellEvent,
    activeTimer?.voiceAnnouncementMode,
    activeVoiceLanguage,
    selectedProdi,
  ]);

  const effectiveExamDate = activeConfig?.activeExamDate ?? activeConfig?.examDate ?? '';
  const effectiveSession =
    typeof activeConfig?.activeSession === 'number' ? activeConfig.activeSession : 0;

  const prodiGroups = useMemo(() => {
    if (!monitorData) return [];
    return monitorData.groups
      .filter((g) => g.prodiId === selectedProdi)
      .filter((g) => matchesExamSchedule(g, effectiveExamDate, effectiveSession));
  }, [monitorData, selectedProdi, effectiveExamDate, effectiveSession]);

  const kocActiveGroupId = monitorData?.activeGroupIds[selectedProdi] ?? null;
  const effectiveGroupId =
    kocActiveGroupId && prodiGroups.some((g) => g.id === kocActiveGroupId)
      ? kocActiveGroupId
      : kocActiveGroupId && monitorData?.groups.some((g) => g.id === kocActiveGroupId)
        ? kocActiveGroupId
        : prodiGroups[0]?.id || '';

  const activeGroup = useMemo(() => {
    if (!monitorData || !effectiveGroupId) return null;
    return (
      prodiGroups.find((g) => g.id === effectiveGroupId) ||
      monitorData.groups.find((g) => g.id === effectiveGroupId) ||
      null
    );
  }, [monitorData, prodiGroups, effectiveGroupId]);

  const groupStudents = useMemo(() => {
    if (!monitorData || !activeGroup) return [];
    return monitorData.students
      .filter((s) => s.groupId === activeGroup.id)
      .sort((a, b) => a.orderInGroup - b.orderInGroup);
  }, [monitorData, activeGroup]);

  const rotationAssignments = useMemo(() => {
    if (!activeConfig || !activeTimer) return [];
    return computeRotationAssignments(
      activeConfig,
      activeTimer.currentRotation,
      groupStudents
    );
  }, [activeConfig, activeTimer, groupStudents]);

  if (loadError) {
    return (
      <div className="bg-white border border-red-200 rounded-2xl p-8 text-center text-red-700 text-sm">
        {loadError}
      </div>
    );
  }

  if (!monitorData || !activeTimer || !activeConfig) {
    return (
      <div className="bg-white border border-slate-200 rounded-2xl p-10 text-center text-sm text-slate-500">
        Menghubungkan ke Monitor Rotasi &amp; Waktu Real-Time...
      </div>
    );
  }

  const displayRemainingSeconds = computeLocalRemainingSeconds(activeTimer, nowMs);
  const isExamPhase = activeTimer.phase === 'EXAM' || activeTimer.phase === 'WARNING';
  const isFinalTenSeconds =
    isExamPhase && displayRemainingSeconds > 0 && displayRemainingSeconds <= 10;
  const isTransitionPhase = activeTimer.phase === 'TRANSITION';

  const basePhaseStyle = MONITOR_PHASE_STYLES[activeTimer.phase];
  const phaseStyle: PhaseVisualStyle = isFinalTenSeconds
    ? {
        bannerBg: 'bg-rose-50 border-rose-500 ring-4 ring-rose-200',
        badgeBg: 'bg-rose-600 text-white animate-pulse',
        badgeLabel: '10 DETIK TERAKHIR · BERSIAP PINDAH STASE',
        digitColor: 'text-rose-700 animate-pulse',
        icon: <AlertTriangle className="w-5 h-5 text-white animate-bounce" />,
      }
    : basePhaseStyle;

  const isDarkFinished = activeTimer.phase === 'FINISHED';

  return (
    <div className="space-y-6">
      {/* Read-Only Active Exam & Session Status Strip (No Interactive Controls) */}
      <div className="flex flex-wrap items-center justify-between gap-3 bg-white border border-slate-200 rounded-xl px-4 py-3 select-none">
        <div className="flex flex-wrap items-center gap-2.5">
          <div className="inline-flex items-center gap-2 text-sm font-bold text-slate-900">
            <Monitor className="w-4 h-4 text-teal-700 shrink-0" />
            <span>Monitor Rotasi &amp; Waktu</span>
          </div>
          <span className="text-slate-300">|</span>
          <span className="px-2.5 py-1 rounded-md bg-teal-50 border border-teal-200 text-xs sm:text-sm font-bold text-teal-900">
            {activeConfig.name} ({activeConfig.totalRotations} Rotasi)
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-700">
          {(isValidIsoDate(effectiveExamDate) || effectiveSession > 0) && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-50 border border-slate-200">
              <Calendar className="w-3.5 h-3.5 text-teal-700 shrink-0" />
              <span>
                {isValidIsoDate(effectiveExamDate)
                  ? formatIndonesianDate(effectiveExamDate)
                  : 'Semua Tanggal'}
                {effectiveSession > 0 ? ` · Sesi ${effectiveSession}` : ''}
              </span>
            </span>
          )}
          {activeGroup && (
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-50 border border-slate-200">
              <Users className="w-3.5 h-3.5 text-teal-700 shrink-0" />
              <span>
                {activeGroup.name} ({activeGroup.daySession})
              </span>
            </span>
          )}
          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-slate-50 border border-slate-200 text-slate-600">
            <Globe className="w-3.5 h-3.5 text-teal-700 shrink-0" />
            <span>{activeVoiceLanguage.toUpperCase()}</span>
          </span>
        </div>
      </div>

      {/* 1. Banner Hitung Mundur Utama (Real-Time) */}
      <section
        aria-label="Banner Hitung Mundur Utama"
        className={`rounded-2xl border-2 p-6 sm:p-8 transition-colors duration-200 ${phaseStyle.bannerBg}`}
      >
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
          {/* Left: Giant Countdown Clock */}
          <div className="flex flex-col sm:flex-row sm:items-center gap-5 sm:gap-8">
            <div
              className={`font-mono-tabular text-6xl sm:text-7xl lg:text-8xl font-bold tracking-tight leading-none ${phaseStyle.digitColor}`}
            >
              {formatDurationMMSS(displayRemainingSeconds)}
            </div>

            <div className="space-y-3">
              {/* Contrast Phase Status Badge */}
              <div
                className={`inline-flex items-center gap-2 px-4 py-1.5 rounded-lg text-xs sm:text-sm font-bold tracking-wide ${phaseStyle.badgeBg}`}
              >
                {phaseStyle.icon}
                <span>{phaseStyle.badgeLabel}</span>
              </div>

              <div className="space-y-1">
                <div
                  className={`text-lg sm:text-xl font-bold ${
                    isDarkFinished ? 'text-white' : 'text-slate-900'
                  }`}
                >
                  {activeConfig.name}
                </div>
                <div
                  className={`flex flex-wrap items-center gap-x-3 gap-y-1 text-sm sm:text-base ${
                    isDarkFinished ? 'text-slate-300' : 'text-slate-700'
                  }`}
                >
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <Users className="w-4 h-4 text-teal-700 shrink-0" />
                    <span>
                      {activeGroup
                        ? `${activeGroup.name} · ${activeGroup.daySession}`
                        : 'Tidak ada kelompok terjadwal pada tanggal & sesi ini'}
                    </span>
                  </span>
                  {(isValidIsoDate(effectiveExamDate) || effectiveSession > 0) && (
                    <span
                      className={`px-2 py-0.5 rounded text-xs font-semibold ${
                        isDarkFinished
                          ? 'bg-slate-800 text-emerald-300'
                          : 'bg-teal-50 border border-teal-200 text-teal-900'
                      }`}
                    >
                      Jadwal Monitor:{' '}
                      {isValidIsoDate(effectiveExamDate)
                        ? formatIndonesianDate(effectiveExamDate)
                        : 'Semua Tanggal'}
                      {effectiveSession > 0 ? ` · Sesi ${effectiveSession}` : ' · Semua Sesi'}
                    </span>
                  )}
                </div>
              </div>
            </div>
          </div>

          {/* Right: Current Rotation Card */}
          <div className="flex flex-wrap lg:flex-col items-start lg:items-end justify-between gap-3">
            <div
              className={`rounded-xl px-5 py-3.5 border text-left lg:text-right ${
                isDarkFinished
                  ? 'bg-slate-800 border-slate-700 text-white'
                  : 'bg-white/90 border-slate-200 text-slate-900'
              }`}
            >
              <div
                className={`text-xs font-semibold uppercase tracking-wider ${
                  isDarkFinished ? 'text-slate-400' : 'text-slate-500'
                }`}
              >
                Putaran Saat Ini
              </div>
              <div className="text-2xl sm:text-3xl font-bold font-mono-tabular mt-0.5">
                Rotasi {activeTimer.currentRotation}{' '}
                <span
                  className={`text-base sm:text-lg font-medium ${
                    isDarkFinished ? 'text-slate-300' : 'text-slate-500'
                  }`}
                >
                  dari {activeTimer.totalRotations}
                </span>
              </div>
              <div
                className={`text-xs font-mono-tabular mt-1 ${
                  isDarkFinished ? 'text-slate-400' : 'text-slate-500'
                }`}
              >
                Baca {activeTimer.readDuration}d · Ujian {activeTimer.examDuration}d · Pindah{' '}
                {activeTimer.transitionDuration ?? 10}d
              </div>
            </div>

            {isFinalTenSeconds && (
              <div
                role="alert"
                className="px-3.5 py-2 rounded-lg bg-rose-600 text-white text-xs sm:text-sm font-bold inline-flex items-center gap-2 animate-pulse"
              >
                <Bell className="w-4 h-4 shrink-0" />
                <span>
                  Perpindahan stase dalam {displayRemainingSeconds} detik!
                </span>
              </div>
            )}

            {isTransitionPhase && (
              <div className="px-3.5 py-2 rounded-lg bg-orange-600 text-white text-xs sm:text-sm font-bold inline-flex items-center gap-2">
                <SkipForward className="w-4 h-4 shrink-0" />
                <span>
                  Silakan berpindah ke stase berikutnya · Rotasi {activeTimer.currentRotation + 1}{' '}
                  dalam {displayRemainingSeconds}d
                </span>
              </div>
            )}

            {activeTimer.phase === 'PAUSED' && activeTimer.pausedBy && (
              <div className="px-3.5 py-2 rounded-lg bg-red-100 border border-red-300 text-red-900 text-xs sm:text-sm font-semibold">
                Dijeda oleh: {activeTimer.pausedBy.examinerName} ({activeTimer.pausedBy.stationName})
              </div>
            )}

            {lastAnnouncement && activeTimer.phase !== 'IDLE' && (
              <div
                className={`text-xs font-medium inline-flex items-center gap-1.5 ${
                  isDarkFinished ? 'text-emerald-300' : 'text-slate-600'
                }`}
              >
                <Volume2 className="w-3.5 h-3.5 text-teal-600 shrink-0" />
                <span>Pengumuman suara: &ldquo;{lastAnnouncement}&rdquo;</span>
              </div>
            )}
          </div>
        </div>
      </section>

      {/* 2. Papan Peta Perputaran Mahasiswa di Setiap Stase (Live Station Rotation Board) */}
      <section aria-label="Papan Peta Perputaran Mahasiswa" className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-lg sm:text-xl font-bold text-slate-900">
              Peta Posisi Peserta di Setiap Stase (Rotasi {activeTimer.currentRotation} /{' '}
              {activeTimer.totalRotations})
            </h2>
            <p className="text-sm text-slate-500">
              {activeConfig.stations.length} Stase Ujian Aktif + 1 Stase Istirahat (Posisi #
              {activeConfig.restStationPosition}). Posisi peserta otomatis bergeser ke bilik
              berikutnya setiap pergantian rotasi.
            </p>
          </div>
          {activeGroup && (
            <div className="px-3.5 py-1.5 rounded-lg bg-teal-50 border border-teal-200 text-xs sm:text-sm font-semibold text-teal-900">
              {activeGroup.name} · {groupStudents.length} Peserta Terdaftar
            </div>
          )}
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4">
          {rotationAssignments.map(({ slot, participantOrder, student, nextSlot }) => {
            const isRest = slot.type === 'REST';
            const nextDestinationLabel = nextSlot
              ? nextSlot.type === 'REST'
                ? `Bilik ${nextSlot.rotationNumber} · Stase Istirahat`
                : `Bilik ${nextSlot.rotationNumber} · Stase ${nextSlot.station!.order}: ${nextSlot.station!.name}`
              : null;

            return (
              <article
                key={`booth-${slot.rotationNumber}`}
                className={`rounded-xl border-2 flex flex-col justify-between overflow-hidden transition-colors ${
                  isRest
                    ? 'bg-amber-50/70 border-amber-300'
                    : isTransitionPhase
                    ? 'bg-white border-orange-300 shadow-sm'
                    : 'bg-white border-slate-200'
                }`}
              >
                {/* Booth Header */}
                <div
                  className={`px-4 py-3 border-b flex items-start justify-between gap-2 ${
                    isRest
                      ? 'bg-amber-100/80 border-amber-200'
                      : 'bg-slate-50 border-slate-200'
                  }`}
                >
                  <div className="min-w-0">
                    <div className="text-xs font-mono-tabular font-bold uppercase tracking-wide text-slate-500">
                      Bilik #{slot.rotationNumber}
                    </div>
                    <h3
                      className={`text-sm font-bold leading-snug mt-0.5 ${
                        isRest ? 'text-amber-950' : 'text-slate-900'
                      }`}
                    >
                      {isRest
                        ? 'Stase Istirahat'
                        : `Stase ${slot.station!.order}: ${slot.station!.name}`}
                    </h3>
                  </div>

                  {isRest ? (
                    <span className="shrink-0 inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-amber-700 text-white text-[11px] font-bold tracking-wide">
                      <Coffee className="w-3.5 h-3.5" />
                      <span>SEDANG ISTIRAHAT</span>
                    </span>
                  ) : (
                    <span className="shrink-0 px-2 py-0.5 rounded-md bg-teal-100 text-teal-800 text-[11px] font-bold">
                      UJIAN
                    </span>
                  )}
                </div>

                {/* Occupant Info */}
                <div className="p-4 flex-1 flex flex-col justify-center">
                  <div className="flex items-center justify-between gap-2 mb-2">
                    <span
                      className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-xs font-bold font-mono-tabular ${
                        isRest
                          ? 'bg-amber-200/80 text-amber-950'
                          : 'bg-slate-900 text-white'
                      }`}
                    >
                      <User className="w-3.5 h-3.5" />
                      <span>Peserta #{student ? student.orderInGroup : participantOrder}</span>
                    </span>

                    {student?.kelas && (
                      <span className="text-xs font-semibold text-slate-600 bg-slate-100 px-2 py-0.5 rounded">
                        {student.kelas}
                      </span>
                    )}
                  </div>

                  {student ? (
                    <div>
                      <div className="text-base sm:text-lg font-bold text-slate-900 leading-snug">
                        {student.name}
                      </div>
                      <div className="text-sm font-mono-tabular font-medium text-slate-600 mt-0.5">
                        NIM: {student.nim}
                      </div>
                    </div>
                  ) : (
                    <div className="py-2 text-sm text-slate-400 italic">
                      {activeGroup
                        ? `Slot Peserta #${participantOrder} kosong`
                        : `Menunggu Kelompok Aktif (Slot #${participantOrder})`}
                    </div>
                  )}
                </div>

                {/* Next Station Preview Footer */}
                <div
                  className={`px-4 py-2.5 border-t text-xs ${
                    isTransitionPhase || isFinalTenSeconds
                      ? 'bg-orange-100 border-orange-200 text-orange-950 font-semibold'
                      : isRest
                      ? 'bg-amber-100/50 border-amber-200 text-amber-900'
                      : 'bg-slate-50 border-slate-200 text-slate-600'
                  }`}
                >
                  <div className="text-[11px] uppercase tracking-wide font-semibold opacity-75">
                    Tujuan Stase Berikutnya
                  </div>
                  {nextDestinationLabel ? (
                    <div className="mt-0.5 flex items-center gap-1.5 font-semibold text-slate-900">
                      <ArrowRight className="w-3.5 h-3.5 text-teal-700 shrink-0" />
                      <span className="truncate" title={nextDestinationLabel}>
                        {nextDestinationLabel}
                      </span>
                    </div>
                  ) : (
                    <div className="mt-0.5 font-semibold text-emerald-800">
                      ✓ Rotasi terakhir · Selesai ujian
                    </div>
                  )}
                </div>
              </article>
            );
          })}
        </div>
      </section>
    </div>
  );
};
