import * as XLSX from 'xlsx';
import {
  ExaminerPublic,
  Group,
  ProdiConfig,
  StationConfig,
} from '../types/osce';
import {
  formatIndonesianDate,
  getItemExamDate,
  getItemSessionNumber,
  getTodayIsoDate,
  isValidIsoDate,
  matchesExamSchedule,
  parseFlexibleExamDate,
  parseFlexibleSessionNumber,
  sortGroupsChronologically,
} from './osceHelpers';

export interface ValidatedPlottingRow {
  rowNumber: number;
  examDate: string;
  rawDate: string;
  sessionNumber?: number;
  rawSession: string;
  groupName: string;
  matchedGroupId?: string;
  matchedGroupName?: string;
  stationId?: string;
  stationOrder?: number;
  stationName?: string;
  rawStation: string;
  examinerName: string;
  username: string;
  pin: string;
  existingExaminerId?: string;
  accountAction: 'existing' | 'new';
  status: 'valid' | 'warning' | 'error';
  messages: string[];
}

export interface ParsedPlottingPreview {
  fileName: string;
  rows: ValidatedPlottingRow[];
  summary: {
    total: number;
    validCount: number;
    warningCount: number;
    errorCount: number;
    importableCount: number;
    newExaminersCount: number;
    existingExaminersCount: number;
    matchedGroupsCount: number;
  };
}

function normalizeGroupNameForMatch(name: string): string {
  const trimmed = name.trim().toLowerCase().replace(/\s+/g, ' ');
  if (/^\d+$/.test(trimmed)) return `kelompok ${trimmed}`;
  return trimmed
    .replace(/^klp\.?\s*/i, 'kelompok ')
    .replace(/^kel\.?\s*/i, 'kelompok ')
    .replace(/^group\s*/i, 'kelompok ')
    .replace(/^grup\s*/i, 'kelompok ');
}

function slugifyUsernamePreview(name: string): string {
  const stripped = name
    .toLowerCase()
    .replace(
      /\b(drg?|prof|ir|ns|apt|hj|h|s\.?tr\.?rad|s\.?ked|sp\.?rad|m\.?kes|m\.?tr\.?kes|m\.?sc|m\.?pd|ph\.?d|s\.?st|s\.?si|s\.?km|m\.?km|m\.?biomed|skm|sst)\b/gi,
      ' '
    )
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  const parts = stripped.split(/\s+/).filter(Boolean);
  const slug = (parts.slice(0, 2).join('_') || 'penguji').slice(0, 24);
  return slug.length >= 3 ? slug : `${slug}_osce`;
}

function resolveActiveStation(
  rawStation: string,
  stations: StationConfig[]
): { station?: StationConfig; isRestStation?: boolean } {
  const clean = String(rawStation || '').trim();
  if (!clean) return {};
  if (/istirahat|rest|break/i.test(clean)) {
    return { isRestStation: true };
  }

  // Direct number ("1", "2") or "Stase 1", "Stase 02", "S1", "Stase 1 - ..."
  const numMatch = clean.match(/^(?:stase|station|bilik|s)?\s*[-:#.]?\s*(\d{1,2})\b/i);
  if (numMatch) {
    const order = Number.parseInt(numMatch[1], 10);
    const byOrder = stations.find((s) => s.order === order);
    if (byOrder) return { station: byOrder };
  }

  // Exact or partial match on station name
  const lower = clean.toLowerCase();
  const byName = stations.find(
    (s) => s.name.trim().toLowerCase() === lower || s.id.toLowerCase() === lower
  );
  if (byName) return { station: byName };

  return {};
}

export function exportExaminerPlottingTemplateExcel(
  config: ProdiConfig,
  prodiGroups: Group[],
  examiners: ExaminerPublic[]
): void {
  const activeStations = [...config.stations].sort((a, b) => a.order - b.order);
  const defaultDate = isValidIsoDate(config.activeExamDate)
    ? config.activeExamDate!
    : isValidIsoDate(config.examDate)
      ? config.examDate!
      : getTodayIsoDate();

  const header = [
    'Tanggal',
    'Sesi',
    'Kelompok',
    'Stase',
    'Nama Penguji',
    'Username',
    'PIN',
  ];

  const sampleExaminers =
    examiners.length > 0
      ? examiners.map((ex, idx) => ({
          name: ex.name,
          username: ex.username,
          pin: '',
          idx,
        }))
      : [
          { name: 'dr. Andi Wijaya, Sp.Rad', username: 'andi_rad', pin: '4321' },
          { name: 'Ahmad Fauzi, S.Tr.Rad', username: 'ahmad_trp', pin: '5678' },
          { name: 'Siti Nurhaliza, M.Tr.Kes', username: 'siti_rad', pin: '0123' },
          { name: 'Budi Santoso, S.Tr.Kes', username: 'budi_osce', pin: '2468' },
          { name: 'Rina Kusuma, M.Kes', username: 'rina_osce', pin: '1357' },
          { name: 'Dedi Prasetyo, S.ST', username: 'dedi_osce', pin: '3690' },
          { name: 'Lestari Putri, M.Tr.ID', username: 'lestari_osce', pin: '7890' },
        ];

  const sortedGroups = sortGroupsChronologically(prodiGroups, defaultDate);
  const firstGroup = sortedGroups[0];
  const sampleDate = firstGroup ? getItemExamDate(firstGroup, defaultDate) || defaultDate : defaultDate;
  const sampleSession = firstGroup ? getItemSessionNumber(firstGroup, 1) : 1;
  const sampleGroupName = firstGroup ? firstGroup.name : 'Kelompok 1';

  const rows: (string | number)[][] = [header];

  // Generate 1 ready-to-fill row per ACTIVE station (strictly excluding Stase Istirahat!)
  activeStations.forEach((st, idx) => {
    const ex = sampleExaminers[idx % sampleExaminers.length];
    rows.push([
      sampleDate,
      `Sesi ${sampleSession}`,
      sampleGroupName,
      `Stase ${st.order}`,
      ex.name,
      ex.username,
      ex.pin || '',
    ]);
  });

  // Add second group example row if a second group exists or show Sesi 2 sample
  const secondGroup = sortedGroups[1];
  const secondDate = secondGroup ? getItemExamDate(secondGroup, sampleDate) || sampleDate : sampleDate;
  const secondSession = secondGroup
    ? getItemSessionNumber(secondGroup, 2)
    : sampleSession < 5
      ? sampleSession + 1
      : 1;
  const secondGroupName = secondGroup ? secondGroup.name : 'Kelompok 2';

  if (activeStations.length > 0) {
    const ex0 = sampleExaminers[0];
    rows.push([
      secondDate,
      `Sesi ${secondSession}`,
      secondGroupName,
      `Stase ${activeStations[0].order}`,
      ex0.name,
      ex0.username,
      ex0.pin || '',
    ]);
  }

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(rows);
  ws['!cols'] = [
    { wch: 15 },
    { wch: 11 },
    { wch: 16 },
    { wch: 13 },
    { wch: 30 },
    { wch: 20 },
    { wch: 12 },
  ];

  // Force Tanggal (col A) & PIN (col G) as text format
  for (let r = 1; r < rows.length; r++) {
    const dateCell = ws[XLSX.utils.encode_cell({ r, c: 0 })];
    if (dateCell) {
      dateCell.t = 's';
      dateCell.z = '@';
    }
    const pinCell = ws[XLSX.utils.encode_cell({ r, c: 6 })];
    if (pinCell) {
      pinCell.t = 's';
      pinCell.z = '@';
    }
  }

  XLSX.utils.book_append_sheet(wb, ws, 'Template Plotting Penguji');

  // Sheet 2: Reference Guide & Active Stations (excluding Stase Istirahat)
  const guideRows: (string | number)[][] = [
    [`PANDUAN PENGISIAN PLOTTING PENGUJI — ${config.name.toUpperCase()}`],
    [],
    ['Kolom', 'Wajib / Opsional', 'Format & Keterangan'],
    ['Tanggal', 'Wajib', 'Format YYYY-MM-DD (contoh: 2026-12-03) atau DD/MM/YYYY'],
    ['Sesi', 'Wajib', 'Sesi 1 s.d. Sesi 10 (contoh: Sesi 1, Sesi 2, ..., Sesi 10)'],
    [
      'Kelompok',
      'Wajib',
      'Nama kelompok peserta sesuai jadwal Tanggal & Sesi (contoh: Kelompok 1, Kelompok 2)',
    ],
    [
      'Stase',
      'Wajib',
      `Hanya Stase Aktif: Stase 1 s/d Stase ${activeStations.length} (JANGAN masukkan Stase Istirahat)`,
    ],
    ['Nama Penguji', 'Wajib', 'Nama lengkap dosen penguji beserta gelar'],
    [
      'Username',
      'Opsional',
      'Username login dosen. Jika kosong akan dibuat otomatis dari nama atau memakai akun yang sudah terdaftar.',
    ],
    [
      'PIN',
      'Opsional',
      'PIN 4–6 digit. Jika akun baru & kosong, dibuat otomatis. Jika akun lama & kosong, PIN lama tetap dipertahankan.',
    ],
    [],
    ['DAFTAR STASE AKTIF YANG BOLEH DIPLOT (TANPA STASE ISTIRAHAT)'],
    ['Kode Stase', 'Nama Stase'],
    ...activeStations.map((st) => [`Stase ${st.order}`, st.name]),
  ];

  if (sortedGroups.length > 0) {
    guideRows.push([], ['KELOMPOK PESERTA TERDAFTAR SAAT INI']);
    guideRows.push(['Tanggal', 'Sesi', 'Kelompok']);
    sortedGroups.slice(0, 60).forEach((g) => {
      guideRows.push([
        getItemExamDate(g, ''),
        `Sesi ${getItemSessionNumber(g, 1)}`,
        g.name,
      ]);
    });
  }

  const wsGuide = XLSX.utils.aoa_to_sheet(guideRows);
  wsGuide['!cols'] = [{ wch: 20 }, { wch: 22 }, { wch: 76 }];
  XLSX.utils.book_append_sheet(wb, wsGuide, 'Panduan & Stase Aktif');

  const safeProdi = config.shortName.replace(/[^a-zA-Z0-9]+/g, '_');
  XLSX.writeFile(wb, `Template_Plotting_Penguji_${safeProdi}.xlsx`);
}

function splitCsvLine(line: string, delimiter: string): string[] {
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

export async function parseAndValidatePlottingFile(
  file: File,
  config: ProdiConfig,
  prodiGroups: Group[],
  examiners: ExaminerPublic[]
): Promise<ParsedPlottingPreview> {
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  let grid: string[][] = [];

  if (ext === 'csv' || ext === 'txt') {
    const text = await file.text();
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    grid = lines.map((line) => {
      if (line.includes('\t')) return splitCsvLine(line, '\t');
      if (line.includes(';')) return splitCsvLine(line, ';');
      if (line.includes('|')) return splitCsvLine(line, '|');
      return splitCsvLine(line, ',');
    });
  } else {
    const buf = await file.arrayBuffer();
    const wb = XLSX.read(buf, { type: 'array', raw: false });
    const firstSheet = wb.SheetNames[0];
    if (!firstSheet) {
      throw new Error('Sheet Excel kosong.');
    }
    const rawGrid = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[firstSheet], {
      header: 1,
      defval: '',
      raw: false,
    });
    grid = rawGrid
      .map((row) =>
        (Array.isArray(row) ? row : []).map((cell) => String(cell ?? '').trim())
      )
      .filter((row) => row.some((c) => c.length > 0));
  }

  if (grid.length === 0) {
    throw new Error('File tidak berisi data plotting.');
  }

  // Detect header columns
  let headerIdx = -1;
  let dateIdx = 0;
  let sessionIdx = 1;
  let groupIdx = 2;
  let stationIdx = 3;
  let nameIdx = 4;
  let usernameIdx = 5;
  let pinIdx = 6;

  for (let r = 0; r < Math.min(3, grid.length); r++) {
    const lower = grid[r].map((c) => c.toLowerCase().replace(/\./g, '').trim());
    const dI = lower.findIndex((c) => /^(tanggal|tgl|date|tanggal\s*ujian)$/.test(c));
    const sI = lower.findIndex((c) => /^(sesi|session|sesi\s*jaga|sesi\s*ujian)$/.test(c));
    const gI = lower.findIndex((c) => /^(kelompok|group|grup|klp)$/.test(c));
    const stI = lower.findIndex((c) => /^(stase|station|bilik|no\s*stase|kode\s*stase)$/.test(c));
    const nI = lower.findIndex((c) =>
      /^(nama\s*penguji|nama\s*dosen|penguji|dosen|nama|examiner)$/.test(c)
    );
    const uI = lower.findIndex((c) => /^(username|user|username\s*login|akun)$/.test(c));
    const pI = lower.findIndex((c) => /^(pin|password|sandi|kode\s*pin)$/.test(c));

    if (stI >= 0 && nI >= 0) {
      headerIdx = r;
      if (dI >= 0) dateIdx = dI;
      if (sI >= 0) sessionIdx = sI;
      groupIdx = gI;
      stationIdx = stI;
      nameIdx = nI;
      usernameIdx = uI;
      pinIdx = pI;
      break;
    }
  }

  const startRow = headerIdx >= 0 ? headerIdx + 1 : 0;
  const activeStations = config.stations;
  const validatedRows: ValidatedPlottingRow[] = [];
  const seenSlotMap = new Map<string, number>(); // key -> index in validatedRows
  const seenNewExaminers = new Set<string>();
  const seenExistingExaminers = new Set<string>();

  for (let i = startRow; i < grid.length; i++) {
    const cols = grid[i];
    if (cols.every((c) => !c)) continue;

    const rawDate = (cols[dateIdx] || '').trim();
    const rawSession = (cols[sessionIdx] || '').trim();
    const groupName = groupIdx >= 0 ? (cols[groupIdx] || '').trim() : '';
    const rawStation = (cols[stationIdx] || '').trim();
    const examinerName = (cols[nameIdx] || '').trim();
    const rawUsername = usernameIdx >= 0 ? (cols[usernameIdx] || '').trim() : '';
    const rawPin = pinIdx >= 0 ? (cols[pinIdx] || '').trim() : '';

    // Skip repeated header lines
    if (
      /^(tanggal|tgl)$/i.test(rawDate) &&
      /^(sesi|session)$/i.test(rawSession)
    ) {
      continue;
    }

    const messages: string[] = [];
    let hasError = false;
    let hasWarning = false;

    const examDate = parseFlexibleExamDate(rawDate);
    if (!examDate) {
      hasError = true;
      messages.push(
        rawDate
          ? `Format tanggal "${rawDate}" tidak valid (gunakan YYYY-MM-DD).`
          : 'Kolom Tanggal kosong.'
      );
    }

    const sessionNumber = parseFlexibleSessionNumber(rawSession);
    if (!sessionNumber) {
      hasError = true;
      messages.push(
        rawSession
          ? `Sesi "${rawSession}" tidak valid (harus Sesi 1–Sesi 10).`
          : 'Kolom Sesi kosong.'
      );
    }

    const stationLookup = resolveActiveStation(rawStation, activeStations);
    if (stationLookup.isRestStation) {
      hasError = true;
      messages.push('Stase Istirahat tidak memiliki penguji dan tidak dapat diplot.');
    } else if (!stationLookup.station) {
      hasError = true;
      messages.push(
        rawStation
          ? `Stase "${rawStation}" tidak ditemukan pada ${config.shortName} (hanya Stase 1–${activeStations.length}).`
          : 'Kolom Stase kosong.'
      );
    }

    if (!examinerName) {
      hasError = true;
      messages.push('Nama Penguji wajib diisi.');
    }

    if (rawPin && rawPin.length < 4) {
      hasWarning = true;
      messages.push('PIN kurang dari 4 digit akan diabaikan (gunakan 4–6 digit).');
    }

    // Match group for (examDate, sessionNumber, groupName)
    let matchedGroup: Group | undefined;
    if (examDate && sessionNumber) {
      if (groupName) {
        const targetNorm = normalizeGroupNameForMatch(groupName);
        matchedGroup = prodiGroups.find(
          (g) =>
            matchesExamSchedule(g, examDate, sessionNumber) &&
            normalizeGroupNameForMatch(g.name) === targetNorm
        );
        if (!matchedGroup) {
          hasWarning = true;
          messages.push(
            `Kelompok "${groupName}" belum ada pada ${formatIndonesianDate(examDate)} Sesi ${sessionNumber} (akun & jadwal jaga tetap disimpan).`
          );
        }
      } else {
        const sessionGroups = prodiGroups.filter((g) =>
          matchesExamSchedule(g, examDate, sessionNumber)
        );
        if (sessionGroups.length > 0) {
          matchedGroup = sessionGroups[0];
          hasWarning = true;
          messages.push(
            `Kolom Kelompok kosong — akan diterapkan ke semua ${sessionGroups.length} kelompok pada Sesi ${sessionNumber}.`
          );
        } else {
          hasWarning = true;
          messages.push(
            'Kolom Kelompok kosong & belum ada kelompok peserta pada jadwal tersebut (jadwal jaga tetap disimpan).'
          );
        }
      }
    }

    // Match existing examiner account
    const matchedExaminer =
      (rawUsername
        ? examiners.find(
            (e) => e.username.toLowerCase() === rawUsername.toLowerCase()
          )
        : undefined) ||
      (examinerName
        ? examiners.find(
            (e) => e.name.trim().toLowerCase() === examinerName.toLowerCase()
          )
        : undefined);

    const accountAction: 'existing' | 'new' = matchedExaminer ? 'existing' : 'new';
    const previewUsername = matchedExaminer
      ? matchedExaminer.username
      : rawUsername || (examinerName ? slugifyUsernamePreview(examinerName) : '');

    if (!hasError && examinerName) {
      if (matchedExaminer) {
        seenExistingExaminers.add(matchedExaminer.id);
      } else {
        seenNewExaminers.add(previewUsername.toLowerCase() || examinerName.toLowerCase());
      }
    }

    // Duplicate slot collision check within uploaded file
    if (!hasError && examDate && sessionNumber && stationLookup.station) {
      const slotKey = `${examDate}|${sessionNumber}|${normalizeGroupNameForMatch(groupName || '__ALL__')}|${stationLookup.station.id}`;
      const prevIdx = seenSlotMap.get(slotKey);
      if (prevIdx !== undefined) {
        const prevRow = validatedRows[prevIdx];
        if (prevRow.status === 'valid') prevRow.status = 'warning';
        prevRow.messages.push(
          `Duplikat slot dengan baris #${i + 1} (akan ditimpa oleh baris lebih bawah).`
        );
      }
      seenSlotMap.set(slotKey, validatedRows.length);
    }

    const status: 'valid' | 'warning' | 'error' = hasError
      ? 'error'
      : hasWarning
        ? 'warning'
        : 'valid';

    if (messages.length === 0) {
      messages.push(
        accountAction === 'existing'
          ? 'Siap diplot (akun penguji sudah terdaftar).'
          : 'Siap diplot (akun penguji baru akan dibuat otomatis).'
      );
    }

    validatedRows.push({
      rowNumber: i + 1,
      examDate,
      rawDate,
      sessionNumber,
      rawSession,
      groupName,
      matchedGroupId: matchedGroup?.id,
      matchedGroupName: matchedGroup?.name,
      stationId: stationLookup.station?.id,
      stationOrder: stationLookup.station?.order,
      stationName: stationLookup.station?.name,
      rawStation,
      examinerName,
      username: previewUsername,
      pin: rawPin,
      existingExaminerId: matchedExaminer?.id,
      accountAction,
      status,
      messages,
    });
  }

  const validCount = validatedRows.filter((r) => r.status === 'valid').length;
  const warningCount = validatedRows.filter((r) => r.status === 'warning').length;
  const errorCount = validatedRows.filter((r) => r.status === 'error').length;
  const matchedGroupsCount = validatedRows.filter(
    (r) => r.status !== 'error' && Boolean(r.matchedGroupId)
  ).length;

  return {
    fileName: file.name,
    rows: validatedRows,
    summary: {
      total: validatedRows.length,
      validCount,
      warningCount,
      errorCount,
      importableCount: validCount + warningCount,
      newExaminersCount: seenNewExaminers.size,
      existingExaminersCount: seenExistingExaminers.size,
      matchedGroupsCount,
    },
  };
}
