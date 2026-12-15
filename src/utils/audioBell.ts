import { BellEventType } from '../types/osce';

export type AnnouncementLanguage = 'id' | 'en';

let sharedAudioCtx: AudioContext | null = null;
let pendingSpeechTimer: number | null = null;
let pendingPhraseTimer: number | null = null;
let activeSpeechRunId = 0;
let activeUtteranceRef: SpeechSynthesisUtterance | null = null;

function getAudioContext(): AudioContext | null {
  if (typeof window === 'undefined') return null;
  const Ctx =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!Ctx) return null;
  if (!sharedAudioCtx) {
    sharedAudioCtx = new Ctx();
  }
  if (sharedAudioCtx.state === 'suspended') {
    sharedAudioCtx.resume().catch(() => {});
  }
  return sharedAudioCtx;
}

export function unlockAudio() {
  getAudioContext();
}

function playTone(
  ctx: AudioContext,
  freq: number,
  startOffset: number,
  duration: number,
  gainPeak: number = 0.25,
  type: OscillatorType = 'triangle'
) {
  const now = ctx.currentTime + startOffset;
  const osc = ctx.createOscillator();
  const harmonic = ctx.createOscillator();
  const gain = ctx.createGain();

  osc.type = type;
  osc.frequency.setValueAtTime(freq, now);

  // Subtle bell overtone
  harmonic.type = 'sine';
  harmonic.frequency.setValueAtTime(freq * 2, now);

  gain.gain.setValueAtTime(0.001, now);
  gain.gain.exponentialRampToValueAtTime(gainPeak, now + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

  osc.connect(gain);
  harmonic.connect(gain);
  gain.connect(ctx.destination);

  osc.start(now);
  harmonic.start(now);
  osc.stop(now + duration + 0.05);
  harmonic.stop(now + duration + 0.05);
}

export function playOsceBell(type: BellEventType, muted: boolean = false) {
  if (muted) return;
  const ctx = getAudioContext();
  if (!ctx) return;

  switch (type) {
    case 'SESSION_PREP':
      // Nada perhatian lembut untuk persiapan awal sesi
      playTone(ctx, 523.25, 0, 0.3, 0.24);
      playTone(ctx, 659.25, 0.28, 0.45, 0.26);
      break;
    case 'START_READ':
      // Bel 1x jelas
      playTone(ctx, 784, 0, 0.7, 0.3);
      break;
    case 'START_EXAM':
      // Bel 2x tegas
      playTone(ctx, 880, 0, 0.36, 0.3);
      playTone(ctx, 1046.5, 0.34, 0.55, 0.3);
      break;
    case 'WARNING_2M':
      // Peringatan 2 menit
      playTone(ctx, 659.25, 0, 0.4, 0.28);
      playTone(ctx, 659.25, 0.45, 0.55, 0.28);
      break;
    case 'WARNING_1M':
      // Peringatan 1 menit terakhir sebelum pengumuman suara
      playTone(ctx, 783.99, 0, 0.45, 0.28);
      break;
    case 'COUNTDOWN_TICK':
      // Hitung mundur 10 detik terakhir setiap detik
      playTone(ctx, 1046.5, 0, 0.16, 0.32, 'triangle');
      break;
    case 'TIME_UP':
      // Bel 3x bergantian rotasi
      playTone(ctx, 987.77, 0, 0.32, 0.32);
      playTone(ctx, 783.99, 0.3, 0.32, 0.32);
      playTone(ctx, 587.33, 0.6, 0.55, 0.34);
      break;
    case 'ALL_DONE':
      // Bel penutup seluruh rotasi selesai
      playTone(ctx, 523.25, 0, 0.34, 0.28);
      playTone(ctx, 659.25, 0.26, 0.34, 0.28);
      playTone(ctx, 783.99, 0.52, 0.34, 0.28);
      playTone(ctx, 1046.5, 0.78, 0.75, 0.34);
      break;
    case 'EMERGENCY_PAUSE':
      // Urgent double low-high alert
      playTone(ctx, 440, 0, 0.25, 0.32, 'sawtooth');
      playTone(ctx, 440, 0.3, 0.25, 0.32, 'sawtooth');
      break;
  }
}

function readLangCookie(): string | null {
  if (typeof document === 'undefined' || !document.cookie) return null;
  for (const part of document.cookie.split('; ')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const key = decodeURIComponent(part.slice(0, eq)).trim().toLowerCase();
    if (key === 'osce_lang' || key === 'osce_locale' || key === 'lang' || key === 'locale') {
      return decodeURIComponent(part.slice(eq + 1));
    }
  }
  return null;
}

export function resolveAnnouncementLanguage(lang?: string): AnnouncementLanguage {
  const candidates = [
    lang,
    typeof document !== 'undefined' ? document.documentElement?.dataset?.lang : undefined,
    typeof document !== 'undefined' ? document.documentElement?.lang : undefined,
    readLangCookie(),
  ];

  for (const raw of candidates) {
    if (!raw) continue;
    const normalized = String(raw).trim().toLowerCase().replace(/_/g, '-');
    if (normalized === 'en' || normalized.startsWith('en-')) return 'en';
    if (normalized === 'id' || normalized.startsWith('id-')) return 'id';
  }
  return 'id';
}

export function normalizeIndonesianPronunciation(text: string): string {
  return String(text || '')
    .replace(/\bOSCE\b/gi, 'Osce')
    .replace(/\bProdi\b/gi, 'Program Studi')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

export interface OsceAnnouncementStageMeta {
  order: number;
  type: BellEventType;
  title: string;
  momentLabel: string;
}

export const OSCE_ANNOUNCEMENT_STAGES: OsceAnnouncementStageMeta[] = [
  {
    order: 1,
    type: 'SESSION_PREP',
    title: 'Persiapan / Awal Sesi',
    momentLabel: 'Sebelum sesi dimulai',
  },
  {
    order: 2,
    type: 'START_READ',
    title: 'Waktu Baca Soal',
    momentLabel: 'Awal fase baca soal',
  },
  {
    order: 3,
    type: 'START_EXAM',
    title: 'Mulai Mengerjakan (Masuk Ruang)',
    momentLabel: 'Akhir baca soal · masuk bilik',
  },
  {
    order: 4,
    type: 'WARNING_1M',
    title: 'Peringatan 1 Menit Terakhir',
    momentLabel: 'Tepat saat sisa waktu 01:00',
  },
  {
    order: 5,
    type: 'TIME_UP',
    title: 'Waktu Habis & Rotasi Antar-Stase',
    momentLabel: 'Sisa waktu 00:00 · pindah stase',
  },
  {
    order: 6,
    type: 'ALL_DONE',
    title: 'Akhir Seluruh Rotasi (Sesi Selesai)',
    momentLabel: 'Seluruh rotasi selesai',
  },
];

export function getAnnouncementText(type: BellEventType, lang?: string): string | null {
  const resolvedLang = resolveAnnouncementLanguage(lang);

  if (resolvedLang === 'en') {
    switch (type) {
      case 'SESSION_PREP':
        return 'Attention, please. The OSCE examination will begin shortly. Participants, please take your positions in front of your assigned stations.';
      case 'START_READ':
        return 'Please begin reading the instructions.';
      case 'START_EXAM':
        return 'Reading time is over. Please enter the examination room and begin.';
      case 'WARNING_1M':
        return 'Attention, please. One minute remaining.';
      case 'TIME_UP':
        return 'Time is up. Please exit the examination room and move to the next station.';
      case 'ALL_DONE':
        return 'The entire examination session is complete. Please leave the examination room and return to the holding area.';
      default:
        return null;
    }
  }

  switch (type) {
    case 'SESSION_PREP':
      return 'Perhatian, ujian OSCE akan segera dimulai. Para peserta dipersilakan menempatkan diri di depan stase masing-masing.';
    case 'START_READ':
      return 'Silakan membaca soal.';
    case 'START_EXAM':
      return 'Waktu membaca soal selesai. Peserta dipersilakan masuk ke ruang ujian dan mulai mengerjakan.';
    case 'WARNING_1M':
      return 'Perhatian, waktu ujian tersisa satu menit.';
    case 'TIME_UP':
      return 'Waktu ujian telah selesai. Peserta dipersilakan keluar dari ruang ujian dan berpindah ke stase berikutnya.';
    case 'ALL_DONE':
      return 'Seluruh rangkaian ujian telah selesai. Peserta dipersilakan meninggalkan ruang ujian dan kembali ke ruang karantina.';
    default:
      return null;
  }
}

function getAnnouncementDelayMs(type: BellEventType): number {
  switch (type) {
    case 'SESSION_PREP':
      return 780;
    case 'START_READ':
      return 780;
    case 'START_EXAM':
      return 980;
    case 'WARNING_1M':
      return 550;
    case 'TIME_UP':
      return 1180;
    case 'ALL_DONE':
      return 1350;
    default:
      return 620;
  }
}

export interface IndonesianVoiceInfo {
  supported: boolean;
  isIndonesian: boolean;
  voiceName: string;
  voiceLang: string;
  totalVoices: number;
}

const INDONESIAN_FEMALE_KEYWORDS = [
  'damayanti',
  'google bahasa indonesia',
  'gadis',
  'female',
  'wanita',
  'perempuan',
];

const INDONESIAN_NAME_KEYWORDS = [
  'damayanti',
  'google bahasa indonesia',
  'gadis',
  'indonesia',
  'bahasa indonesia',
];

const INDONESIAN_MALE_KEYWORDS = ['ardhi', 'ardi', 'andika', 'male', 'pria'];

const ENGLISH_FEMALE_KEYWORDS = [
  'samantha',
  'google us english',
  'aria',
  'jenny',
  'zira',
  'ava',
  'allison',
  'victoria',
  'karen',
  'susan',
  'female',
];

const ENGLISH_MALE_KEYWORDS = ['david', 'mark', 'alex', 'daniel', 'fred', 'guy', 'george', 'ryan', 'male'];

const normalizeVoiceLang = (lang: string) => lang.trim().toLowerCase().replace(/_/g, '-');
const normalizeVoiceName = (name: string) => name.trim().toLowerCase();

function isLikelyMale(voice: SpeechSynthesisVoice, maleKeywords: string[]): boolean {
  const name = normalizeVoiceName(voice.name);
  return maleKeywords.some((kw) => new RegExp(`\\b${kw}\\b`, 'i').test(name));
}

export function selectIndonesianVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  if (!Array.isArray(voices) || voices.length === 0) return null;

  const exactIdId = voices.filter((v) => normalizeVoiceLang(v.lang) === 'id-id');
  const prefixId = voices.filter((v) => {
    const l = normalizeVoiceLang(v.lang);
    return l === 'id' || l.startsWith('id-');
  });

  // 1. Prioritaskan profil suara perempuan id-ID (Damayanti / Google Bahasa Indonesia / Gadis)
  for (const kw of INDONESIAN_FEMALE_KEYWORDS) {
    const matched = exactIdId.find((v) => normalizeVoiceName(v.name).includes(kw));
    if (matched) return matched;
  }
  for (const kw of INDONESIAN_FEMALE_KEYWORDS) {
    const matched = prefixId.find((v) => normalizeVoiceName(v.name).includes(kw));
    if (matched) return matched;
  }

  // 2. Suara id-ID / id-* non-maskulin
  const nonMaleExact = exactIdId.find((v) => !isLikelyMale(v, INDONESIAN_MALE_KEYWORDS));
  if (nonMaleExact) return nonMaleExact;
  if (exactIdId.length > 0) return exactIdId[0];

  const nonMalePrefix = prefixId.find((v) => !isLikelyMale(v, INDONESIAN_MALE_KEYWORDS));
  if (nonMalePrefix) return nonMalePrefix;
  if (prefixId.length > 0) return prefixId[0];

  // 3. Name-based fallback (Damayanti / Google Bahasa Indonesia / Gadis / Indonesia)
  for (const kw of INDONESIAN_NAME_KEYWORDS) {
    const matched = voices.find(
      (v) =>
        normalizeVoiceName(v.name).includes(kw) && !isLikelyMale(v, INDONESIAN_MALE_KEYWORDS)
    );
    if (matched) return matched;
  }
  for (const kw of INDONESIAN_NAME_KEYWORDS) {
    const matched = voices.find((v) => normalizeVoiceName(v.name).includes(kw));
    if (matched) return matched;
  }

  return null;
}

export function selectEnglishVoice(voices: SpeechSynthesisVoice[]): SpeechSynthesisVoice | null {
  if (!Array.isArray(voices) || voices.length === 0) return null;

  const exactEnUs = voices.filter((v) => normalizeVoiceLang(v.lang) === 'en-us');
  const anyEn = voices.filter((v) => {
    const l = normalizeVoiceLang(v.lang);
    return l === 'en' || l.startsWith('en-');
  });

  // 1. Prioritaskan profil suara perempuan en-US (Samantha / Google US English / Aria)
  for (const kw of ENGLISH_FEMALE_KEYWORDS) {
    const matched = exactEnUs.find((v) => normalizeVoiceName(v.name).includes(kw));
    if (matched) return matched;
  }
  for (const kw of ENGLISH_FEMALE_KEYWORDS) {
    const matched = anyEn.find((v) => normalizeVoiceName(v.name).includes(kw));
    if (matched) return matched;
  }

  // 2. Suara en-US / en-* non-maskulin
  const nonMaleUs = exactEnUs.find((v) => !isLikelyMale(v, ENGLISH_MALE_KEYWORDS));
  if (nonMaleUs) return nonMaleUs;
  if (exactEnUs.length > 0) return exactEnUs[0];

  const nonMaleEn = anyEn.find((v) => !isLikelyMale(v, ENGLISH_MALE_KEYWORDS));
  if (nonMaleEn) return nonMaleEn;
  if (anyEn.length > 0) return anyEn[0];

  return null;
}

export function selectVoiceForLanguage(
  voices: SpeechSynthesisVoice[],
  lang?: string
): SpeechSynthesisVoice | null {
  const resolvedLang = resolveAnnouncementLanguage(lang);
  return resolvedLang === 'en' ? selectEnglishVoice(voices) : selectIndonesianVoice(voices);
}

export function getIndonesianVoiceInfo(lang?: string): IndonesianVoiceInfo {
  const resolvedLang = resolveAnnouncementLanguage(lang);
  const targetBcp47 = resolvedLang === 'en' ? 'en-US' : 'id-ID';

  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return {
      supported: false,
      isIndonesian: false,
      voiceName: 'SpeechSynthesis tidak didukung',
      voiceLang: '-',
      totalVoices: 0,
    };
  }
  try {
    const voices = window.speechSynthesis.getVoices();
    const matchedVoice = selectVoiceForLanguage(voices, resolvedLang);
    if (matchedVoice) {
      return {
        supported: true,
        isIndonesian: true,
        voiceName: matchedVoice.name,
        voiceLang: matchedVoice.lang || targetBcp47,
        totalVoices: voices.length,
      };
    }
    if (voices.length > 0) {
      return {
        supported: true,
        isIndonesian: false,
        voiceName: `Default Sistem (${targetBcp47})`,
        voiceLang: targetBcp47,
        totalVoices: voices.length,
      };
    }
    return {
      supported: true,
      isIndonesian: false,
      voiceName: 'Memuat daftar suara browser...',
      voiceLang: targetBcp47,
      totalVoices: 0,
    };
  } catch {
    return {
      supported: false,
      isIndonesian: false,
      voiceName: 'Tidak tersedia',
      voiceLang: '-',
      totalVoices: 0,
    };
  }
}

export function subscribeVoiceChanges(
  onUpdate: (info: IndonesianVoiceInfo) => void,
  lang?: string
): () => void {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return () => {};
  }
  const synth = window.speechSynthesis;
  const emit = () => onUpdate(getIndonesianVoiceInfo(lang));
  emit();

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver !== 'undefined' && document.documentElement) {
    observer = new MutationObserver(() => emit());
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['lang', 'data-lang'],
    });
  }

  if (typeof synth.addEventListener === 'function') {
    synth.addEventListener('voiceschanged', emit);
    return () => {
      synth.removeEventListener('voiceschanged', emit);
      observer?.disconnect();
    };
  }
  const prevHandler = synth.onvoiceschanged;
  synth.onvoiceschanged = (ev: Event) => {
    if (typeof prevHandler === 'function') {
      prevHandler.call(synth, ev);
    }
    emit();
  };
  return () => {
    if (synth.onvoiceschanged) {
      synth.onvoiceschanged = prevHandler || null;
    }
    observer?.disconnect();
  };
}

export function cancelPendingAnnouncement() {
  activeSpeechRunId += 1;
  activeUtteranceRef = null;
  if (pendingSpeechTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(pendingSpeechTimer);
    pendingSpeechTimer = null;
  }
  if (pendingPhraseTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(pendingPhraseTimer);
    pendingPhraseTimer = null;
  }
  if (typeof window !== 'undefined' && 'speechSynthesis' in window) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      // ignore
    }
  }
}

function splitAnnouncementPhrases(text: string): string[] {
  const cleaned = String(text || '').trim();
  if (!cleaned) return [];
  const parts = cleaned
    .split(/(?<=[.!?])\s+/)
    .map((p) => p.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts : [cleaned];
}

export function speakOsceAnnouncement(text: string, lang?: string): boolean {
  if (typeof window === 'undefined' || !('speechSynthesis' in window)) {
    return false;
  }
  try {
    const synth = window.speechSynthesis;
    activeSpeechRunId += 1;
    const runId = activeSpeechRunId;

    if (pendingPhraseTimer !== null) {
      window.clearTimeout(pendingPhraseTimer);
      pendingPhraseTimer = null;
    }
    synth.cancel();
    if (synth.paused) {
      synth.resume();
    }

    const resolvedLang = resolveAnnouncementLanguage(lang);
    const targetBcp47 = resolvedLang === 'en' ? 'en-US' : 'id-ID';
    const preparedText =
      resolvedLang === 'id' ? normalizeIndonesianPronunciation(text) : String(text || '').trim();
    const phrases = splitAnnouncementPhrases(preparedText);
    if (phrases.length === 0) return false;

    const voices = synth.getVoices();
    const selectedVoice = selectVoiceForLanguage(voices, resolvedLang);

    const speakPhraseAt = (index: number) => {
      if (runId !== activeSpeechRunId || index >= phrases.length) {
        activeUtteranceRef = null;
        return;
      }

      const utterance = new SpeechSynthesisUtterance(phrases[index]);
      activeUtteranceRef = utterance;
      utterance.lang = targetBcp47;
      // Intonasi tegas, jelas, dan tempo tenang tidak terburu-buru
      utterance.pitch = 0.98;
      utterance.rate = 0.88;
      utterance.volume = 1.0;

      if (selectedVoice) {
        utterance.voice = selectedVoice;
      }

      let settled = false;
      const handleDone = () => {
        if (settled || runId !== activeSpeechRunId) return;
        settled = true;
        if (index + 1 < phrases.length) {
          pendingPhraseTimer = window.setTimeout(() => {
            pendingPhraseTimer = null;
            speakPhraseAt(index + 1);
          }, 240);
        } else {
          activeUtteranceRef = null;
        }
      };

      utterance.onend = handleDone;
      utterance.onerror = handleDone;

      synth.speak(utterance);
    };

    speakPhraseAt(0);
    return true;
  } catch {
    return false;
  }
}

const playedCueKeys = new Set<string>();

export function playOsceCue(
  type: BellEventType,
  options: { playBell: boolean; playVoice: boolean; lang?: string; dedupKey?: string }
): string | null {
  const announcement = getAnnouncementText(type, options.lang);

  if (options.dedupKey) {
    if (playedCueKeys.has(options.dedupKey)) {
      return null;
    }
    playedCueKeys.add(options.dedupKey);
    if (playedCueKeys.size > 200) {
      const firstKey = playedCueKeys.values().next().value;
      if (firstKey) playedCueKeys.delete(firstKey);
    }
  }

  if (type === 'EMERGENCY_PAUSE') {
    cancelPendingAnnouncement();
  }

  if (options.playBell) {
    playOsceBell(type, false);
  }

  if (!announcement || !options.playVoice) {
    return announcement;
  }

  if (pendingSpeechTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(pendingSpeechTimer);
    pendingSpeechTimer = null;
  }

  const delay = options.playBell ? getAnnouncementDelayMs(type) : 0;
  if (typeof window !== 'undefined') {
    pendingSpeechTimer = window.setTimeout(() => {
      pendingSpeechTimer = null;
      speakOsceAnnouncement(announcement, options.lang);
    }, delay);
  }

  return announcement;
}

export interface AudioTestResult {
  text: string;
  voiceInfo: IndonesianVoiceInfo;
}

export function playOsceStageTest(type: BellEventType, lang?: string): AudioTestResult {
  unlockAudio();
  cancelPendingAnnouncement();
  const resolvedLang = resolveAnnouncementLanguage(lang);
  const voiceInfo = getIndonesianVoiceInfo(resolvedLang);
  const text = getAnnouncementText(type, resolvedLang) || getAudioTestText(resolvedLang);
  playOsceCue(type, {
    playBell: true,
    playVoice: true,
    lang: resolvedLang,
  });
  return { text, voiceInfo };
}

export function getAudioTestText(lang?: string): string {
  const resolvedLang = resolveAnnouncementLanguage(lang);
  if (resolvedLang === 'en') {
    return 'OSCE system audio test. English voice announcement is active, and ready!';
  }
  return 'Tes audio sistem Osce, Program Studi siap memandu. Suara Bahasa Indonesia aktif!';
}

export function unlockAndTestAudio(lang?: string): AudioTestResult {
  unlockAudio();
  const resolvedLang = resolveAnnouncementLanguage(lang);
  const testText = getAudioTestText(resolvedLang);
  const voiceInfo = getIndonesianVoiceInfo(resolvedLang);
  playOsceBell('START_READ', false);
  if (pendingSpeechTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(pendingSpeechTimer);
    pendingSpeechTimer = null;
  }
  if (typeof window !== 'undefined') {
    pendingSpeechTimer = window.setTimeout(() => {
      pendingSpeechTimer = null;
      speakOsceAnnouncement(testText, resolvedLang);
    }, 620);
  }
  return { text: testText, voiceInfo };
}

export function playNotificationChime(muted: boolean = false) {
  if (muted) return;
  const ctx = getAudioContext();
  if (!ctx) return;
  playTone(ctx, 880, 0, 0.25, 0.16, 'sine');
  playTone(ctx, 1174.66, 0.18, 0.45, 0.18, 'sine');
}
