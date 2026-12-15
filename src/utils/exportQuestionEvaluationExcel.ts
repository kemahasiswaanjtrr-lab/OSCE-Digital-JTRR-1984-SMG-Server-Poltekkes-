import * as XLSX from 'xlsx';
import { NblMethod, ProdiConfig, ProdiId } from '../types/osce';
import {
  formatIndonesianDate,
  formatMultiExamDatesFilenamePart,
  formatMultiExamDatesLabel,
  formatMultiSessionsFilenamePart,
  formatMultiSessionsLabel,
  getNblMethodLabel,
  normalizeExamDatesList,
  normalizeNblMethod,
  normalizeSessionsList,
} from './osceHelpers';

export type QuestionDifficultyCategory = 'MUDAH' | 'SEDANG' | 'SUKAR' | 'BELUM_ADA_NILAI';

export interface QuestionFeedbackEntry {
  scoreId: string;
  evaluationId?: string;
  questionId: string;
  prodiName?: string;
  stationOrder: number;
  stationName: string;
  questionCode?: string;
  variantLabel: string;
  questionTitle?: string;
  examinerName: string;
  studentNim: string;
  studentName: string;
  examDate: string;
  sessionNumber: number;
  feedback: string;
  notes: string;
  updatedAt: string;
  isStandalone?: boolean;
}

export interface QuestionEvaluationRow {
  questionId: string;
  prodiName: string;
  stationId: string;
  stationOrder: number;
  stationName: string;
  questionCode: string;
  variantLabel: string;
  examTitle: string;
  examinerNames: string[];
  isActiveInStation: boolean;
  usageStatus: 'SUDAH_DIPAKAI' | 'BELUM_DIPAKAI';
  usedReason?: string;
  examDates: string[]; // ISO dates
  sessions: number[];
  cutoffScore?: number;
  nblMethod?: NblMethod;
  nblSourceNote?: string;
  testedStudentCount: number;
  passedCount: number;
  passRatePct: number | null;
  averageScore: number | null;
  highestScore: number | null;
  lowestScore: number | null;
  difficulty: QuestionDifficultyCategory;
  feedbacks: QuestionFeedbackEntry[];
}

export interface ExportQuestionEvaluationParams {
  prodiId: ProdiId;
  config: ProdiConfig;
  rows: QuestionEvaluationRow[];
  examDateFilter?: string;
  examDatesFilter?: string[];
  sessionFilter?: number;
  sessionsFilter?: number[];
}

const sanitizePart = (raw: string): string =>
  String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);

export function formatDifficultyLabel(cat: QuestionDifficultyCategory): string {
  switch (cat) {
    case 'MUDAH':
      return 'Mudah (≥ 80)';
    case 'SEDANG':
      return 'Sedang (65 – 79,9)';
    case 'SUKAR':
      return 'Sukar / Sulit (< 65)';
    default:
      return 'Belum Ada Nilai';
  }
}

function resolveEvaluationScope(params: ExportQuestionEvaluationParams) {
  const dates = normalizeExamDatesList(
    params.examDatesFilter && params.examDatesFilter.length > 0
      ? params.examDatesFilter
      : params.examDateFilter
        ? [params.examDateFilter]
        : []
  );
  const sessions = normalizeSessionsList(
    params.sessionsFilter && params.sessionsFilter.length > 0
      ? params.sessionsFilter
      : typeof params.sessionFilter === 'number' && params.sessionFilter >= 1
        ? [params.sessionFilter]
        : []
  );
  return {
    dates,
    sessions,
    scopeDateText: formatMultiExamDatesLabel(dates, 10),
    scopeSessText: formatMultiSessionsLabel(sessions),
    dateFilePart: sanitizePart(formatMultiExamDatesFilenamePart(dates)),
    sessFilePart: formatMultiSessionsFilenamePart(sessions),
  };
}

function buildEvaluationFileBase(params: ExportQuestionEvaluationParams): string {
  const scope = resolveEvaluationScope(params);
  const prodiPart = params.prodiId === 'trp' ? 'TRP' : 'Radiologi';
  return `Laporan_Evaluasi_Soal_OSCE_${scope.dateFilePart}_${prodiPart}${scope.sessFilePart}`;
}

function formatFullFeedbackBlock(feedbacks: QuestionFeedbackEntry[]): string {
  if (!feedbacks.length) return 'Belum ada catatan/masukan penguji pada tanggal & sesi terpilih.';
  return feedbacks
    .map((fb, idx) => {
      const dateText = fb.examDate ? formatIndonesianDate(fb.examDate) : '-';
      const sesiText = fb.sessionNumber ? `Sesi ${fb.sessionNumber}` : 'Sesi -';
      const studentMeta =
        fb.studentName || fb.studentNim
          ? ` | Peserta: ${fb.studentName || '-'} (${fb.studentNim || '-'})`
          : '';
      const extraNote = fb.notes ? ` [Catatan Tambahan: ${fb.notes}]` : '';
      return `${idx + 1}. [${fb.examinerName || 'Dosen Penguji'} · ${dateText} · ${sesiText}${studentMeta}] ${fb.feedback}${extraNote}`;
    })
    .join('\n');
}

export function exportQuestionEvaluationExcel(params: ExportQuestionEvaluationParams): string {
  const { config, rows } = params;
  const { scopeDateText, scopeSessText } = resolveEvaluationScope(params);
  const activeMethod = normalizeNblMethod(rows[0]?.nblMethod ?? config.nblMethod);
  const stationCutoffMap = new Map<string, number>();
  for (const r of rows) {
    if (typeof r.cutoffScore === 'number' && !stationCutoffMap.has(r.stationId)) {
      stationCutoffMap.set(r.stationId, r.cutoffScore);
    }
  }
  const totalNbl =
    Math.round(
      config.stations.reduce(
        (sum, st) => sum + (stationCutoffMap.get(st.id) ?? config.passingGrade ?? 75),
        0
      ) * 100
    ) / 100;

  // =========================================================================
  // SHEET 1: Ringkasan Evaluasi Soal Terpakai Pada Tanggal Terpilih
  // =========================================================================
  const summaryHeaders = [
    'No',
    'Program Studi',
    'Stase',
    'Nama Stase',
    'Cut-off Score (NBL)',
    'Kode / Paket Soal',
    'Judul Soal / Pemeriksaan',
    'Dosen Penguji Bertugas',
    'Tanggal Ujian',
    'Sesi',
    'Mahasiswa Diuji',
    'Lulus NBL',
    '% Kelulusan',
    'Rata-Rata Nilai',
    'Nilai Tertinggi',
    'Nilai Terendah',
    'Tingkat Kesukaran',
    'Jumlah Masukan Penguji',
    'Seluruh Catatan & Saran Perbaikan Penguji (Utuh)',
  ];

  const summaryRows: Array<Array<string | number>> = [
    [
      `LAPORAN HASIL EVALUASI SOAL OSCE — ${config.name.toUpperCase()} — TANGGAL ${scopeDateText.toUpperCase()} (${scopeSessText.toUpperCase()})`,
    ],
    [
      `Tanggal Ujian: ${scopeDateText} | Sesi: ${scopeSessText} | Metode NBL: ${getNblMethodLabel(activeMethod)} | NBL Total (${config.stations.length} Stase): ${totalNbl.toFixed(2)} | Hanya Soal Terpakai pada Tanggal & Sesi Terpilih | Dicetak: ${new Date().toLocaleString('id-ID')}`,
    ],
    [],
    summaryHeaders,
  ];

  rows.forEach((row, idx) => {
    const datesText =
      row.examDates.length > 0
        ? row.examDates.map((d) => formatIndonesianDate(d)).join(', ')
        : scopeDateText;
    const sessionsText =
      row.sessions.length > 0 ? row.sessions.map((s) => `Sesi ${s}`).join(', ') : scopeSessText;
    const examinersText = row.examinerNames.length > 0 ? row.examinerNames.join(', ') : '-';
    const cutoff = row.cutoffScore ?? config.passingGrade;

    summaryRows.push([
      idx + 1,
      row.prodiName || config.name,
      `Stase ${row.stationOrder}`,
      row.stationName,
      Number(cutoff.toFixed(2)),
      row.questionCode || row.variantLabel,
      row.examTitle,
      examinersText,
      datesText,
      sessionsText,
      row.testedStudentCount,
      row.testedStudentCount > 0 ? `${row.passedCount}/${row.testedStudentCount}` : '-',
      row.passRatePct !== null ? `${row.passRatePct}%` : '-',
      row.averageScore !== null ? row.averageScore : '-',
      row.highestScore !== null ? row.highestScore : '-',
      row.lowestScore !== null ? row.lowestScore : '-',
      formatDifficultyLabel(row.difficulty),
      row.feedbacks.length,
      formatFullFeedbackBlock(row.feedbacks),
    ]);
  });

  // =========================================================================
  // SHEET 2: Rincian Lengkap Seluruh Catatan & Saran Perbaikan Per Penguji/Sesi
  // =========================================================================
  const feedbackHeaders = [
    'No',
    'Program Studi',
    'Stase',
    'Kode / Paket Soal',
    'Judul Soal',
    'Tanggal Ujian',
    'Sesi',
    'Nama Dosen Penguji',
    'NIM Mahasiswa',
    'Nama Mahasiswa',
    'Catatan, Saran Perbaikan & Masukan Kualitatif Penguji (Utuh)',
    'Catatan Penilaian Tambahan',
    'Waktu Input / Update',
  ];

  const feedbackRows: Array<Array<string | number>> = [
    [
      `RINCIAN CATATAN & SARAN PERBAIKAN SOAL DARI DOSEN PENGUJI — ${config.name.toUpperCase()} — TANGGAL ${scopeDateText.toUpperCase()}`,
    ],
    [`Filter: Tanggal ${scopeDateText} | ${scopeSessText}`],
    [],
    feedbackHeaders,
  ];

  let fbIndex = 1;
  for (const row of rows) {
    for (const fb of row.feedbacks) {
      feedbackRows.push([
        fbIndex++,
        fb.prodiName || row.prodiName || config.name,
        `Stase ${fb.stationOrder} - ${fb.stationName}`,
        fb.questionCode || fb.variantLabel || row.questionCode,
        fb.questionTitle || row.examTitle,
        fb.examDate ? formatIndonesianDate(fb.examDate) : scopeDateText,
        fb.sessionNumber ? `Sesi ${fb.sessionNumber}` : '-',
        fb.examinerName || '-',
        fb.studentNim || '-',
        fb.studentName || '-',
        fb.feedback || '-',
        fb.notes || '-',
        fb.updatedAt ? new Date(fb.updatedAt).toLocaleString('id-ID') : '-',
      ]);
    }
  }

  const wb = XLSX.utils.book_new();

  const wsSummary = XLSX.utils.aoa_to_sheet(summaryRows);
  wsSummary['!cols'] = [
    { wch: 5 },
    { wch: 24 },
    { wch: 10 },
    { wch: 24 },
    { wch: 18 },
    { wch: 18 },
    { wch: 36 },
    { wch: 30 },
    { wch: 18 },
    { wch: 14 },
    { wch: 14 },
    { wch: 13 },
    { wch: 13 },
    { wch: 15 },
    { wch: 14 },
    { wch: 14 },
    { wch: 20 },
    { wch: 16 },
    { wch: 68 },
  ];
  XLSX.utils.book_append_sheet(wb, wsSummary, 'Evaluasi Soal Terpakai');

  const wsFeedback = XLSX.utils.aoa_to_sheet(feedbackRows);
  wsFeedback['!cols'] = [
    { wch: 5 },
    { wch: 24 },
    { wch: 26 },
    { wch: 16 },
    { wch: 34 },
    { wch: 18 },
    { wch: 10 },
    { wch: 26 },
    { wch: 16 },
    { wch: 24 },
    { wch: 64 },
    { wch: 36 },
    { wch: 20 },
  ];
  XLSX.utils.book_append_sheet(wb, wsFeedback, 'Catatan Penguji (Utuh)');

  const filename = `${buildEvaluationFileBase(params)}.xlsx`;
  XLSX.writeFile(wb, filename);
  return filename;
}

function escapeCsvCell(val: string | number): string {
  const s = String(val ?? '');
  if (/[",\r\n;]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function exportQuestionEvaluationCsv(params: ExportQuestionEvaluationParams): string {
  const { config, rows } = params;
  const { scopeDateText, scopeSessText } = resolveEvaluationScope(params);
  const activeMethod = normalizeNblMethod(rows[0]?.nblMethod ?? config.nblMethod);
  const stationCutoffMap = new Map<string, number>();
  for (const r of rows) {
    if (typeof r.cutoffScore === 'number' && !stationCutoffMap.has(r.stationId)) {
      stationCutoffMap.set(r.stationId, r.cutoffScore);
    }
  }
  const totalNbl =
    Math.round(
      config.stations.reduce(
        (sum, st) => sum + (stationCutoffMap.get(st.id) ?? config.passingGrade ?? 75),
        0
      ) * 100
    ) / 100;

  const headers = [
    'No',
    'Program Studi',
    'Stase',
    'Nama Stase',
    'Cut-off Score (NBL)',
    'Kode / Paket Soal',
    'Judul Soal',
    'Dosen Penguji Bertugas',
    'Tanggal Ujian',
    'Sesi',
    'Mahasiswa Diuji',
    'Lulus NBL',
    '% Kelulusan',
    'Rata-Rata Nilai',
    'Nilai Tertinggi',
    'Nilai Terendah',
    'Tingkat Kesukaran',
    'Jumlah Masukan Penguji',
    'Penguji Pemberi Masukan',
    'Sesi Masukan',
    'Mahasiswa Terkait',
    'Catatan & Saran Perbaikan Penguji (Utuh)',
    'Catatan Penilaian Tambahan',
  ];

  const lines: string[] = [
    escapeCsvCell(
      `LAPORAN HASIL EVALUASI SOAL OSCE — ${config.name.toUpperCase()} — TANGGAL ${scopeDateText.toUpperCase()} (${scopeSessText.toUpperCase()})`
    ),
    escapeCsvCell(
      `Tanggal Ujian: ${scopeDateText} | Sesi: ${scopeSessText} | Metode NBL: ${getNblMethodLabel(activeMethod)} | NBL Total (${config.stations.length} Stase): ${totalNbl.toFixed(2)} | Hanya Soal Terpakai pada Tanggal & Sesi Terpilih`
    ),
    '',
    headers.map(escapeCsvCell).join(','),
  ];

  let rowNum = 1;
  for (const row of rows) {
    const datesText =
      row.examDates.length > 0
        ? row.examDates.map((d) => formatIndonesianDate(d)).join(', ')
        : scopeDateText;
    const sessionsText =
      row.sessions.length > 0 ? row.sessions.map((s) => `Sesi ${s}`).join(', ') : scopeSessText;
    const examinersText = row.examinerNames.length > 0 ? row.examinerNames.join('; ') : '-';
    const cutoff = row.cutoffScore ?? config.passingGrade;
    const baseCols: Array<string | number> = [
      row.prodiName || config.name,
      `Stase ${row.stationOrder}`,
      row.stationName,
      Number(cutoff.toFixed(2)),
      row.questionCode || row.variantLabel,
      row.examTitle,
      examinersText,
      datesText,
      sessionsText,
      row.testedStudentCount,
      row.testedStudentCount > 0 ? `${row.passedCount}/${row.testedStudentCount}` : '-',
      row.passRatePct !== null ? `${row.passRatePct}%` : '-',
      row.averageScore !== null ? row.averageScore : '-',
      row.highestScore !== null ? row.highestScore : '-',
      row.lowestScore !== null ? row.lowestScore : '-',
      formatDifficultyLabel(row.difficulty),
      row.feedbacks.length,
    ];

    if (row.feedbacks.length === 0) {
      lines.push(
        [
          rowNum++,
          ...baseCols,
          '-',
          '-',
          '-',
          'Belum ada catatan/masukan penguji pada tanggal ini.',
          '-',
        ]
          .map(escapeCsvCell)
          .join(',')
      );
    } else {
      for (const fb of row.feedbacks) {
        const stuText =
          fb.studentName || fb.studentNim
            ? `${fb.studentName || '-'} (${fb.studentNim || '-'})`
            : '-';
        lines.push(
          [
            rowNum++,
            ...baseCols,
            fb.examinerName || '-',
            fb.sessionNumber ? `Sesi ${fb.sessionNumber}` : '-',
            stuText,
            fb.feedback || '-',
            fb.notes || '-',
          ]
            .map(escapeCsvCell)
            .join(',')
        );
      }
    }
  }

  const csvContent = '\uFEFF' + lines.join('\r\n');
  const filename = `${buildEvaluationFileBase(params)}.csv`;
  const blob = new Blob([csvContent], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return filename;
}
