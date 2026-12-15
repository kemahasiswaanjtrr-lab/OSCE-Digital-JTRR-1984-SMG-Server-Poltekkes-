import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Bell,
  CheckCircle2,
  Clock,
  Megaphone,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';
import {
  BellEventType,
  ProdiConfig,
  TimerState,
  UserRole,
  VoiceAnnouncementMode,
  VoiceLanguage,
} from '../types/osce';
import {
  computeLocalRemainingSeconds,
  deriveTimerStatus,
  formatDurationMMSS,
  formatIndonesianDate,
  isValidIsoDate,
} from '../utils/osceHelpers';
import {
  IndonesianVoiceInfo,
  OSCE_ANNOUNCEMENT_STAGES,
  cancelPendingAnnouncement,
  getAnnouncementText,
  getIndonesianVoiceInfo,
  playOsceCue,
  playOsceStageTest,
  subscribeVoiceChanges,
  unlockAndTestAudio,
  unlockAudio,
} from '../utils/audioBell';

interface TimerBannerProps {
  timer: TimerState;
  prodiConfig: ProdiConfig;
  role: UserRole;
  activeStationId?: string;
  activeGroupId?: string;
  activeGroupLabel?: string;
  onAdminAction?: (
    action:
      | 'start'
      | 'pause'
      | 'resume'
      | 'reset'
      | 'next_rotation'
      | 'set_rotation'
      | 'announce_prep',
    rotation?: number
  ) => Promise<void>;
  onAdminConfig?: (payload: {
    readDuration: number;
    examDuration: number;
    transitionDuration: number;
    totalRotations: number;
    autoAdvanceRotation: boolean;
    voiceAnnouncementMode: VoiceAnnouncementMode;
    voiceLanguage?: VoiceLanguage;
  }) => Promise<void>;
  onEmergencyPause?: (reason: string) => Promise<void>;
}

const PAUSE_REASON_PRESETS = [
  'Kendala alat',
  'Pasien simulasi butuh jeda',
  'Kendala teknis aplikasi',
  'Peserta butuh penanganan mendesak',
];

const PHASE_STYLES: Record<
  TimerState['phase'],
  {
    container: string;
    labelText: string;
    title: string;
    digitColor: string;
    icon: React.ReactNode;
  }
> = {
  IDLE: {
    container: 'bg-white border-slate-200',
    labelText: 'text-slate-600',
    title: 'SIAP DIMULAI',
    digitColor: 'text-slate-900',
    icon: <Clock className="w-5 h-5 text-slate-500" />,
  },
  READING: {
    container: 'bg-sky-50 border-sky-300',
    labelText: 'text-sky-800',
    title: 'FASE BACA SOAL',
    digitColor: 'text-sky-950',
    icon: <Clock className="w-5 h-5 text-sky-700" />,
  },
  EXAM: {
    container: 'bg-emerald-50 border-emerald-300',
    labelText: 'text-emerald-800',
    title: 'UJIAN BERLANGSUNG',
    digitColor: 'text-emerald-950',
    icon: <Play className="w-5 h-5 text-emerald-700" />,
  },
  WARNING: {
    container: 'bg-amber-50 border-amber-400',
    labelText: 'text-amber-900',
    title: 'PERINGATAN 2 MENIT TERAKHIR',
    digitColor: 'text-amber-950',
    icon: <AlertTriangle className="w-5 h-5 text-amber-700" />,
  },
  TRANSITION: {
    container: 'bg-orange-50 border-orange-300',
    labelText: 'text-orange-900',
    title: 'WAKTU PERPINDAHAN RUANGAN',
    digitColor: 'text-orange-950',
    icon: <SkipForward className="w-5 h-5 text-orange-700" />,
  },
  PAUSED: {
    container: 'bg-red-50 border-red-400',
    labelText: 'text-red-900',
    title: 'PAUSE DARURAT / UJIAN DIJEDA',
    digitColor: 'text-red-950',
    icon: <Pause className="w-5 h-5 text-red-700" />,
  },
  FINISHED: {
    container: 'bg-slate-900 border-slate-800 text-white',
    labelText: 'text-emerald-300',
    title: 'UJIAN SELESAI · SELURUH ROTASI SELESAI',
    digitColor: 'text-white',
    icon: <CheckCircle2 className="w-5 h-5 text-emerald-400" />,
  },
};

export const TimerBanner: React.FC<TimerBannerProps> = ({
  timer,
  prodiConfig,
  role,
  activeStationId,
  activeGroupId,
  activeGroupLabel,
  onAdminAction,
  onAdminConfig,
  onEmergencyPause,
}) => {
  const isTimerController = role === 'admin' || role === 'it';
  const [muted, setMuted] = useState(false);
  const [audioActivated, setAudioActivated] = useState(false);
  const [lastAnnouncement, setLastAnnouncement] = useState<string | null>(null);
  const [showConfig, setShowConfig] = useState(false);
  const [showVoiceTester, setShowVoiceTester] = useState(false);
  const [testingStageType, setTestingStageType] = useState<BellEventType | null>(null);
  const [readSec, setReadSec] = useState(timer.readDuration);
  const [examSec, setExamSec] = useState(timer.examDuration);
  const [transitionSec, setTransitionSec] = useState(timer.transitionDuration ?? 10);
  const [rotations, setRotations] = useState(timer.totalRotations);
  const [autoAdvance, setAutoAdvance] = useState(timer.autoAdvanceRotation);
  const [voiceMode, setVoiceMode] = useState<VoiceAnnouncementMode>(
    timer.voiceAnnouncementMode ?? 'central_only'
  );
  const [voiceLang, setVoiceLang] = useState<VoiceLanguage>(timer.voiceLanguage ?? 'id');
  const effectiveVoiceLanguage = timer.voiceLanguage ?? 'id';
  const [voiceInfo, setVoiceInfo] = useState<IndonesianVoiceInfo>(() =>
    getIndonesianVoiceInfo(effectiveVoiceLanguage)
  );
  const [busy, setBusy] = useState(false);
  const [pauseModalOpen, setPauseModalOpen] = useState(false);
  const [pauseReason, setPauseReason] = useState('');
  const [pauseError, setPauseError] = useState<string | null>(null);

  const lastBellSeqRef = useRef<number>(timer.lastBellEvent?.seq ?? 0);
  const lastProdiRef = useRef<string>(timer.prodiId);

  useEffect(() => {
    const handleFirstGesture = () => {
      unlockAudio();
    };
    window.addEventListener('pointerdown', handleFirstGesture, { once: true, passive: true });
    window.addEventListener('keydown', handleFirstGesture, { once: true, passive: true });
    return () => {
      window.removeEventListener('pointerdown', handleFirstGesture);
      window.removeEventListener('keydown', handleFirstGesture);
      cancelPendingAnnouncement();
    };
  }, []);

  useEffect(() => {
    const unsubscribeVoices = subscribeVoiceChanges((info) => {
      setVoiceInfo(info);
    }, effectiveVoiceLanguage);
    return () => {
      unsubscribeVoices();
    };
  }, [effectiveVoiceLanguage]);

  useEffect(() => {
    setReadSec(timer.readDuration);
    setExamSec(timer.examDuration);
    setTransitionSec(timer.transitionDuration ?? 10);
    setRotations(timer.totalRotations);
    setAutoAdvance(timer.autoAdvanceRotation);
    setVoiceMode(timer.voiceAnnouncementMode ?? 'central_only');
    setVoiceLang(timer.voiceLanguage ?? 'id');
  }, [
    timer.readDuration,
    timer.examDuration,
    timer.transitionDuration,
    timer.totalRotations,
    timer.autoAdvanceRotation,
    timer.voiceAnnouncementMode,
    timer.voiceLanguage,
  ]);

  const effectiveVoiceMode: VoiceAnnouncementMode = timer.voiceAnnouncementMode ?? 'central_only';

  useEffect(() => {
    if (lastProdiRef.current !== timer.prodiId) {
      lastProdiRef.current = timer.prodiId;
      lastBellSeqRef.current = timer.lastBellEvent?.seq ?? 0;
      return;
    }
    if (!timer.lastBellEvent) {
      if (timer.phase === 'IDLE') {
        lastBellSeqRef.current = 0;
      }
      return;
    }
    const { seq, type } = timer.lastBellEvent;
    if (seq > lastBellSeqRef.current) {
      lastBellSeqRef.current = seq;

      const allowExaminerAudio = effectiveVoiceMode === 'all_devices';
      const playBell = !muted && (isTimerController || allowExaminerAudio);
      const playVoice =
        !muted &&
        effectiveVoiceMode !== 'off' &&
        (isTimerController || allowExaminerAudio);

      const spoken = playOsceCue(type, {
        playBell,
        playVoice,
        lang: effectiveVoiceLanguage,
        dedupKey: `banner:${timer.prodiId}:${seq}:${type}`,
      });
      if (spoken) {
        setLastAnnouncement(spoken);
      }
    }
  }, [
    timer.prodiId,
    timer.phase,
    timer.lastBellEvent,
    muted,
    role,
    effectiveVoiceMode,
    effectiveVoiceLanguage,
  ]);

  const timerStatus = timer.status ?? deriveTimerStatus(timer.phase);
  const isRunning = timerStatus === 'RUNNING';
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  // Local client-side countdown tick derived strictly from (startedAt, remainingSecondsOnPause)
  useEffect(() => {
    setNowMs(Date.now());
    if (!isRunning) return;
    const intervalId = window.setInterval(() => {
      setNowMs(Date.now());
    }, 250);
    return () => {
      window.clearInterval(intervalId);
    };
  }, [isRunning, timer.startedAt, timer.remainingSecondsOnPause, timer.phase]);

  const displayRemainingSeconds = computeLocalRemainingSeconds(timer, nowMs);

  const isExamPhase = timer.phase === 'EXAM' || timer.phase === 'WARNING';
  const isFinalTenSeconds =
    isExamPhase && displayRemainingSeconds > 0 && displayRemainingSeconds <= 10;

  const baseStyle = PHASE_STYLES[timer.phase];
  const style = isFinalTenSeconds
    ? {
        container: 'bg-rose-50 border-rose-500 ring-2 ring-rose-300 shadow-sm',
        labelText: 'text-rose-900',
        title: '10 DETIK TERAKHIR · BERSIAP BERGANTI RUANGAN',
        digitColor: 'text-rose-700 animate-pulse',
        icon: <AlertTriangle className="w-5 h-5 text-rose-700 animate-bounce" />,
      }
    : baseStyle;

  const handleAction = async (
    action:
      | 'start'
      | 'pause'
      | 'resume'
      | 'reset'
      | 'next_rotation'
      | 'set_rotation'
      | 'announce_prep'
  ) => {
    if (!onAdminAction || busy) return;
    unlockAudio();
    setAudioActivated(true);
    setBusy(true);
    try {
      await onAdminAction(action);
    } finally {
      setBusy(false);
    }
  };

  const handleTestVoiceAndBell = () => {
    setMuted(false);
    setAudioActivated(true);
    setTestingStageType(null);
    const result = unlockAndTestAudio(effectiveVoiceLanguage);
    setLastAnnouncement(result.text);
    setVoiceInfo(result.voiceInfo);
  };

  const handleTestSpecificStage = (stageType: BellEventType) => {
    setMuted(false);
    setAudioActivated(true);
    setTestingStageType(stageType);
    const result = playOsceStageTest(stageType, effectiveVoiceLanguage);
    setLastAnnouncement(result.text);
    setVoiceInfo(result.voiceInfo);
  };

  const handleStopStageTest = () => {
    cancelPendingAnnouncement();
    setTestingStageType(null);
  };

  const handleSaveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onAdminConfig || busy) return;
    setBusy(true);
    try {
      await onAdminConfig({
        readDuration: Number(readSec),
        examDuration: Number(examSec),
        transitionDuration: Number(transitionSec),
        totalRotations: Number(rotations),
        autoAdvanceRotation: autoAdvance,
        voiceAnnouncementMode: voiceMode,
        voiceLanguage: voiceLang,
      });
      setShowConfig(false);
    } finally {
      setBusy(false);
    }
  };

  const handleOpenPauseModal = () => {
    if (!onEmergencyPause || busy || !isRunning) return;
    unlockAudio();
    setPauseError(null);
    setPauseModalOpen(true);
  };

  const handleConfirmEmergencyPause = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onEmergencyPause || busy) return;
    const trimmed = pauseReason.trim();
    if (trimmed.length < 3) {
      setPauseError('Mohon pilih atau ketik alasan pause minimal 3 karakter sebelum mengirim.');
      return;
    }
    unlockAudio();
    setBusy(true);
    setPauseError(null);
    try {
      await onEmergencyPause(trimmed);
      setPauseModalOpen(false);
      setPauseReason('');
    } catch (err) {
      setPauseError(
        err instanceof Error ? err.message : 'Gagal mengirim permintaan pause ke server.'
      );
    } finally {
      setBusy(false);
    }
  };

  return (
    <section
      aria-label="Timer Hitung Mundur Terpusat"
      className={`rounded-xl border transition-colors duration-200 p-4 sm:p-5 ${style.container}`}
    >
      <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
        {/* Left: Phase + Countdown */}
        <div className="flex flex-col sm:flex-row sm:items-center gap-4 sm:gap-6">
          <div
            className={`font-mono-tabular text-5xl sm:text-6xl font-bold tracking-tight leading-none ${style.digitColor}`}
          >
            {formatDurationMMSS(displayRemainingSeconds)}
          </div>

          <div className="space-y-1">
            <div className="flex items-center gap-2">
              {style.icon}
              <span className={`text-sm font-bold tracking-wide ${style.labelText}`}>
                {style.title}
              </span>
            </div>

            <div
              className={`text-sm flex flex-wrap items-center gap-x-2 gap-y-1 ${
                timer.phase === 'FINISHED' ? 'text-slate-300' : 'text-slate-600'
              }`}
            >
              <span className="font-semibold">{prodiConfig.name}</span>
              {(isValidIsoDate(prodiConfig.activeExamDate) ||
                (typeof prodiConfig.activeSession === 'number' &&
                  prodiConfig.activeSession > 0)) && (
                <>
                  <span aria-hidden="true">·</span>
                  <span className="font-semibold text-teal-700">
                    {isValidIsoDate(prodiConfig.activeExamDate)
                      ? formatIndonesianDate(prodiConfig.activeExamDate)
                      : 'Semua Tanggal'}
                    {typeof prodiConfig.activeSession === 'number' &&
                    prodiConfig.activeSession > 0
                      ? ` · Sesi ${prodiConfig.activeSession}`
                      : ''}
                  </span>
                </>
              )}
              {activeGroupLabel && (
                <>
                  <span aria-hidden="true">·</span>
                  <span
                    className={`font-semibold ${
                      timer.phase === 'FINISHED' ? 'text-emerald-300' : 'text-teal-800'
                    }`}
                  >
                    {activeGroupLabel}
                  </span>
                </>
              )}
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">
                Rotasi {timer.currentRotation} / {timer.totalRotations}
              </span>
              <span aria-hidden="true">·</span>
              <span className="font-mono-tabular">
                Baca {timer.readDuration}d / Ujian {timer.examDuration}d / Pindah{' '}
                {timer.transitionDuration ?? 10}d
              </span>
            </div>

            {isFinalTenSeconds && (
              <div
                role="alert"
                className="mt-1.5 text-xs sm:text-sm font-bold text-rose-900 bg-rose-100 border border-rose-300 rounded-lg px-3 py-1.5 inline-flex items-center gap-2 animate-pulse"
              >
                <Bell className="w-4 h-4 text-rose-700 shrink-0" />
                <span>
                  Hitung mundur akhir ujian: {displayRemainingSeconds} detik lagi berganti ruangan
                </span>
              </div>
            )}

            {timer.phase === 'TRANSITION' && (
              <div className="mt-1.5 text-xs sm:text-sm font-semibold text-orange-900 bg-orange-100 border border-orange-300 rounded-lg px-3 py-1.5 inline-flex items-center gap-2">
                <SkipForward className="w-4 h-4 text-orange-700 shrink-0" />
                <span>
                  Peserta berpindah tempat ke stase berikutnya · Rotasi {timer.currentRotation + 1}{' '}
                  dimulai dalam {displayRemainingSeconds} detik
                </span>
              </div>
            )}

            {timer.phase === 'FINISHED' && (
              <div className="mt-1.5 text-xs sm:text-sm font-semibold text-emerald-300 bg-slate-800 border border-slate-700 rounded-lg px-3 py-1.5 inline-flex items-center gap-2">
                <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                <span>Ujian telah selesai. Silakan kembali ke ruang karantina.</span>
              </div>
            )}

            {lastAnnouncement && (timer.phase !== 'IDLE' || audioActivated) && (
              <div
                className={`mt-1.5 text-xs font-medium inline-flex items-center gap-1.5 ${
                  timer.phase === 'FINISHED' ? 'text-slate-300' : 'text-slate-600'
                }`}
              >
                <Volume2 className="w-3.5 h-3.5 text-teal-700 shrink-0" />
                <span>Pengumuman suara: &ldquo;{lastAnnouncement}&rdquo;</span>
              </div>
            )}

            {timer.phase === 'PAUSED' && timer.pausedBy && (
              <div className="mt-1.5 text-sm font-medium text-red-900 bg-red-100/80 border border-red-200 rounded-lg px-3 py-1.5 inline-flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <span className="font-semibold">Dijeda oleh: {timer.pausedBy.examinerName}</span>
                <span aria-hidden="true">·</span>
                <span>{timer.pausedBy.stationName}</span>
                {timer.pausedBy.groupName !== '-' && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span>{timer.pausedBy.groupName}</span>
                  </>
                )}
                {timer.pausedBy.reason && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="font-semibold text-red-950">
                      Alasan: &ldquo;{timer.pausedBy.reason}&rdquo;
                    </span>
                  </>
                )}
              </div>
            )}
          </div>
        </div>

        {/* Right: Role-Scoped Controls */}
        <div className="flex flex-wrap items-center gap-2.5">
          {isTimerController || effectiveVoiceMode === 'all_devices' ? (
            <button
              type="button"
              onClick={() => {
                unlockAudio();
                setMuted((m) => !m);
              }}
              className={`min-h-11 px-3 py-2 rounded-lg border text-sm font-medium inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                timer.phase === 'FINISHED'
                  ? 'border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50'
              }`}
              title={muted ? 'Aktifkan suara bel & pengumuman' : 'Bisukan audio di perangkat ini'}
            >
              {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4 text-teal-700" />}
              <span>{muted ? 'Audio Bisu' : 'Suara & Bel Aktif'}</span>
            </button>
          ) : (
            <div
              className={`min-h-11 px-3 py-2 rounded-lg border text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 ${
                timer.phase === 'FINISHED'
                  ? 'border-slate-700 bg-slate-800 text-slate-300'
                  : 'border-slate-200 bg-slate-50 text-slate-600'
              }`}
              title="Pengumuman suara diputar terpusat dari Layar KOC / Monitor Proyektor agar tidak bertabrakan di ruangan"
            >
              <VolumeX className="w-3.5 h-3.5" />
              <span>Audio Terpusat (KOC / Monitor)</span>
            </div>
          )}

          {isTimerController ? (
            <>
              <div className="flex flex-col items-start gap-1">
                <button
                  type="button"
                  onClick={handleTestVoiceAndBell}
                  className={`min-h-11 px-3.5 py-2 rounded-lg border text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                    audioActivated
                      ? 'border-teal-300 bg-teal-50 text-teal-900 hover:bg-teal-100'
                      : 'border-amber-300 bg-amber-50 text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  <Bell className="w-4 h-4" />
                  <span>
                    {audioActivated ? 'Audio Aktif · Tes Suara' : 'Aktifkan Audio / Tes Suara'}
                  </span>
                </button>
                <span
                  className={`text-[11px] font-medium px-1 inline-flex items-center gap-1.5 ${
                    timer.phase === 'FINISHED'
                      ? 'text-slate-300'
                      : voiceInfo.isIndonesian
                        ? 'text-teal-800'
                        : 'text-slate-500'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      voiceInfo.isIndonesian ? 'bg-emerald-500' : 'bg-amber-500'
                    }`}
                  />
                  <span>
                    Profil Suara ({effectiveVoiceLanguage === 'en' ? 'EN' : 'ID'}):{' '}
                    {voiceInfo.voiceName} ({voiceInfo.voiceLang})
                  </span>
                </span>
              </div>

              <button
                type="button"
                onClick={() => setShowVoiceTester((v) => !v)}
                className={`min-h-11 px-3 py-2 rounded-lg border text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer transition-colors ${
                  showVoiceTester
                    ? 'border-teal-600 bg-teal-700 text-white hover:bg-teal-800'
                    : 'border-teal-300 bg-white text-teal-800 hover:bg-teal-50'
                }`}
                title="Buka panel uji coba suara 6 tahap pengumuman otomatis untuk pengecekan speaker"
              >
                <Megaphone className="w-4 h-4" />
                <span>Uji Speaker (6 Tahap)</span>
              </button>

              <button
                type="button"
                onClick={() => setShowConfig((v) => !v)}
                className="min-h-11 px-3 py-2 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 text-sm font-medium inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <SlidersHorizontal className="w-4 h-4" />
                <span>Atur Waktu</span>
              </button>

              {timer.phase === 'IDLE' && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleAction('announce_prep')}
                  className="min-h-11 px-3.5 py-2 rounded-lg border border-sky-300 bg-sky-50 hover:bg-sky-100 disabled:opacity-50 text-sky-900 text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                  title="Putar pengumuman suara persiapan awal sesi sebelum timer dimulai"
                >
                  <Megaphone className="w-4 h-4" />
                  <span>Umumkan Persiapan</span>
                </button>
              )}

              {timer.phase === 'IDLE' || timer.phase === 'FINISHED' ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleAction('start')}
                  className="min-h-11 px-5 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Play className="w-4 h-4" />
                  <span>Mulai Ujian</span>
                </button>
              ) : timer.phase === 'PAUSED' ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleAction('resume')}
                  className="min-h-11 px-5 py-2 rounded-lg bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Play className="w-4 h-4" />
                  <span>Lanjutkan (Resume)</span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleAction('pause')}
                  className="min-h-11 px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 disabled:opacity-50 text-white text-sm font-semibold inline-flex items-center gap-2 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <Pause className="w-4 h-4" />
                  <span>Jeda</span>
                </button>
              )}

              {timer.phase !== 'IDLE' && timer.currentRotation < timer.totalRotations && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleAction('next_rotation')}
                  className="min-h-11 px-3.5 py-2 rounded-lg border border-slate-200 bg-white text-slate-700 hover:bg-slate-50 text-sm font-medium inline-flex items-center gap-2 whitespace-nowrap shrink-0"
                >
                  <SkipForward className="w-4 h-4" />
                  <span>Rotasi Berikutnya</span>
                </button>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={() => handleAction('reset')}
                className="min-h-11 px-3.5 py-2 rounded-lg border border-red-200 bg-white text-red-700 hover:bg-red-50 text-sm font-medium inline-flex items-center gap-2 whitespace-nowrap shrink-0"
              >
                <RotateCcw className="w-4 h-4" />
                <span>Reset</span>
              </button>
            </>
          ) : (
            <button
              type="button"
              disabled={busy || !isRunning || !activeStationId || !activeGroupId}
              onClick={handleOpenPauseModal}
              className="min-h-12 px-5 py-2.5 rounded-lg bg-red-600 hover:bg-red-700 disabled:bg-slate-300 disabled:text-slate-500 text-white text-sm font-bold inline-flex items-center gap-2 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <AlertTriangle className="w-4 h-4" />
              <span>PAUSE DARURAT</span>
            </button>
          )}
        </div>
      </div>

      {/* KOC / Tim IT 6-Stage Speaker & TTS Announcement Test Panel */}
      {isTimerController && showVoiceTester && (
        <div className="mt-4 pt-4 border-t border-slate-200 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Volume2 className="w-4 h-4 text-teal-700" />
                <span>Uji Coba Pengumuman Suara Otomatis (Cek Speaker 6 Tahap · id-ID)</span>
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                Klik tombol uji pada setiap tahap untuk memastikan volume speaker dan pelafalan
                suara terdengar jelas sebelum ujian dimulai. Uji coba diputar lokal tanpa mengubah
                status timer berjalan.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleStopStageTest}
                className="min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <VolumeX className="w-3.5 h-3.5" />
                <span>Hentikan Suara</span>
              </button>
              <button
                type="button"
                onClick={() => setShowVoiceTester(false)}
                className="min-h-9 px-2.5 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-600 cursor-pointer"
              >
                Tutup
              </button>
            </div>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
            {OSCE_ANNOUNCEMENT_STAGES.map((stage) => {
              const scriptText = getAnnouncementText(stage.type, effectiveVoiceLanguage) || '';
              const isSelected = testingStageType === stage.type;
              return (
                <div
                  key={stage.type}
                  className={`rounded-xl border p-3 flex flex-col justify-between gap-2.5 transition-colors ${
                    isSelected
                      ? 'border-teal-500 bg-teal-50/70 shadow-xs'
                      : 'border-slate-200 bg-white'
                  }`}
                >
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-900">
                        {stage.order}. {stage.title}
                      </span>
                      <span className="text-[10px] font-semibold text-teal-800 bg-teal-50 border border-teal-200 px-1.5 py-0.5 rounded whitespace-nowrap">
                        {stage.momentLabel}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 leading-relaxed">
                      &ldquo;{scriptText}&rdquo;
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleTestSpecificStage(stage.type)}
                    className={`min-h-9 px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer ${
                      isSelected
                        ? 'bg-teal-700 hover:bg-teal-800 text-white'
                        : 'border border-teal-300 bg-teal-50 hover:bg-teal-100 text-teal-900'
                    }`}
                  >
                    <Volume2 className="w-3.5 h-3.5" />
                    <span>Putar Uji Suara</span>
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Admin / Tim IT Timer Config Drawer */}
      {isTimerController && showConfig && (
        <form
          onSubmit={handleSaveConfig}
          className="mt-4 pt-4 border-t border-slate-200 space-y-3"
        >
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 items-end">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Durasi Baca Soal (detik)
              </label>
              <input
                type="number"
                min={5}
                max={600}
                value={readSec}
                onChange={(e) => setReadSec(Number(e.target.value))}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Durasi Ujian Inti (detik)
              </label>
              <input
                type="number"
                min={10}
                max={3600}
                value={examSec}
                onChange={(e) => setExamSec(Number(e.target.value))}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Durasi Perpindahan Tempat (detik)
              </label>
              <input
                type="number"
                min={3}
                max={300}
                value={transitionSec}
                onChange={(e) => setTransitionSec(Number(e.target.value))}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono-tabular"
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Jumlah Rotasi
              </label>
              <input
                type="number"
                min={1}
                max={20}
                value={rotations}
                onChange={(e) => setRotations(Number(e.target.value))}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono-tabular"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-end">
            <div className="lg:col-span-5">
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Mode Suara Pengumuman Otomatis
              </label>
              <select
                value={voiceMode}
                onChange={(e) => setVoiceMode(e.target.value as VoiceAnnouncementMode)}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm text-slate-800"
              >
                <option value="central_only">
                  Layar KOC &amp; Monitor Proyektor Saja (Tablet Penguji Visual)
                </option>
                <option value="all_devices">
                  Semua Perangkat (KOC, Monitor &amp; Tablet Penguji)
                </option>
                <option value="off">Nonaktif (Hanya Bel Nada, Tanpa Suara Ucapan)</option>
              </select>
            </div>
            <div className="lg:col-span-3">
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Bahasa Suara Pengumuman
              </label>
              <select
                value={voiceLang}
                onChange={(e) => setVoiceLang(e.target.value as VoiceLanguage)}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-semibold text-slate-800"
              >
                <option value="id">Bahasa Indonesia (ID)</option>
                <option value="en">English (EN)</option>
              </select>
            </div>
            <div className="lg:col-span-2 flex items-center min-h-11">
              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={autoAdvance}
                  onChange={(e) => setAutoAdvance(e.target.checked)}
                  className="w-4 h-4 accent-teal-700 rounded"
                />
                <span>Auto lanjut rotasi</span>
              </label>
            </div>
            <div className="lg:col-span-2 flex items-center gap-2">
              <button
                type="submit"
                disabled={busy}
                className="w-full min-h-11 px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold cursor-pointer"
              >
                Simpan Pengaturan
              </button>
            </div>
          </div>
        </form>
      )}

      {/* Mandatory Examiner Pause Reason Modal */}
      {pauseModalOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="pause-modal-title"
          className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmEmergencyPause}
            className="w-full max-w-lg rounded-2xl bg-white border border-red-200 shadow-2xl overflow-hidden"
          >
            <div className="px-5 py-4 bg-red-50 border-b border-red-200 flex items-start justify-between gap-3">
              <div className="flex items-start gap-3">
                <div className="w-10 h-10 rounded-xl bg-red-100 border border-red-200 flex items-center justify-center shrink-0">
                  <AlertTriangle className="w-5 h-5 text-red-700" />
                </div>
                <div>
                  <h3 id="pause-modal-title" className="text-base font-bold text-red-950">
                    Alasan Pause Darurat Ujian
                  </h3>
                  <p className="text-xs text-red-800 mt-0.5">
                    Status pause dan alasan Anda akan langsung dikirim ke Dashboard KOC secara
                    real-time.
                  </p>
                </div>
              </div>
              <button
                type="button"
                disabled={busy}
                onClick={() => setPauseModalOpen(false)}
                className="p-1.5 rounded-lg text-red-700 hover:bg-red-100 cursor-pointer"
                aria-label="Tutup modal pause"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <div>
                <div className="text-xs font-semibold text-slate-700 mb-2">
                  Pilihan Cepat Alasan Pause:
                </div>
                <div className="flex flex-wrap gap-2">
                  {PAUSE_REASON_PRESETS.map((preset) => {
                    const active = pauseReason.trim() === preset;
                    return (
                      <button
                        key={preset}
                        type="button"
                        onClick={() => {
                          setPauseReason(preset);
                          setPauseError(null);
                        }}
                        className={`px-3 py-1.5 rounded-lg border text-xs font-semibold transition-colors cursor-pointer ${
                          active
                            ? 'bg-red-700 border-red-700 text-white'
                            : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-red-50 hover:border-red-200'
                        }`}
                      >
                        {preset}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <label
                  htmlFor="examiner-pause-reason"
                  className="block text-xs font-semibold text-slate-700 mb-1.5"
                >
                  Keterangan / Alasan Pause (Wajib Diisi) <span className="text-red-600">*</span>
                </label>
                <textarea
                  id="examiner-pause-reason"
                  rows={3}
                  value={pauseReason}
                  onChange={(e) => {
                    setPauseReason(e.target.value);
                    if (pauseError) setPauseError(null);
                  }}
                  maxLength={500}
                  placeholder="Contoh: Kendala alat pesawat sinar-X perlu kalibrasi ulang, mohon instruksi KOC..."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-300 bg-white text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-red-500"
                  autoFocus
                />
                <div className="flex items-center justify-between mt-1">
                  <span className="text-[11px] text-slate-500">
                    KOC dapat mengirim balasan/instruksi langsung ke layar tablet ini.
                  </span>
                  <span className="text-[11px] font-mono-tabular text-slate-400">
                    {pauseReason.trim().length}/500
                  </span>
                </div>
              </div>

              {pauseError && (
                <div
                  role="alert"
                  className="px-3.5 py-2.5 rounded-lg bg-red-50 border border-red-200 text-xs font-semibold text-red-800"
                >
                  {pauseError}
                </div>
              )}

              <div className="flex items-center justify-end gap-2.5 pt-1">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setPauseModalOpen(false)}
                  className="min-h-11 px-4 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 text-sm font-semibold text-slate-700 cursor-pointer"
                >
                  Batal
                </button>
                <button
                  type="submit"
                  disabled={busy || pauseReason.trim().length < 3}
                  className="min-h-11 px-5 py-2 rounded-lg bg-red-600 hover:bg-red-700 disabled:bg-slate-300 disabled:text-slate-500 text-white text-sm font-bold inline-flex items-center gap-2 cursor-pointer"
                >
                  <AlertTriangle className="w-4 h-4" />
                  <span>{busy ? 'Mengirim Pause...' : 'Kirim Pause & Hubungi KOC'}</span>
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </section>
  );
};
