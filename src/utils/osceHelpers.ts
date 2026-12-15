import type {
  AuthUser,
  ExaminerPlottingSchedule,
  ExaminerPublic,
  Group,
  NblMethod,
  PlottingAssignment,
  ProdiConfig,
  ProdiId,
  QuestionItem,
  QuestionPackageMode,
  ScoreRecord,
  StationConfig,
  StationNblInfo,
  Student,
  StudentRecapSummary,
  TimerPhase,
  TimerRunStatus,
  TimerState,
} from '../types/osce.ts';

export interface RotationSlot {
  rotationNumber: number;
  type: 'ACTIVE' | 'REST';
  station?: StationConfig;
}

export function buildRotationSequence(config: ProdiConfig): RotationSlot[] {
  const total = Math.max(config.stations.length + 1, config.totalRotations);
  const restPos = Math.min(Math.max(1, config.restStationPosition), total);
  const slots: RotationSlot[] = [];
  let stationIdx = 0;

  for (let pos = 1; pos <= total; pos++) {
    if (pos === restPos) {
      slots.push({ rotationNumber: pos, type: 'REST' });
    } else if (stationIdx < config.stations.length) {
      slots.push({
        rotationNumber: pos,
        type: 'ACTIVE',
        station: config.stations[stationIdx],
      });
      stationIdx++;
    }
  }

  while (stationIdx < config.stations.length) {
    slots.push({
      rotationNumber: slots.length + 1,
      type: 'ACTIVE',
      station: config.stations[stationIdx],
    });
    stationIdx++;
  }

  return slots;
}

export function normalizeActiveAspects(aspects?: number[] | null): number[] {
  const valid = Array.isArray(aspects)
    ? aspects.map(Number).filter((a) => Number.isInteger(a) && a >= 1 && a <= 6)
    : [];
  const set = new Set<number>(valid);
  set.add(6); // Aspek 6 (Sikap Profesional) selalu aktif permanen (Wajib)
  return Array.from(set).sort((a, b) => a - b);
}

export function getEffectiveStationDivisor(
  activeAspects: number[],
  prodiDivisor: 12 | 14 = 12
): number {
  const normalized = normalizeActiveAspects(activeAspects);
  if (normalized.length === 4 && prodiDivisor === 14) {
    return 14;
  }
  return Math.max(3, normalized.length * 3);
}

export function calculateStationScore(
  aspectScores: Record<number, number>,
  activeAspects: number[],
  divisor: number,
  passingGrade: number = 75
): { totalPoints: number; finalScore: number; passedStation: boolean } {
  const totalPoints = activeAspects.reduce((sum, aspectId) => {
    const val = Number(aspectScores[aspectId] ?? 0);
    const clamped = Math.min(3, Math.max(0, Math.round(val)));
    return sum + clamped;
  }, 0);

  const safeDivisor = Math.max(1, Number(divisor) || 12);
  const finalScore = Math.round(((totalPoints * 100) / safeDivisor) * 100) / 100;
  return {
    totalPoints,
    finalScore,
    passedStation: finalScore >= passingGrade,
  };
}

export function isStudentAbsent(
  student?: Pick<Student, 'attendanceStatus'> | null
): boolean {
  const st = String(student?.attendanceStatus || '').trim();
  return Boolean(st && st !== 'Hadir');
}

export function getAttendanceShortLabel(
  status?: Student['attendanceStatus'] | string | null
): string {
  const raw = String(status || '').trim();
  if (!raw || raw === 'Hadir') return 'Hadir';
  if (raw === 'Tidak Hadir - Sakit') return 'Sakit';
  if (raw === 'Tidak Hadir - Izin') return 'Izin';
  if (raw === 'Tidak Hadir - Tanpa Keterangan') return 'Tanpa Keterangan';
  return raw.replace(/^Tidak Hadir\s*-\s*/i, '') || 'Tidak Hadir';
}

export function normalizeNblMethod(raw?: unknown): NblMethod {
  return raw === 'borderline_group' ? 'borderline_group' : 'borderline_regression';
}

export function getNblMethodLabel(method: NblMethod): string {
  return method === 'borderline_group'
    ? 'Borderline Group Method (Rata-Rata Kelompok Borderline)'
    : 'Borderline Regression Method (Regresi Statistik — Standar Nasional OSCE)';
}

export function getNblMethodShortLabel(method: NblMethod): string {
  return method === 'borderline_group' ? 'Borderline Group' : 'Borderline Regression';
}

export function formatNblSourceNote(info?: StationNblInfo | null): string {
  if (!info) return 'Default NBL';
  switch (info.effectiveSource) {
    case 'borderline_regression':
      return `Regresi Y = ${info.intercept?.toFixed(2) ?? '-'} + ${info.slope?.toFixed(2) ?? '-'}X (X=2, n=${info.sampleCount})`;
    case 'borderline_group':
      return `Rata-rata kelompok Borderline (X=2, n=${info.borderlineCount})`;
    case 'fallback_regression':
      return `Fallback Regresi (belum ada peserta Borderline, n=${info.sampleCount})`;
    case 'fallback_group':
      return `Fallback Rata-rata Borderline (variasi global rating=0, n=${info.borderlineCount})`;
    default:
      return `Standar Default (data statistik belum mencukupi, n=${info.sampleCount})`;
  }
}

export function resolveGlobalNumericScore(
  sc: Pick<ScoreRecord, 'globalScore' | 'globalRating'>
): number | null {
  if (
    typeof sc.globalScore === 'number' &&
    Number.isFinite(sc.globalScore) &&
    sc.globalScore >= 1 &&
    sc.globalScore <= 4
  ) {
    return sc.globalScore;
  }
  switch (sc.globalRating) {
    case 'TL':
      return 1;
    case 'B':
      return 2;
    case 'L':
      return 3;
    case 'S':
      return 4;
    default:
      return null;
  }
}

/**
 * Standard OSCE checklist conversion:
 * Y = (Jumlah Skor Aspek / Skor Maksimal Aspek) * 100
 * Normalizes legacy /14 scores back to standard (activeAspects.length * 3) while keeping standard scores exact.
 */
export function getStandardChecklistScore(
  sc: Pick<ScoreRecord, 'aspectScores' | 'totalPoints' | 'divisor' | 'finalScore'>,
  station?: Pick<StationConfig, 'activeAspects'> | null
): number {
  const aspectEntries = sc.aspectScores ? Object.entries(sc.aspectScores) : [];
  if (sc.divisor === 14 && aspectEntries.length > 0) {
    const activeCount = station
      ? normalizeActiveAspects(station.activeAspects).length
      : Math.max(1, aspectEntries.length);
    const maxPoints = Math.max(3, activeCount * 3);
    const totalPts = Number.isFinite(Number(sc.totalPoints))
      ? Number(sc.totalPoints)
      : aspectEntries.reduce((sum, [, v]) => sum + Math.min(3, Math.max(0, Math.round(Number(v) || 0))), 0);
    return Math.round(((totalPts * 100) / maxPoints) * 100) / 100;
  }
  const score = Number(sc.finalScore);
  return Number.isFinite(score) ? Math.round(score * 100) / 100 : 0;
}

function clampNblScore(value: number): number {
  return Math.round(Math.min(100, Math.max(0, value)) * 100) / 100;
}

function computeBorderlineRegressionResult(
  pairs: Array<{ x: number; y: number }>
): { cutoffScore: number; intercept: number; slope: number } | null {
  const n = pairs.length;
  if (n < 2) return null;
  const meanX = pairs.reduce((s, p) => s + p.x, 0) / n;
  const meanY = pairs.reduce((s, p) => s + p.y, 0) / n;
  let sxx = 0;
  let sxy = 0;
  for (const p of pairs) {
    const dx = p.x - meanX;
    sxx += dx * dx;
    sxy += dx * (p.y - meanY);
  }
  if (sxx <= 1e-9) return null;
  const slope = sxy / sxx;
  const intercept = meanY - slope * meanX;
  const rawCutoff = intercept + 2 * slope;
  return {
    cutoffScore: clampNblScore(rawCutoff),
    intercept: Math.round(intercept * 100) / 100,
    slope: Math.round(slope * 100) / 100,
  };
}

function computeBorderlineGroupResult(
  pairs: Array<{ x: number; y: number }>
): { cutoffScore: number; borderlineCount: number } | null {
  const borderline = pairs.filter((p) => p.x === 2);
  if (borderline.length === 0) return null;
  const avg = borderline.reduce((s, p) => s + p.y, 0) / borderline.length;
  return {
    cutoffScore: clampNblScore(avg),
    borderlineCount: borderline.length,
  };
}

export function computeStationNbl(
  station: Pick<StationConfig, 'id' | 'activeAspects'>,
  stationScores: ScoreRecord[],
  method: NblMethod = 'borderline_regression',
  defaultPassingGrade: number = 75
): StationNblInfo {
  const safeDefault =
    Number.isFinite(Number(defaultPassingGrade)) && Number(defaultPassingGrade) > 0
      ? clampNblScore(Number(defaultPassingGrade))
      : 75;

  const pairs: Array<{ x: number; y: number }> = [];
  for (const sc of stationScores) {
    if (!sc.validated) continue;
    const x = resolveGlobalNumericScore(sc);
    if (x === null) continue;
    const y = getStandardChecklistScore(sc, station);
    if (!Number.isFinite(y)) continue;
    pairs.push({ x, y });
  }

  const groupRes = computeBorderlineGroupResult(pairs);
  const regRes = computeBorderlineRegressionResult(pairs);
  const borderlineCount = groupRes?.borderlineCount ?? 0;

  if (method === 'borderline_group') {
    if (groupRes) {
      return {
        stationId: station.id,
        method,
        effectiveSource: 'borderline_group',
        cutoffScore: groupRes.cutoffScore,
        sampleCount: pairs.length,
        borderlineCount,
        intercept: regRes?.intercept ?? null,
        slope: regRes?.slope ?? null,
      };
    }
    if (regRes) {
      return {
        stationId: station.id,
        method,
        effectiveSource: 'fallback_regression',
        cutoffScore: regRes.cutoffScore,
        sampleCount: pairs.length,
        borderlineCount: 0,
        intercept: regRes.intercept,
        slope: regRes.slope,
      };
    }
    return {
      stationId: station.id,
      method,
      effectiveSource: 'default',
      cutoffScore: safeDefault,
      sampleCount: pairs.length,
      borderlineCount: 0,
      intercept: null,
      slope: null,
    };
  }

  // Default: Borderline Regression Method (Y = a + bX, NBL = a + 2b)
  if (regRes) {
    return {
      stationId: station.id,
      method,
      effectiveSource: 'borderline_regression',
      cutoffScore: regRes.cutoffScore,
      sampleCount: pairs.length,
      borderlineCount,
      intercept: regRes.intercept,
      slope: regRes.slope,
    };
  }
  if (groupRes) {
    return {
      stationId: station.id,
      method,
      effectiveSource: 'fallback_group',
      cutoffScore: groupRes.cutoffScore,
      sampleCount: pairs.length,
      borderlineCount,
      intercept: null,
      slope: null,
    };
  }
  return {
    stationId: station.id,
    method,
    effectiveSource: 'default',
    cutoffScore: safeDefault,
    sampleCount: pairs.length,
    borderlineCount,
    intercept: null,
    slope: null,
  };
}

export function computeAllStationsNbl(
  config: ProdiConfig,
  scores: ScoreRecord[],
  methodOverride?: NblMethod
): Record<string, StationNblInfo> {
  const method = normalizeNblMethod(methodOverride ?? config.nblMethod);
  const result: Record<string, StationNblInfo> = {};
  for (const st of config.stations) {
    const stScores = scores.filter(
      (s) => s.prodiId === config.prodiId && s.stationId === st.id && s.validated
    );
    result[st.id] = computeStationNbl(st, stScores, method, config.passingGrade || 75);
  }
  return result;
}

export function computeTotalNbl(
  config: ProdiConfig,
  stationNblMap: Record<string, StationNblInfo>
): number {
  const rawSum = config.stations.reduce(
    (acc, st) => acc + (stationNblMap[st.id]?.cutoffScore ?? config.passingGrade ?? 75),
    0
  );
  return Math.round(rawSum * 100) / 100;
}

export function evaluateStudentGraduation(
  student: Student,
  groupName: string,
  config: ProdiConfig,
  allScores: ScoreRecord[],
  stationNblMap?: Record<string, StationNblInfo>
): StudentRecapSummary {
  const effectiveNblMap = stationNblMap ?? computeAllStationsNbl(config, allScores);
  const totalNbl = computeTotalNbl(config, effectiveNblMap);
  const stationScores: Record<string, ScoreRecord | undefined> = {};
  const stationPassedMap: Record<string, boolean> = {};
  const stationScoreValues: Record<string, number> = {};
  const activeStations = config.stations;
  let validatedCount = 0;
  let passedStationsCount = 0;
  let scoreSum = 0;
  let globalSum = 0;
  let globalCount = 0;

  for (const st of activeStations) {
    const rec = allScores.find(
      (s) =>
        s.prodiId === config.prodiId &&
        s.studentId === student.id &&
        s.stationId === st.id &&
        s.validated
    );
    stationScores[st.id] = rec;
    if (rec) {
      validatedCount++;
      const standardScore = getStandardChecklistScore(rec, st);
      const cutoff = effectiveNblMap[st.id]?.cutoffScore ?? config.passingGrade ?? 75;
      const passedByNbl = standardScore >= cutoff;
      stationScoreValues[st.id] = standardScore;
      stationPassedMap[st.id] = passedByNbl;
      scoreSum += standardScore;
      if (passedByNbl) {
        passedStationsCount++;
      }
      const gNumeric = resolveGlobalNumericScore(rec);
      if (gNumeric !== null) {
        globalSum += gNumeric;
        globalCount++;
      }
    }
  }

  const totalActiveStations = activeStations.length;
  const totalActualMark = Math.round(scoreSum * 100) / 100;
  const averageScore =
    validatedCount > 0 ? Math.round((scoreSum / validatedCount) * 100) / 100 : 0;

  const fullAverage =
    totalActiveStations > 0
      ? Math.round((scoreSum / totalActiveStations) * 100) / 100
      : 0;

  const averageGlobalScore =
    globalCount > 0 ? Math.round((globalSum / globalCount) * 100) / 100 : null;

  const absent = isStudentAbsent(student);
  let status: StudentRecapSummary['status'] =
    absent && validatedCount === 0 ? 'TIDAK HADIR' : 'PROSES';
  if (totalActiveStations > 0 && validatedCount === totalActiveStations) {
    status = totalActualMark >= totalNbl ? 'LULUS' : 'TIDAK LULUS';
  }

  return {
    student,
    groupName,
    stationScores,
    stationPassedMap,
    stationScoreValues,
    validatedCount,
    passedStationsCount,
    totalActiveStations,
    totalActualMark,
    totalNbl,
    averageScore: validatedCount === totalActiveStations ? fullAverage : averageScore,
    averageGlobalScore,
    status,
    isAbsent: absent,
  };
}

export function formatDurationMMSS(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

const INDONESIAN_MONTH_MAP: Record<string, number> = {
  jan: 1,
  januari: 1,
  january: 1,
  feb: 2,
  februari: 2,
  february: 2,
  mar: 3,
  maret: 3,
  march: 3,
  apr: 4,
  april: 4,
  mei: 5,
  may: 5,
  jun: 6,
  juni: 6,
  june: 6,
  jul: 7,
  juli: 7,
  july: 7,
  agu: 8,
  ags: 8,
  agustus: 8,
  aug: 8,
  august: 8,
  sep: 9,
  sept: 9,
  september: 9,
  okt: 10,
  oktober: 10,
  oct: 10,
  october: 10,
  nov: 11,
  november: 11,
  des: 12,
  desember: 12,
  dec: 12,
  december: 12,
};

function formatYmd(year: number, month: number, day: number): string {
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return '';
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (
    dt.getUTCFullYear() !== year ||
    dt.getUTCMonth() !== month - 1 ||
    dt.getUTCDate() !== day
  ) {
    return '';
  }
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function parseFlexibleExamDate(raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (raw instanceof Date && !Number.isNaN(raw.getTime())) {
    return formatYmd(raw.getFullYear(), raw.getMonth() + 1, raw.getDate());
  }
  const str = String(raw).trim();
  if (!str) return '';

  // 1. ISO YYYY-MM-DD or YYYY/MM/DD (also matches embedded inside longer label)
  const isoMatch = str.match(/(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
  if (isoMatch) {
    const formatted = formatYmd(
      Number.parseInt(isoMatch[1], 10),
      Number.parseInt(isoMatch[2], 10),
      Number.parseInt(isoMatch[3], 10)
    );
    if (formatted) return formatted;
  }

  // 2. DD/MM/YYYY or DD-MM-YYYY (Indonesian default order, standalone or embedded)
  const dmyMatch = str.match(/\b(\d{1,2})[-/.](\d{1,2})[-/.](\d{2,4})\b/);
  if (dmyMatch) {
    const a = Number.parseInt(dmyMatch[1], 10);
    const b = Number.parseInt(dmyMatch[2], 10);
    let y = Number.parseInt(dmyMatch[3], 10);
    if (y < 100) y += 2000;
    // If second part > 12, Excel formatted as M/D/YYYY
    if (b > 12 && a >= 1 && a <= 12) {
      const formatted = formatYmd(y, a, b);
      if (formatted) return formatted;
    }
    const formatted = formatYmd(y, b, a);
    if (formatted) return formatted;
  }

  // 3. Indonesian / English month name: e.g., "03 Des 2026", "3 Desember 2026", "Senin, 3 Des 2026"
  const textMatch = str.match(/(\d{1,2})\s+([A-Za-z]{3,12})[.,]?\s+(\d{4})/);
  if (textMatch) {
    const day = Number.parseInt(textMatch[1], 10);
    const monthKey = textMatch[2].toLowerCase();
    const year = Number.parseInt(textMatch[3], 10);
    const month = INDONESIAN_MONTH_MAP[monthKey];
    if (month) {
      const formatted = formatYmd(year, month, day);
      if (formatted) return formatted;
    }
  }

  // 4. Excel serial date number (e.g. 46359 -> 2026-12-03)
  if (/^\d{5}(?:\.\d+)?$/.test(str)) {
    const serial = Math.floor(Number(str));
    if (serial >= 36526 && serial <= 73050) {
      const utcMs = Date.UTC(1899, 11, 30) + serial * 86400 * 1000;
      const dt = new Date(utcMs);
      return formatYmd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
    }
  }

  return '';
}

export function parseFlexibleSessionNumber(raw: unknown): number | undefined {
  if (raw === null || raw === undefined) return undefined;
  const str = String(raw).trim();
  if (!str) return undefined;

  const directNum = str.match(/^(10|[1-9])$/);
  if (directNum) return Number.parseInt(directNum[1], 10);

  const labeled = str.match(/(?:sesi|session|gelombang|gel\.?|shift|s)\s*[-:#.]?\s*(10|[1-9])\b/i);
  if (labeled) return Number.parseInt(labeled[1], 10);

  return undefined;
}

export interface ParsedStudentEntry {
  nim: string;
  name: string;
  kelas: string;
  examDate?: string;
  sessionNumber?: number;
  groupName?: string;
}

export function sortStudentEntries<
  T extends { nim: string; name: string; kelas?: string }
>(entries: T[]): T[] {
  return [...entries].sort((a, b) => {
    const kelasA = (a.kelas || '').trim();
    const kelasB = (b.kelas || '').trim();
    if (kelasA && !kelasB) return -1;
    if (!kelasA && kelasB) return 1;
    if (kelasA !== kelasB) {
      const cmpKelas = kelasA.localeCompare(kelasB, 'id', {
        numeric: true,
        sensitivity: 'base',
      });
      if (cmpKelas !== 0) return cmpKelas;
    }
    return a.nim.trim().localeCompare(b.nim.trim(), 'id', {
      numeric: true,
      sensitivity: 'base',
    });
  });
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === delimiter && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result.map((v) => v.replace(/^["']|["']$/g, '').trim());
}

export interface ParsedGroupedMember {
  orderInGroup: number;
  nim: string;
  name: string;
  kelas: string;
  examDate?: string;
  sessionNumber?: number;
}

export interface ParsedGroupedBlock {
  groupName: string;
  examDate?: string;
  sessionNumber?: number;
  members: ParsedGroupedMember[];
}

function detectStudentColumns(cells: string[]) {
  const lower = cells.map((c) => c.toLowerCase().replace(/\./g, '').trim());
  let dateIdx = -1;
  let sessionIdx = -1;
  let groupIdx = -1;
  let noIdx = -1;
  let nimIdx = -1;
  let nameIdx = -1;
  let kelasIdx = -1;

  lower.forEach((cell, idx) => {
    if (dateIdx < 0 && /^(tanggal|tgl|tanggal\s*ujian|tgl\s*ujian|date|exam\s*date|hari\s*\/?\s*tanggal)$/.test(cell)) {
      dateIdx = idx;
    } else if (sessionIdx < 0 && /^(sesi|session|sesi\s*ujian|sesi\s*jaga|gelombang|shift)$/.test(cell)) {
      sessionIdx = idx;
    } else if (groupIdx < 0 && /^(kelompok|group|grup|klp|nama\s*kelompok)$/.test(cell)) {
      groupIdx = idx;
    } else if (noIdx < 0 && /^(no|no\s*urut|nomor|urut)$/.test(cell)) {
      noIdx = idx;
    } else if (nimIdx < 0 && /^(nim|npm|no\s*induk|id)$/.test(cell)) {
      nimIdx = idx;
    } else if (nameIdx < 0 && /^(nama|name|nama\s*mahasiswa|mahasiswa|peserta)$/.test(cell)) {
      nameIdx = idx;
    } else if (kelasIdx < 0 && /^(kelas|class|kls|gol|rombongan)$/.test(cell)) {
      kelasIdx = idx;
    }
  });

  return { dateIdx, sessionIdx, groupIdx, noIdx, nimIdx, nameIdx, kelasIdx };
}

export function parseRawStudentRows(rows: string[][]): ParsedStudentEntry[] {
  if (rows.length === 0) return [];

  const detected = detectStudentColumns(rows[0]);
  const hasHeader = detected.nimIdx >= 0 && detected.nameIdx >= 0;
  const startIndex = hasHeader ? 1 : 0;

  const results: ParsedStudentEntry[] = [];

  for (let i = startIndex; i < rows.length; i++) {
    const parts = rows[i];
    let nim = '';
    let name = '';
    let kelas = '';
    let examDate = '';
    let sessionNumber: number | undefined;
    let groupName = '';

    if (hasHeader) {
      nim = (parts[detected.nimIdx] || '').trim();
      name = (parts[detected.nameIdx] || '').trim();
      kelas = detected.kelasIdx >= 0 ? (parts[detected.kelasIdx] || '').trim() : '';
      examDate = detected.dateIdx >= 0 ? parseFlexibleExamDate(parts[detected.dateIdx]) : '';
      sessionNumber =
        detected.sessionIdx >= 0
          ? parseFlexibleSessionNumber(parts[detected.sessionIdx])
          : undefined;
      groupName = detected.groupIdx >= 0 ? (parts[detected.groupIdx] || '').trim() : '';
      if (detected.noIdx === 0 && !nim) continue;
    } else if (parts.length >= 6 && parseFlexibleExamDate(parts[0])) {
      // Unheaded full format: Tanggal | Sesi | [Kelompok] | No | NIM | Nama | Kelas
      examDate = parseFlexibleExamDate(parts[0]);
      sessionNumber = parseFlexibleSessionNumber(parts[1]);
      if (parts.length >= 7) {
        groupName = (parts[2] || '').trim();
        nim = (parts[4] || '').trim();
        name = (parts[5] || '').trim();
        kelas = (parts[6] || '').trim();
      } else {
        nim = (parts[3] || '').trim();
        name = (parts[4] || '').trim();
        kelas = (parts[5] || '').trim();
      }
    } else if (parts.length >= 4) {
      // Standard template without header row: NO | NIM | NAMA | KELAS
      nim = (parts[1] || '').trim();
      name = (parts[2] || '').trim();
      kelas = (parts[3] || '').trim();
    } else if (parts.length === 3) {
      const col0IsOrder =
        /^\d{1,3}$/.test(parts[0]) && parts[1].length >= 4 && /\d/.test(parts[1]);
      if (col0IsOrder) {
        // NO | NIM | NAMA
        nim = (parts[1] || '').trim();
        name = (parts[2] || '').trim();
        kelas = '';
      } else {
        // NIM | NAMA | KELAS
        nim = (parts[0] || '').trim();
        name = (parts[1] || '').trim();
        kelas = (parts[2] || '').trim();
      }
    } else if (parts.length === 2) {
      nim = (parts[0] || '').trim();
      name = (parts[1] || '').trim();
      kelas = '';
    }

    if (!nim || !name) continue;
    if (/^(nim|npm)$/i.test(nim) && /^(nama|name)/i.test(name)) continue;

    const entry: ParsedStudentEntry = { nim, name, kelas };
    if (examDate) entry.examDate = examDate;
    if (sessionNumber) entry.sessionNumber = sessionNumber;
    if (groupName) entry.groupName = groupName;
    results.push(entry);
  }

  return results;
}

export function parseDelimitedStudents(rawText: string): ParsedStudentEntry[] {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  const splitRow = (line: string): string[] => {
    if (line.includes('\t')) return splitDelimitedLine(line, '\t');
    if (line.includes(';')) return splitDelimitedLine(line, ';');
    if (line.includes('|')) return splitDelimitedLine(line, '|');
    if (line.includes(',')) return splitDelimitedLine(line, ',');
    const match = line.match(/^(\S+)\s+(.+)$/);
    if (match) return [match[1].trim(), match[2].trim()];
    return [line];
  };

  return parseRawStudentRows(lines.map(splitRow));
}

export function parseGroupedStudentRows(rows: string[][]): ParsedGroupedBlock[] {
  const cleanRows = rows
    .map((r) => r.map((c) => String(c ?? '').trim()))
    .filter((cols) => cols.some((c) => c.length > 0));

  if (cleanRows.length === 0) return [];

  // FORMAT A: Tabular Multi-Date / Multi-Session format with explicit "Kelompok" column
  // e.g. Tanggal | Sesi | Kelompok | No | NIM | Nama Mahasiswa | Kelas
  const firstHeaderIdx = cleanRows.findIndex((cols) => {
    const det = detectStudentColumns(cols);
    return det.groupIdx >= 0 && det.nimIdx >= 0 && det.nameIdx >= 0;
  });

  if (firstHeaderIdx >= 0 && firstHeaderIdx <= 2) {
    const det = detectStudentColumns(cleanRows[firstHeaderIdx]);
    const groupedMap = new Map<string, ParsedGroupedBlock>();
    const orderedKeys: string[] = [];
    let lastDate = '';
    let lastSession: number | undefined;
    let lastGroup = '';

    for (let i = firstHeaderIdx + 1; i < cleanRows.length; i++) {
      const cols = cleanRows[i];
      const nimVal = (cols[det.nimIdx] || '').trim();
      const nameVal = (cols[det.nameIdx] || '').trim();
      if (!nimVal || !nameVal) continue;
      if (/^(nim|npm)$/i.test(nimVal) && /^(nama|name)/i.test(nameVal)) continue;

      const rawDate = det.dateIdx >= 0 ? (cols[det.dateIdx] || '').trim() : '';
      const parsedDate = rawDate ? parseFlexibleExamDate(rawDate) : '';
      if (parsedDate) lastDate = parsedDate;

      const rawSess = det.sessionIdx >= 0 ? (cols[det.sessionIdx] || '').trim() : '';
      const parsedSess = rawSess ? parseFlexibleSessionNumber(rawSess) : undefined;
      if (parsedSess) lastSession = parsedSess;

      const rawGroup = (cols[det.groupIdx] || '').trim();
      const groupName = rawGroup || lastGroup || 'Kelompok 1';
      if (rawGroup) lastGroup = rawGroup;

      const effectiveDate = parsedDate || (rawDate ? '' : lastDate);
      const effectiveSession = parsedSess ?? (rawSess ? undefined : lastSession);

      const kelasVal = det.kelasIdx >= 0 ? (cols[det.kelasIdx] || '').trim() : '';
      const orderRaw = det.noIdx >= 0 ? (cols[det.noIdx] || '').trim() : '';

      const mapKey = `${effectiveDate || '__DEFAULT__'}::${effectiveSession ?? 0}::${groupName.toLowerCase()}`;
      let blk = groupedMap.get(mapKey);
      if (!blk) {
        blk = {
          groupName,
          ...(effectiveDate ? { examDate: effectiveDate } : {}),
          ...(effectiveSession ? { sessionNumber: effectiveSession } : {}),
          members: [],
        };
        groupedMap.set(mapKey, blk);
        orderedKeys.push(mapKey);
      }

      const parsedOrder = /^\d{1,3}$/.test(orderRaw)
        ? Number.parseInt(orderRaw, 10)
        : blk.members.length + 1;

      blk.members.push({
        orderInGroup: parsedOrder > 0 ? parsedOrder : blk.members.length + 1,
        nim: nimVal,
        name: nameVal,
        kelas: kelasVal,
        ...(effectiveDate ? { examDate: effectiveDate } : {}),
        ...(effectiveSession ? { sessionNumber: effectiveSession } : {}),
      });
    }

    if (orderedKeys.length > 0) {
      return orderedKeys
        .map((k) => groupedMap.get(k)!)
        .filter((b) => b.members.length > 0);
    }
  }

  // FORMAT B: Unheaded 7-column tabular rows: Tanggal | Sesi | Kelompok | No | NIM | Nama | Kelas
  const looksLikeUnheadedTabular =
    cleanRows[0].length >= 6 &&
    Boolean(parseFlexibleExamDate(cleanRows[0][0])) &&
    Boolean(parseFlexibleSessionNumber(cleanRows[0][1])) &&
    /^(kelompok|group|grup|klp|kel\.?|regu|tim)\b/i.test(cleanRows[0][2] || '');

  if (looksLikeUnheadedTabular) {
    return parseGroupedStudentRows([
      ['Tanggal', 'Sesi', 'Kelompok', 'No', 'NIM', 'Nama Mahasiswa', 'Kelas'],
      ...cleanRows,
    ]);
  }

  // FORMAT C: Block-Per-Group format (backward-compatible + supports Tanggal & Sesi per block or per row)
  const blocks: Array<{
    groupName: string;
    examDate: string;
    sessionNumber?: number;
    defaultKelas: string;
    dateIdx: number;
    sessionIdx: number;
    orderIdx: number;
    nimIdx: number;
    nameIdx: number;
    kelasIdx: number;
    members: ParsedGroupedMember[];
  }> = [];

  let current: (typeof blocks)[number] | null = null;
  let activeBannerDate = '';
  let activeBannerSession: number | undefined;

  for (const cols of cleanRows) {
    const c0 = cols[0] || '';
    const c1 = cols[1] || '';
    const c2 = cols[2] || '';
    const nonEmpty = cols.filter(Boolean);
    const nonEmptyCount = nonEmpty.length;

    // 0. Detect standalone schedule banner row above groups (e.g. "Tanggal: 2026-12-03 | Sesi 1")
    const isScheduleBanner =
      !/^(kelompok|group|grup|klp\.?|kel\.?\s+[\w\d]+|regu|tim)\b/i.test(c0) &&
      nonEmptyCount <= 3 &&
      (Boolean(parseFlexibleExamDate(cols.join(' '))) ||
        /^(tanggal|tgl|jadwal|sesi)\b/i.test(c0)) &&
      !/^\d{1,3}$/.test(c0);

    if (isScheduleBanner) {
      const joined = cols.join(' ');
      const maybeDate = parseFlexibleExamDate(joined);
      const maybeSess = parseFlexibleSessionNumber(joined);
      if (maybeDate || maybeSess) {
        if (maybeDate) activeBannerDate = maybeDate;
        if (maybeSess) activeBannerSession = maybeSess;
        continue;
      }
    }

    // 1. Detect Group Header Row in Col A (e.g., "Kelompok 1", optionally followed by Tanggal / Sesi in same row)
    const isExplicitGroupHeader =
      /^(kelompok|group|grup|klp\.?|kel\.?\s+[\w\d]+|regu|tim)\b/i.test(c0) &&
      !/^(no|nim|nama|kelas)/i.test(c0);

    const isImplicitBlockHeader =
      nonEmptyCount === 1 &&
      c0.length > 0 &&
      !/^\d{1,3}$/.test(c0) &&
      !/^(no|no\.?\s*urut|urut|nim|npm|nama|kelas|daftar|jadwal|pengumuman|prodi|tanggal|tgl|sesi)/i.test(
        c0
      ) &&
      current !== null;

    if (isExplicitGroupHeader || isImplicitBlockHeader) {
      if (current) blocks.push(current);

      let rowDate = activeBannerDate;
      let rowSession = activeBannerSession;
      let headerKelasFallback = '';

      for (const extraCell of cols.slice(1)) {
        if (!extraCell) continue;
        const d = parseFlexibleExamDate(extraCell);
        const s = parseFlexibleSessionNumber(extraCell);
        if (d) {
          rowDate = d;
        } else if (s) {
          rowSession = s;
        } else if (!headerKelasFallback && !c2) {
          headerKelasFallback = extraCell;
        }
      }

      // Also check if date/session is written inside c0 itself (e.g. "Kelompok 1 - 2026-12-03 - Sesi 2")
      const inlineDate = parseFlexibleExamDate(c0);
      const inlineSession = parseFlexibleSessionNumber(c0);
      if (inlineDate) rowDate = inlineDate;
      if (inlineSession) rowSession = inlineSession;

      const cleanGroupName = c0
        .replace(/\s*[-–|·]\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}.*$/i, '')
        .replace(/\s*[-–|·]\s*sesi\s*(?:10|[1-9]).*$/i, '')
        .trim() || c0;

      current = {
        groupName: cleanGroupName,
        examDate: rowDate,
        sessionNumber: rowSession,
        defaultKelas: headerKelasFallback,
        dateIdx: -1,
        sessionIdx: -1,
        orderIdx: 0,
        nimIdx: 1,
        nameIdx: 2,
        kelasIdx: 3,
        members: [],
      };
      continue;
    }

    if (!current) continue;

    // 2. Detect optional table column subheader row inside a group block
    const sub = detectStudentColumns(cols);
    if (sub.nimIdx >= 0 && sub.nameIdx >= 0) {
      current.dateIdx = sub.dateIdx;
      current.sessionIdx = sub.sessionIdx;
      current.orderIdx = sub.noIdx >= 0 ? sub.noIdx : sub.nimIdx > 0 ? sub.nimIdx - 1 : 0;
      current.nimIdx = sub.nimIdx;
      current.nameIdx = sub.nameIdx;
      current.kelasIdx = sub.kelasIdx >= 0 ? sub.kelasIdx : sub.nameIdx + 1;
      continue;
    }

    // 3. Member row
    const orderRaw = (cols[current.orderIdx] || '').trim();
    const nimVal = (cols[current.nimIdx] || '').trim();
    const nameVal = (cols[current.nameIdx] || '').trim();
    const kelasVal = (cols[current.kelasIdx] || '').trim() || current.defaultKelas;

    if (!nimVal || !nameVal) continue;
    if (/^(nim|npm)$/i.test(nimVal) && /^(nama|name)/i.test(nameVal)) continue;

    const memberDate =
      current.dateIdx >= 0
        ? parseFlexibleExamDate(cols[current.dateIdx]) || current.examDate
        : current.examDate;
    const memberSession =
      current.sessionIdx >= 0
        ? parseFlexibleSessionNumber(cols[current.sessionIdx]) ?? current.sessionNumber
        : current.sessionNumber;

    if (memberDate && !current.examDate) current.examDate = memberDate;
    if (memberSession && !current.sessionNumber) current.sessionNumber = memberSession;

    const parsedOrder = /^\d{1,3}$/.test(orderRaw)
      ? Number.parseInt(orderRaw, 10)
      : current.members.length + 1;

    current.members.push({
      orderInGroup: parsedOrder > 0 ? parsedOrder : current.members.length + 1,
      nim: nimVal,
      name: nameVal,
      kelas: kelasVal,
      ...(memberDate ? { examDate: memberDate } : {}),
      ...(memberSession ? { sessionNumber: memberSession } : {}),
    });
  }

  if (current) {
    blocks.push(current);
  }

  return blocks
    .filter((b) => b.members.length > 0)
    .map((b) => ({
      groupName: b.groupName,
      ...(b.examDate ? { examDate: b.examDate } : {}),
      ...(b.sessionNumber ? { sessionNumber: b.sessionNumber } : {}),
      members: b.members,
    }));
}

export function parseDelimitedGroupedStudents(rawText: string): ParsedGroupedBlock[] {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim());
  const rows: string[][] = [];

  for (const line of lines) {
    if (!line) continue;
    if (line.includes('\t')) rows.push(splitDelimitedLine(line, '\t'));
    else if (line.includes(';')) rows.push(splitDelimitedLine(line, ';'));
    else if (line.includes('|')) rows.push(splitDelimitedLine(line, '|'));
    else if (line.includes(',')) rows.push(splitDelimitedLine(line, ','));
    else rows.push([line]);
  }

  return parseGroupedStudentRows(rows);
}

export function parseDelimitedExaminers(
  rawText: string
): Array<{ name: string; username: string; pin: string }> {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const results: Array<{ name: string; username: string; pin: string }> = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    let parts: string[] = [];
    if (line.includes('\t')) parts = line.split('\t');
    else if (line.includes(';')) parts = line.split(';');
    else if (line.includes('|')) parts = line.split('|');
    else if (line.includes(',')) parts = line.split(',');

    if (parts.length < 3) continue;
    const name = parts[0].replace(/^["']|["']$/g, '').trim();
    const username = parts[1].replace(/^["']|["']$/g, '').trim();
    const pin = parts[2].replace(/^["']|["']$/g, '').trim();

    if (!name || !username || !pin) continue;
    if (
      i === 0 &&
      /^(nama|name|dosen)/i.test(name) &&
      /^(user|username)/i.test(username)
    ) {
      continue;
    }

    results.push({ name, username, pin });
  }

  return results;
}

export interface ParsedDocxQuestion {
  stationOrder: number;
  variantLabel: string;
  scenario: string;
  tasks: string[];
  activeAspects?: number[];
}

/**
 * Parses extracted raw text from a standard OSCE .docx file.
 * Expected block structure:
 *   STASE [Nomor] (optional Paket/Varian label)
 *   SKENARIO
 *   ...narrative...
 *   Tugas:
 *   1. ...
 */
export function parseOsceDocxText(rawText: string): ParsedDocxQuestion[] {
  const lines = rawText.split(/\r?\n/).map((l) => l.trim());
  const blocks: Array<{
    stationOrder: number;
    headerHint: string;
    scenarioLines: string[];
    taskLines: string[];
    parsedAspects: number[];
  }> = [];

  let current: (typeof blocks)[number] | null = null;
  let section: 'NONE' | 'SCENARIO' | 'TASKS' | 'EXAMINER_INSTRUCTIONS' | 'ASPECTS' = 'NONE';

  for (const line of lines) {
    if (!line) {
      if (section === 'SCENARIO' && current && current.scenarioLines.length > 0) {
        current.scenarioLines.push('');
      }
      continue;
    }

    const staseMatch = line.match(/^\s*STASE\s+(\d+)\b(.*)$/i);
    if (staseMatch) {
      if (current) {
        blocks.push(current);
      }
      const orderNum = Number(staseMatch[1]);
      const hint = (staseMatch[2] || '').replace(/^[\s:\-\u2013\u2014|()]+|[\s)]+$/g, '').trim();
      current = {
        stationOrder: orderNum,
        headerHint: hint,
        scenarioLines: [],
        taskLines: [],
        parsedAspects: [],
      };
      section = 'NONE';
      continue;
    }

    if (!current) continue;

    const scenarioMatch = line.match(/^\s*SKENARIO(?:\s+KASUS)?\b\s*[:\-]?\s*(.*)$/i);
    if (scenarioMatch) {
      section = 'SCENARIO';
      if (scenarioMatch[1]?.trim()) {
        current.scenarioLines.push(scenarioMatch[1].trim());
      }
      continue;
    }

    const examinerInstrMatch = line.match(/^\s*INSTRUKSI\s+PENGUJI\b/i);
    if (examinerInstrMatch) {
      section = 'EXAMINER_INSTRUCTIONS';
      continue;
    }

    const aspectsMatch = line.match(/^\s*ASPEK\s+PENILAIAN(?:\s+AKTIF)?\b/i);
    if (aspectsMatch) {
      section = 'ASPECTS';
      continue;
    }

    const tasksMatch = line.match(
      /^\s*(?:TUGAS(?:\s+PESERTA|\s+PEMERIKSAAN)?|INSTRUKSI(?:\s+PESERTA)?)\b\s*[:\-]?\s*(.*)$/i
    );
    if (tasksMatch) {
      section = 'TASKS';
      if (tasksMatch[1]?.trim()) {
        current.taskLines.push(tasksMatch[1].trim());
      }
      continue;
    }

    if (section === 'NONE') {
      const explicitVariantMatch = line.match(
        /^(?:PAKET\s*\/\s*VARIAN(?:\s+SOAL)?|PAKET\s+SOAL|VARIAN\s+SOAL)\s*[:\-]\s*(.+)$/i
      );
      if (explicitVariantMatch?.[1]?.trim()) {
        const val = explicitVariantMatch[1].trim();
        if (!current.headerHint) {
          current.headerHint = val;
        }
        continue;
      }
      if (/(?:paket|varian)\s+[a-z0-9]+/i.test(line)) {
        current.headerHint = current.headerHint ? `${current.headerHint} · ${line}` : line;
        continue;
      }
      // Skip metadata header lines from exported .docx template before SKENARIO
      if (
        /^(?:PROGRAM\s+STUDI|JUDUL\s+PEMERIKSAAN|(?:NOMOR\s*(?:&|DAN)\s*)?NAMA\s+STASE|MATERI\s+STASE|WAKTU\s+STASE|ASPEK\s+AKTIF|KODE\s+SOAL|KELOMPOK|TANGGAL)\b\s*[:\-]?/i.test(
          line
        )
      ) {
        continue;
      }
    }

    if (section === 'SCENARIO') {
      current.scenarioLines.push(line);
    } else if (section === 'TASKS') {
      current.taskLines.push(line);
    } else if (section === 'EXAMINER_INSTRUCTIONS') {
      // Ignored for participant scenario/task extraction
      continue;
    } else if (section === 'ASPECTS') {
      const aspectBracket = line.match(/\[Aspek\s+(\d)\]/i) || line.match(/^(\d)\.\s+/);
      if (aspectBracket?.[1]) {
        const idNum = Number(aspectBracket[1]);
        if (idNum >= 1 && idNum <= 6) {
          current.parsedAspects.push(idNum);
        }
      }
      continue;
    } else {
      // Fallback before explicit SKENARIO keyword: treat as scenario text
      current.scenarioLines.push(line);
    }
  }

  if (current) {
    blocks.push(current);
  }

  // Group count per stationOrder to generate clean Paket A, Paket B labels
  const variantCounter = new Map<number, number>();
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

  return blocks
    .filter((b) => b.scenarioLines.some(Boolean) || b.taskLines.some(Boolean))
    .map((b) => {
      const idx = variantCounter.get(b.stationOrder) ?? 0;
      variantCounter.set(b.stationOrder, idx + 1);
      const letter = alphabet[idx % alphabet.length];
      const defaultPaket = `Paket ${letter}`;

      // Check if headerHint already specifies Paket/Varian
      let variantLabel = defaultPaket;
      if (b.headerHint) {
        const paketMatch = b.headerHint.match(/(paket\s+[a-z0-9]+|varian\s+[a-z0-9]+)/i);
        if (paketMatch) {
          variantLabel = paketMatch[1].replace(/\s+/g, ' ').trim();
          // Capitalize first letters cleanly
          variantLabel = variantLabel.replace(/\b\w/g, (c) => c.toUpperCase());
        } else {
          variantLabel = `${defaultPaket} (${b.headerHint})`;
        }
      }

      const scenario = b.scenarioLines
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

      const tasks = b.taskLines
        .map((t) => t.replace(/^[\u2022\-*]\s*/, '').trim())
        .filter(Boolean);

      return {
        stationOrder: b.stationOrder,
        variantLabel,
        scenario,
        tasks,
        ...(b.parsedAspects.length > 0
          ? { activeAspects: normalizeActiveAspects(b.parsedAspects) }
          : {}),
      };
    });
}

export interface StationRotationAssignment {
  slot: RotationSlot;
  participantOrder: number;
  student: Student | null;
  nextSlot: RotationSlot | null;
}

/**
 * Computes which student occupies each booth slot for a given rotation N (1-based)
 * and what their next destination booth will be on rotation N+1.
 * On Rotation 1: participant #1 is in slot 1, #2 in slot 2, etc.
 * On Rotation 2: participants advance clockwise to the next booth (+1 mod totalSlots).
 */
export function computeRotationAssignments(
  config: ProdiConfig,
  currentRotation: number,
  groupStudents: Student[]
): StationRotationAssignment[] {
  const slots = buildRotationSequence(config);
  const totalSlots = slots.length;
  if (totalSlots === 0) return [];

  const safeRotation = Math.min(Math.max(1, Math.round(currentRotation || 1)), totalSlots);
  const byOrder = new Map<number, Student>();
  for (const st of groupStudents) {
    byOrder.set(st.orderInGroup, st);
  }

  return slots.map((slot, slotIdx) => {
    const participantIdx = (((slotIdx - (safeRotation - 1)) % totalSlots) + totalSlots) % totalSlots;
    const participantOrder = participantIdx + 1;
    const student = byOrder.get(participantOrder) || null;
    const nextSlot =
      safeRotation < totalSlots ? slots[(slotIdx + 1) % totalSlots] : null;

    return {
      slot,
      participantOrder,
      student,
      nextSlot,
    };
  });
}

export function getProdiLabel(prodiId: ProdiId): string {
  return prodiId === 'radiologi'
    ? 'Prodi Radiologi'
    : 'Prodi Teknologi Radiologi Pencitraan (TRP)';
}

export function getGroupMap(groups: Group[]): Record<string, Group> {
  const map: Record<string, Group> = {};
  for (const g of groups) {
    map[g.id] = g;
  }
  return map;
}

const UPPERCASE_EXAMS = new Set([
  'CT',
  'MRI',
  'USG',
  'PA',
  'AP',
  'LAT',
  'BNO',
  'IVP',
  'BNO-IVP',
  'OMD',
  'HSG',
  'QA',
  'QC',
  'QA/QC',
  'IGD',
  'OML',
  'IOML',
  'PA/AP',
  'AP/PA',
  'CR',
  'DR',
]);

const LOWERCASE_WORDS = new Set(['dengan', 'tanpa', 'dan', 'atau', 'pada', 'untuk', 'di', 'ke', 'dari']);

function formatExamTitleCase(raw: string): string {
  const cleaned = raw
    .replace(/\b(?:foto|pemeriksaan)\s+(?:radiografi\s+)?/gi, (full) =>
      /radiografi/i.test(full) ? 'Radiografi ' : ''
    )
    .replace(/\bct\s+scan\b/gi, 'CT-Scan')
    .replace(/\bct-scan\b/gi, 'CT-Scan')
    .replace(/\bbno\s*-?\s*ivp\b/gi, 'BNO-IVP')
    .replace(/\bqa\s*\/\s*qc\b/gi, 'QA/QC')
    .replace(/\bproyeksi\s+/gi, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return '';

  const words = cleaned.split(' ').map((word, idx) => {
    const bare = word.replace(/[(),]/g, '');
    const upper = bare.toUpperCase();
    if (UPPERCASE_EXAMS.has(upper)) {
      return word.replace(bare, upper);
    }
    if (upper === 'CT-SCAN') {
      return word.replace(bare, 'CT-Scan');
    }
    const lower = bare.toLowerCase();
    if (idx > 0 && LOWERCASE_WORDS.has(lower)) {
      return word.replace(bare, lower);
    }
    if (bare.includes('/')) {
      return bare
        .split('/')
        .map((part) => {
          const pUp = part.toUpperCase();
          if (UPPERCASE_EXAMS.has(pUp)) return pUp;
          return part.charAt(0).toUpperCase() + part.slice(1).toLowerCase();
        })
        .join('/');
    }
    return word.charAt(0).toUpperCase() + word.slice(1);
  });

  return words.join(' ').replace(/\s+/g, ' ').trim();
}

function stripTrailingPurposeClause(phrase: string): string {
  return phrase
    .replace(
      /\s+(?:untuk|guna|sebagai|agar|sesuai|segera|dengan\s+memperhatikan|dengan\s+tetap|yang\s+layak)\b.*$/i,
      ''
    )
    .replace(/[\s,.;:\-]+$/g, '')
    .trim();
}

/**
 * Extracts a concise station/examination title from an OSCE question's scenario & tasks.
 * Examples:
 *  - "...meminta pemeriksaan foto Thorax proyeksi PA" -> "Radiografi Thorax PA"
 *  - "...pemeriksaan CT Scan Kepala dengan kontras" -> "CT-Scan Kepala dengan Kontras"
 *  - "...pemeriksaan radiografi antebrachii AP dan Lateral" -> "Radiografi Antebrachii AP dan Lateral"
 */
export function extractExamTitleFromQuestion(
  question: { scenario?: string; tasks?: string[]; variantLabel?: string },
  fallbackName?: string
): string {
  const scenario = String(question.scenario || '').trim();
  const tasksText = Array.isArray(question.tasks) ? question.tasks.join(' ') : '';
  const combined = `${scenario}\n${tasksText}`.trim();

  // 1. Explicit imaging/examination modality phrase
  const modalityMatch = combined.match(
    /(?:meminta|diminta|menjalani|dilakukan|pemeriksaan|tindakan|prosedur)\s+(?:pemeriksaan\s+)?((?:radiografi|foto|ct[\s-]?scan|mri|usg|ultrasonografi|fluoroskopi|panoramik|mammografi|bno[\s-]?ivp|omd|colon\s+in\s+loop|hsg|angiografi)\b[^.;\n]{1,75})/i
  );
  if (modalityMatch?.[1]) {
    let rawPhrase = stripTrailingPurposeClause(modalityMatch[1]);
    if (/^foto\b/i.test(rawPhrase)) {
      rawPhrase = rawPhrase.replace(/^foto\b/i, 'Radiografi');
    }
    const formatted = formatExamTitleCase(rawPhrase);
    if (formatted.length >= 4) {
      return formatted.slice(0, 72);
    }
  }

  // 2. Generic "pemeriksaan <Target>" phrase
  const genericExamMatch = combined.match(
    /(?:meminta|menugaskan|dilakukan)\s+pemeriksaan\s+([^.;\n]{4,70})/i
  );
  if (genericExamMatch?.[1]) {
    const rawPhrase = stripTrailingPurposeClause(genericExamMatch[1]);
    const formatted = formatExamTitleCase(rawPhrase);
    if (formatted.length >= 4) {
      return formatted.slice(0, 72);
    }
  }

  // 3. Domain-specific OSCE station keywords (QA/QC, Proteksi Radiasi, Kegawatdaruratan)
  if (/kendali mutu|qa\s*\/\s*qc|collimator alignment|kesesuaian kolimasi/i.test(combined)) {
    return 'Proteksi Radiasi & Kendali Mutu (QA/QC)';
  }
  if (/kegawatdaruratan|adaptif trauma|tanggap keselamatan/i.test(combined)) {
    return 'Kegawatdaruratan Radiologi & Keselamatan Pasien';
  }
  if (/proteksi radiasi/i.test(combined) && !/radiografi|ct[\s-]?scan|mri|usg/i.test(combined)) {
    return 'Proteksi Radiasi';
  }

  // 4. Variant label parenthetical hint e.g., "Paket A (Radiografi Thorax)"
  const hintMatch = String(question.variantLabel || '').match(/\(([^)]{4,60})\)/);
  if (hintMatch?.[1]) {
    const formatted = formatExamTitleCase(hintMatch[1]);
    if (formatted) return formatted;
  }

  return (fallbackName || '').trim() || 'Stase OSCE';
}

const TASK_ASPECT_KEYWORD_RULES: Array<{ id: number; patterns: RegExp[] }> = [
  {
    id: 1, // Prosedur Sebelum Pemeriksaan / Anamnesa
    patterns: [/sebelum\s+pemeriksaan/i, /\banamnes(?:a|is)\b/i],
  },
  {
    id: 2, // Persiapan Peralatan & Perlengkapan
    patterns: [/persiapan\s+peralatan/i, /perlengkapan/i, /persiapan\s+alat/i],
  },
  {
    id: 3, // Persiapan Pasien
    patterns: [/persiapan\s+pasien/i],
  },
  {
    id: 4, // Penatalaksanaan Pemeriksaan
    patterns: [/penatalaksanaan/i, /tatalaksana/i],
  },
  {
    id: 5, // Prosedur Setelah Pemeriksaan / Evaluasi Citra
    patterns: [/setelah\s+pemeriksaan/i, /pasca[-\s]?pemeriksaan/i, /evaluasi\s+citra/i],
  },
];

/**
 * Automatically detects relevant ASSESSMENT_ASPECTS (1..5) strictly from
 * the question's Daftar Tugas (`tasks`), and ALWAYS includes Aspect 6 (Sikap Profesional).
 * Never forces padding to 4 aspects (returns dynamic 1..6 sorted aspect IDs).
 */
export function detectActiveAspectsFromQuestion(question: {
  scenario?: string;
  tasks?: string[];
}): number[] {
  const tasksText = (Array.isArray(question.tasks) ? question.tasks : []).join('\n');
  const selected = new Set<number>([6]); // Aspek 6 selalu aktif di setiap soal

  if (tasksText.trim()) {
    for (const rule of TASK_ASPECT_KEYWORD_RULES) {
      if (rule.patterns.some((rx) => rx.test(tasksText))) {
        selected.add(rule.id);
      }
    }
  }

  return Array.from(selected).sort((a, b) => a - b);
}

// ==========================================
// JADWAL TANGGAL UJIAN & SESI (SESI 1 - 5)
// ==========================================

export function getTodayIsoDate(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export function isValidIsoDate(value?: string | null): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(String(value || '').trim());
}

export function formatIndonesianDate(isoDate?: string | null): string {
  const clean = String(isoDate || '').trim();
  if (!isValidIsoDate(clean)) return clean || '-';
  const [yStr, mStr, dStr] = clean.split('-');
  const dt = new Date(Number(yStr), Number(mStr) - 1, Number(dStr));
  if (Number.isNaN(dt.getTime())) return clean;
  return dt.toLocaleDateString('id-ID', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
}

export function normalizeSessionNumber(value?: unknown, fallback: number = 1): number {
  const n = Number(value);
  if (Number.isInteger(n) && n >= 1 && n <= 10) return n;
  return fallback;
}

export function normalizeEnabledSessions(list?: unknown): number[] {
  if (!Array.isArray(list)) return [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
  const valid = Array.from(
    new Set(
      list
        .map((item) => Number(item))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= 10)
    )
  ).sort((a, b) => a - b);
  return valid.length > 0 ? valid : [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
}

export function formatExamScheduleLabel(
  examDate?: string | null,
  sessionNumber?: number | null
): string {
  const cleanDate = String(examDate || '').trim();
  const session = normalizeSessionNumber(sessionNumber, 1);
  if (isValidIsoDate(cleanDate)) {
    return `${formatIndonesianDate(cleanDate)} - Sesi ${session}`;
  }
  return `Sesi ${session}`;
}

export function extractSessionFromDaySession(daySession?: string | null): number {
  const raw = String(daySession || '');
  const match = raw.match(/\bsesi\s*(10|[1-9])\b/i);
  if (match?.[1]) return Number(match[1]);
  return 1;
}

export function normalizeProdiId(
  raw: unknown,
  fallback: ProdiId = 'radiologi'
): ProdiId {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return fallback;
  if (
    s === 'trp' ||
    s.includes('trp') ||
    s.includes('radioterapi') ||
    s.includes('pencitraan')
  ) {
    return 'trp';
  }
  if (s === 'radiologi' || s.includes('radiologi')) {
    return 'radiologi';
  }
  return fallback;
}

export function normalizeQuestionPackage(raw: unknown): QuestionPackageMode {
  const s = String(raw || '').trim().toLowerCase();
  if (s === 'pre' || s === 'a' || s === 'paket_a' || s === 'paket a') return 'pre';
  if (s === 'post' || s === 'b' || s === 'paket_b' || s === 'paket b') return 'post';
  return '';
}

export function matchesQuestionPackage(
  variantLabel?: string | null,
  pkg?: QuestionPackageMode | string | null
): boolean {
  const normalizedPkg = normalizeQuestionPackage(pkg);
  if (!normalizedPkg) return false;
  const label = String(variantLabel || '').trim().toLowerCase();
  if (!label) return false;

  if (normalizedPkg === 'pre') {
    if (/\bpre\b|pre[-\s]?istirahat|paket\s*a\b|soal\s*a\b|varian\s*a\b|paket\s*1\b/.test(label)) {
      return true;
    }
    return /^a$/i.test(label);
  }

  if (/\bpost\b|post[-\s]?istirahat|paket\s*b\b|soal\s*b\b|varian\s*b\b|paket\s*2\b/.test(label)) {
    return true;
  }
  return /^b$/i.test(label);
}

export function resolveActiveQuestionForStation(params: {
  prodiId: ProdiId;
  station: Pick<StationConfig, 'id' | 'order'>;
  questionBank: QuestionItem[];
  activeQuestionIds?: Record<string, string>;
  activePackage?: QuestionPackageMode | string | null;
}): QuestionItem | null {
  const targetProdi = normalizeProdiId(params.prodiId);
  const { station, questionBank, activeQuestionIds } = params;
  const pkg = normalizeQuestionPackage(params.activePackage);

  const byStationId = questionBank.filter(
    (q) => normalizeProdiId(q.prodiId) === targetProdi && q.stationId === station.id
  );
  const byStationOrder = questionBank.filter(
    (q) => normalizeProdiId(q.prodiId) === targetProdi && q.stationOrder === station.order
  );
  const candidates = byStationId.length > 0 ? byStationId : byStationOrder;
  if (candidates.length === 0) return null;

  const activeQId = activeQuestionIds?.[station.id];

  if (pkg) {
    const pkgMatches = candidates.filter((q) => matchesQuestionPackage(q.variantLabel, pkg));
    if (pkgMatches.length > 0) {
      return (
        (activeQId ? pkgMatches.find((q) => q.id === activeQId) : undefined) ||
        pkgMatches.find((q) => q.stationId === station.id) ||
        pkgMatches[0]
      );
    }
  }

  if (activeQId) {
    const exact = candidates.find((q) => q.id === activeQId);
    if (exact) return exact;
  }

  return candidates.find((q) => q.stationId === station.id) || candidates[0];
}

export function getItemExamDate(
  item: { examDate?: string | null; daySession?: string | null },
  fallbackDate: string = ''
): string {
  const fromExamDate = parseFlexibleExamDate(item.examDate);
  if (fromExamDate) return fromExamDate;
  const fromDaySession = parseFlexibleExamDate(item.daySession);
  if (fromDaySession) return fromDaySession;
  const fromFallback = parseFlexibleExamDate(fallbackDate);
  return fromFallback || fallbackDate;
}

export function getItemSessionNumber(
  item: { sessionNumber?: number | string | null; daySession?: string | null },
  fallback: number = 1
): number {
  const fromSessionField = parseFlexibleSessionNumber(item.sessionNumber);
  if (fromSessionField !== undefined) return fromSessionField;
  const fromDaySession = parseFlexibleSessionNumber(item.daySession);
  if (fromDaySession !== undefined) return fromDaySession;
  return fallback;
}

export function matchesExamSchedule(
  item: { examDate?: string | null; sessionNumber?: number | string | null; daySession?: string | null },
  filterExamDate?: string | null,
  filterSession?: number | string | null
): boolean {
  const rawTargetDate = String(filterExamDate || '').trim();
  if (rawTargetDate && rawTargetDate.toUpperCase() !== 'ALL') {
    const normalizedTargetDate = parseFlexibleExamDate(rawTargetDate);
    if (normalizedTargetDate) {
      const itemDate = getItemExamDate(item);
      if (!itemDate || itemDate !== normalizedTargetDate) {
        return false;
      }
    }
  }

  const rawSessionStr =
    filterSession === null || filterSession === undefined ? '' : String(filterSession).trim();
  if (
    rawSessionStr &&
    rawSessionStr !== '0' &&
    rawSessionStr.toUpperCase() !== 'ALL'
  ) {
    const targetSession = parseFlexibleSessionNumber(filterSession);
    if (targetSession !== undefined) {
      const itemSession = getItemSessionNumber(item);
      if (itemSession !== targetSession) {
        return false;
      }
    }
  }
  return true;
}

export function deriveTimerStatus(phase: TimerPhase): TimerRunStatus {
  if (phase === 'READING' || phase === 'EXAM' || phase === 'WARNING' || phase === 'TRANSITION') {
    return 'RUNNING';
  }
  if (phase === 'PAUSED') return 'PAUSED';
  if (phase === 'FINISHED') return 'FINISHED';
  return 'IDLE';
}

/**
 * Computes the live remaining seconds purely locally from (status, startedAt, remainingSecondsOnPause)
 * so clients never require per-second PocketBase writes or reads.
 */
export function computeLocalRemainingSeconds(
  timer: Pick<
    TimerState,
    'phase' | 'status' | 'startedAt' | 'remainingSecondsOnPause' | 'remainingSeconds'
  >,
  nowMs: number = Date.now()
): number {
  const status = timer.status ?? deriveTimerStatus(timer.phase);
  const anchorRemaining =
    typeof timer.remainingSecondsOnPause === 'number' &&
    Number.isFinite(timer.remainingSecondsOnPause)
      ? Math.max(0, Math.round(timer.remainingSecondsOnPause))
      : Math.max(0, Math.round(timer.remainingSeconds || 0));

  if (status === 'FINISHED') {
    return 0;
  }

  if (status !== 'RUNNING') {
    return anchorRemaining;
  }

  const startedAt =
    typeof timer.startedAt === 'number' && Number.isFinite(timer.startedAt) && timer.startedAt > 0
      ? timer.startedAt
      : 0;

  if (!startedAt) {
    return Math.max(0, Math.round(timer.remainingSeconds || 0));
  }

  const elapsedSeconds = Math.max(0, Math.floor((nowMs - startedAt) / 1000));
  return Math.max(0, anchorRemaining - elapsedSeconds);
}

export function derivePhaseDurationSeconds(
  timer: Pick<TimerState, 'phase' | 'readDuration' | 'examDuration' | 'transitionDuration'>
): number {
  if (timer.phase === 'READING') return Math.max(0, Math.round(timer.readDuration || 60));
  if (timer.phase === 'EXAM' || timer.phase === 'WARNING') {
    return Math.max(0, Math.round(timer.examDuration || 420));
  }
  if (timer.phase === 'TRANSITION') return Math.max(0, Math.round(timer.transitionDuration || 10));
  if (timer.phase === 'IDLE') return Math.max(0, Math.round(timer.readDuration || 60));
  return 0;
}

/**
 * Deterministic PocketBase document key per student per station per date/session:
 * `${prodi}_${tanggal}_${sesi}_${nim}_stase${nomorStase}`
 * Guarantees strictly 1 PocketBase record per student per station without extra read queries.
 */
export function buildDeterministicScoreDocId(params: {
  prodiId: ProdiId;
  examDate?: string | null;
  sessionNumber?: number | null;
  nim?: string | null;
  studentId?: string | null;
  stationOrder?: number | null;
  stationId?: string | null;
}): string {
  const cleanToken = (raw: string, fallback: string, maxLen: number): string => {
    const cleaned = String(raw || '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, maxLen);
    return cleaned || fallback;
  };

  const prodi = params.prodiId === 'trp' ? 'trp' : 'radiologi';
  const tanggal = isValidIsoDate(params.examDate) ? String(params.examDate).trim() : 'nodate';
  const sesiNum =
    typeof params.sessionNumber === 'number' && params.sessionNumber >= 1 && params.sessionNumber <= 10
      ? Math.round(params.sessionNumber)
      : 1;
  const sesi = `sesi${sesiNum}`;
  const nimOrId = cleanToken(
    params.nim && String(params.nim).trim() ? String(params.nim) : String(params.studentId || ''),
    'peserta',
    40
  );
  const staseNum =
    typeof params.stationOrder === 'number' && params.stationOrder >= 1
      ? Math.round(params.stationOrder)
      : (() => {
          const m = String(params.stationId || '').match(/(\d+)/);
          return m ? Number(m[1]) : 1;
        })();

  return `${prodi}_${tanggal}_${sesi}_${nimOrId}_stase${staseNum}`.slice(0, 128);
}

export function extractGroupOrderNumber(name: string): number | null {
  const m = String(name || '').match(/\d+/);
  return m ? Number(m[0]) : null;
}

export function compareGroupsChronologically(
  a: Pick<Group, 'name' | 'examDate' | 'sessionNumber' | 'daySession'>,
  b: Pick<Group, 'name' | 'examDate' | 'sessionNumber' | 'daySession'>,
  fallbackDate = ''
): number {
  const dateA = getItemExamDate(a, fallbackDate);
  const dateB = getItemExamDate(b, fallbackDate);
  if (dateA !== dateB) {
    if (!dateA) return 1;
    if (!dateB) return -1;
    return dateA.localeCompare(dateB);
  }

  const numA = extractGroupOrderNumber(a.name);
  const numB = extractGroupOrderNumber(b.name);
  if (numA !== null && numB !== null && numA !== numB) {
    return numA - numB;
  }

  const nameCmp = String(a.name || '').localeCompare(String(b.name || ''), 'id', {
    numeric: true,
    sensitivity: 'base',
  });
  if (nameCmp !== 0) return nameCmp;

  return getItemSessionNumber(a, 1) - getItemSessionNumber(b, 1);
}

export function sortGroupsChronologically<
  T extends Pick<Group, 'name' | 'examDate' | 'sessionNumber' | 'daySession'>,
>(groups: T[], fallbackDate = ''): T[] {
  return [...groups].sort((a, b) => compareGroupsChronologically(a, b, fallbackDate));
}

export function normalizeExaminerName(name?: string | null): string {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

export function doesExaminerIdentityMatch(
  user: Pick<AuthUser, 'id' | 'name' | 'isSharedExaminer'>,
  candidateId?: string | null,
  candidateName?: string | null
): boolean {
  const cleanCandidateId = String(candidateId || '').trim();
  if (cleanCandidateId && cleanCandidateId === user.id) {
    return true;
  }
  if (!user.isSharedExaminer) {
    const normUser = normalizeExaminerName(user.name);
    const normCandidate = normalizeExaminerName(candidateName);
    if (normUser && normCandidate && normUser === normCandidate) {
      return true;
    }
  }
  return false;
}

export interface ExaminerAssignedSlot {
  key: string;
  station: StationConfig;
  group: Group;
  source: 'live' | 'plotting' | 'schedule';
}

export interface ExaminerLockedAssignmentResult {
  allSlots: ExaminerAssignedSlot[];
  scheduleFilteredSlots: ExaminerAssignedSlot[];
  lockedStation: StationConfig | null;
  lockedSlots: ExaminerAssignedSlot[];
  allMatchedStationIds: Set<string>;
}

export function resolveExaminerAssignedSlots(params: {
  user: Pick<AuthUser, 'id' | 'name' | 'isSharedExaminer'>;
  prodiConfig: ProdiConfig;
  groups: Group[];
  students?: Student[];
  examiners: ExaminerPublic[];
  plotting: PlottingAssignment[];
  examinerSchedules: ExaminerPlottingSchedule[];
  activeGroupId?: string | null;
  selectedSchedule?: { examDate: string; sessionNumber: number } | null;
}): ExaminerLockedAssignmentResult {
  const {
    user,
    prodiConfig,
    groups,
    students = [],
    examiners,
    plotting,
    examinerSchedules,
    activeGroupId = null,
    selectedSchedule = null,
  } = params;

  const targetProdiId = normalizeProdiId(prodiConfig.prodiId);
  const kocDate = parseFlexibleExamDate(prodiConfig.activeExamDate ?? '');
  const kocSession =
    typeof prodiConfig.activeSession === 'number' ? prodiConfig.activeSession : 0;

  const prodiGroups = sortGroupsChronologically(
    groups.filter((g) => normalizeProdiId(g.prodiId) === targetProdiId),
    kocDate
  );
  const scheduleMatchedGroups = prodiGroups.filter((g) =>
    matchesExamSchedule(g, kocDate, kocSession)
  );

  const examinerById = new Map<string, ExaminerPublic>();
  for (const ex of examiners) {
    examinerById.set(ex.id, ex);
  }

  const stationById = new Map<string, StationConfig>();
  const liveMatchStationIds = new Set<string>();
  const blockedByOtherLiveIds = new Set<string>();

  for (const station of prodiConfig.stations) {
    stationById.set(station.id, station);
    const liveId = String(station.liveExaminerId || '').trim();
    const liveName = String(station.liveExaminerName || '').trim();
    const hasLiveSub = Boolean(liveId || liveName);
    if (!hasLiveSub) continue;

    if (doesExaminerIdentityMatch(user, liveId, liveName)) {
      liveMatchStationIds.add(station.id);
    } else {
      blockedByOtherLiveIds.add(station.id);
    }
  }

  const slotMap = new Map<string, ExaminerAssignedSlot>();
  const fallbackStationsWithoutGroup: Array<{ station: StationConfig; source: 'live' | 'schedule' }> = [];

  // 1. Live Examiner Substitution on stations (highest priority)
  for (const station of prodiConfig.stations) {
    if (!liveMatchStationIds.has(station.id)) continue;
    if (scheduleMatchedGroups.length > 0) {
      for (const group of scheduleMatchedGroups) {
        const key = `${group.id}::${station.id}`;
        slotMap.set(key, { key, station, group, source: 'live' });
      }
    } else {
      fallbackStationsWithoutGroup.push({ station, source: 'live' });
    }
  }

  // 2. Direct per-group plotting (scoped to KOC active Date & Session)
  const plottedSlotOwnerByKey = new Map<string, string>();
  const examinerDirectScheduleKeys = new Set<string>();
  const groupById = new Map(prodiGroups.map((g) => [g.id, g]));

  for (const p of plotting) {
    if (normalizeProdiId(p.prodiId) !== targetProdiId) continue;
    plottedSlotOwnerByKey.set(`${p.groupId}::${p.stationId}`, p.examinerId);
    const pGroup = groupById.get(p.groupId);
    const ex = examinerById.get(p.examinerId);
    if (pGroup && doesExaminerIdentityMatch(user, p.examinerId, ex?.name)) {
      const pDate = getItemExamDate(pGroup, '');
      const pSes = getItemSessionNumber(pGroup, 1);
      examinerDirectScheduleKeys.add(`${pDate}|${pSes}`);
    }

    const station = stationById.get(p.stationId);
    if (!station || blockedByOtherLiveIds.has(station.id)) continue;

    if (!doesExaminerIdentityMatch(user, p.examinerId, ex?.name)) continue;

    const group = scheduleMatchedGroups.find((g) => g.id === p.groupId);
    if (!group) continue;

    const key = `${group.id}::${station.id}`;
    if (!slotMap.has(key)) {
      slotMap.set(key, { key, station, group, source: 'plotting' });
    }
  }

  // 3. Dedicated examiner plotting schedule entries (strictly respects 1 Kelompok = 1 Sirkuit Stase)
  for (const es of examinerSchedules) {
    if (normalizeProdiId(es.prodiId) !== targetProdiId) continue;
    if (!doesExaminerIdentityMatch(user, es.examinerId, es.examinerName)) continue;

    const rawKeys = Array.isArray(es.scheduleKeys) ? es.scheduleKeys : [];
    if (rawKeys.length === 0) continue;

    if (scheduleMatchedGroups.length > 0) {
      for (const group of scheduleMatchedGroups) {
        const gDate = getItemExamDate(group, '');
        const gSes = getItemSessionNumber(group, 1);

        // If this examiner already has explicit per-group plotting in this Date+Session,
        // never leak them into other parallel groups of the same session.
        if (examinerDirectScheduleKeys.has(`${gDate}|${gSes}`)) {
          continue;
        }

        const matchingKeys = rawKeys.filter((rk) => {
          const [dPartRaw = '', sPartRaw = ''] = String(rk || '').split('|');
          const dNorm = parseFlexibleExamDate(dPartRaw);
          const sNorm = Number(sPartRaw) || 0;
          const dateOk = !dNorm || dNorm === gDate;
          const sesOk = sNorm === 0 || sNorm === gSes;
          return dateOk && sesOk;
        });
        if (matchingKeys.length === 0) continue;

        const specificStationId =
          matchingKeys
            .map((rk) => String(rk || '').split('|')[2])
            .find(Boolean) || es.stationId;
        const station = stationById.get(specificStationId);
        if (!station || blockedByOtherLiveIds.has(station.id)) continue;

        // If this (group, station) circuit slot is already explicitly plotted to another examiner, do not steal it.
        const existingOwnerId = plottedSlotOwnerByKey.get(`${group.id}::${station.id}`);
        if (
          existingOwnerId &&
          !doesExaminerIdentityMatch(user, existingOwnerId, examinerById.get(existingOwnerId)?.name)
        ) {
          continue;
        }

        const key = `${group.id}::${station.id}`;
        if (!slotMap.has(key)) {
          slotMap.set(key, { key, station, group, source: 'schedule' });
        }
      }
    } else {
      // No groups exist yet for KOC active schedule: still honor explicit schedule keys matching KOC active filter
      const matchingKeys = rawKeys.filter((rk) => {
        const [dPartRaw = '', sPartRaw = ''] = String(rk || '').split('|');
        const dNorm = parseFlexibleExamDate(dPartRaw);
        const sNorm = Number(sPartRaw) || 0;
        const dateOk = !kocDate || !dNorm || dNorm === kocDate;
        const sesOk = !(kocSession >= 1 && kocSession <= 10) || sNorm === 0 || sNorm === kocSession;
        return dateOk && sesOk;
      });
      if (matchingKeys.length > 0) {
        const specificStationId =
          matchingKeys
            .map((rk) => String(rk || '').split('|')[2])
            .find(Boolean) || es.stationId;
        const station = stationById.get(specificStationId);
        if (station && !blockedByOtherLiveIds.has(station.id)) {
          fallbackStationsWithoutGroup.push({ station, source: 'schedule' });
        }
      }
    }
  }

  const allSlots = Array.from(slotMap.values());
  const scheduleFilteredSlots = selectedSchedule
    ? allSlots.filter((item) =>
        matchesExamSchedule(
          item.group,
          selectedSchedule.examDate,
          selectedSchedule.sessionNumber
        )
      )
    : allSlots;

  const allMatchedStationIds = new Set<string>();
  for (const sl of allSlots) {
    allMatchedStationIds.add(sl.station.id);
  }
  for (const fb of fallbackStationsWithoutGroup) {
    allMatchedStationIds.add(fb.station.id);
  }

  let lockedStation: StationConfig | null = null;
  if (scheduleFilteredSlots.length > 0) {
    const liveSlot =
      (activeGroupId
        ? scheduleFilteredSlots.find((s) => s.source === 'live' && s.group.id === activeGroupId)
        : undefined) || scheduleFilteredSlots.find((s) => s.source === 'live');
    if (liveSlot) {
      lockedStation = liveSlot.station;
    } else if (activeGroupId) {
      const activeGroupSlot = scheduleFilteredSlots.find((s) => s.group.id === activeGroupId);
      if (activeGroupSlot) {
        lockedStation = activeGroupSlot.station;
      }
    }
    if (!lockedStation) {
      const slotWithStudents = scheduleFilteredSlots.find((sl) =>
        students.some((st) => st.groupId === sl.group.id && normalizeProdiId(st.prodiId) === targetProdiId)
      );
      lockedStation = (slotWithStudents || scheduleFilteredSlots[0]).station;
    }
  } else if (fallbackStationsWithoutGroup.length > 0) {
    const liveFb = fallbackStationsWithoutGroup.find((f) => f.source === 'live');
    lockedStation = (liveFb || fallbackStationsWithoutGroup[0]).station;
  }

  const lockedSlots = lockedStation
    ? scheduleFilteredSlots.filter((sl) => sl.station.id === lockedStation!.id)
    : [];

  return {
    allSlots,
    scheduleFilteredSlots,
    lockedStation,
    lockedSlots,
    allMatchedStationIds,
  };
}

export function normalizeExamDatesList(dates?: Array<string | null | undefined> | string): string[] {
  const rawList = Array.isArray(dates)
    ? dates
    : typeof dates === 'string'
      ? dates.split(',')
      : [];
  const valid = new Set<string>();
  for (const item of rawList) {
    const clean = String(item || '').trim();
    if (isValidIsoDate(clean)) {
      valid.add(clean);
    }
  }
  return Array.from(valid).sort((a, b) => a.localeCompare(b));
}

export function normalizeSessionsList(
  sessions?: Array<number | string | null | undefined> | string | number
): number[] {
  const rawList = Array.isArray(sessions)
    ? sessions
    : typeof sessions === 'number'
      ? [sessions]
      : typeof sessions === 'string'
        ? sessions.split(',')
        : [];
  const valid = new Set<number>();
  for (const item of rawList) {
    const n = Number(String(item ?? '').trim());
    if (Number.isInteger(n) && n >= 1 && n <= 10) {
      valid.add(n);
    }
  }
  return Array.from(valid).sort((a, b) => a - b);
}

export function matchesMultiExamSchedule(
  item: { examDate?: string | null; sessionNumber?: number | string | null; daySession?: string | null },
  selectedDates: string[],
  selectedSessions: number[],
  fallbackDate: string = '',
  fallbackSession: number = 1
): boolean {
  const normalizedDates = normalizeExamDatesList(selectedDates);
  const normalizedSessions = normalizeSessionsList(selectedSessions);

  if (normalizedDates.length > 0) {
    const itemDate = getItemExamDate(item, fallbackDate);
    if (!itemDate || !normalizedDates.includes(itemDate)) {
      return false;
    }
  }

  if (normalizedSessions.length > 0) {
    const itemSession = getItemSessionNumber(item, fallbackSession);
    if (!normalizedSessions.includes(itemSession)) {
      return false;
    }
  }

  return true;
}

export function formatMultiExamDatesLabel(dates: string[], maxInline: number = 4): string {
  const sorted = normalizeExamDatesList(dates);
  if (sorted.length === 0) return 'Semua Tanggal';
  if (sorted.length === 1) return formatIndonesianDate(sorted[0]);
  if (sorted.length <= maxInline) {
    return sorted.map((d) => formatIndonesianDate(d)).join(', ');
  }
  const head = sorted
    .slice(0, maxInline)
    .map((d) => formatIndonesianDate(d))
    .join(', ');
  return `${head} (+${sorted.length - maxInline} tanggal lainnya, total ${sorted.length} tanggal)`;
}

export function formatMultiExamDatesFilenamePart(dates: string[]): string {
  const sorted = normalizeExamDatesList(dates);
  if (sorted.length === 0) return getTodayIsoDate();
  if (sorted.length === 1) return sorted[0];
  if (sorted.length === 2) return `${sorted[0]}_${sorted[1]}`;
  return `${sorted[0]}_sd_${sorted[sorted.length - 1]}_${sorted.length}Tgl`;
}

export function formatMultiSessionsLabel(sessions: number[]): string {
  const sorted = normalizeSessionsList(sessions);
  if (sorted.length === 0 || sorted.length >= 10) return 'Semua Sesi';
  return sorted.map((s) => `Sesi ${s}`).join(', ');
}

export function formatMultiSessionsFilenamePart(sessions: number[]): string {
  const sorted = normalizeSessionsList(sessions);
  if (sorted.length === 0 || sorted.length >= 10) return '_SemuaSesi';
  if (sorted.length === 1) return `_Sesi${sorted[0]}`;
  return `_Sesi${sorted.join('-')}`;
}


