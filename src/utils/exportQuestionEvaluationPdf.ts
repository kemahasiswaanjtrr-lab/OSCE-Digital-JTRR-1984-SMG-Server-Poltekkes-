import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import { ProdiConfig, ProdiId } from '../types/osce';
import {
  formatIndonesianDate,
  formatMultiExamDatesFilenamePart,
  formatMultiExamDatesLabel,
  formatMultiSessionsFilenamePart,
  formatMultiSessionsLabel,
  getNblMethodShortLabel,
  normalizeExamDatesList,
  normalizeNblMethod,
  normalizeSessionsList,
} from './osceHelpers';
import {
  QuestionDifficultyCategory,
  QuestionEvaluationRow,
  QuestionFeedbackEntry,
} from './exportQuestionEvaluationExcel';

export interface ExportQuestionEvaluationPdfParams {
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

function formatPdfDifficulty(cat: QuestionDifficultyCategory): string {
  switch (cat) {
    case 'MUDAH':
      return 'Mudah (>= 80)';
    case 'SEDANG':
      return 'Sedang (65 - 79,9)';
    case 'SUKAR':
      return 'Sukar (< 65)';
    default:
      return 'Belum Ada Nilai';
  }
}

export function exportQuestionEvaluationPdf(params: ExportQuestionEvaluationPdfParams): string {
  const { prodiId, config, rows, examDateFilter, examDatesFilter, sessionFilter, sessionsFilter } =
    params;

  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth();
  const pageHeight = doc.internal.pageSize.getHeight();
  const marginX = 12;

  const selectedDates = normalizeExamDatesList(
    examDatesFilter && examDatesFilter.length > 0
      ? examDatesFilter
      : examDateFilter
        ? [examDateFilter]
        : []
  );
  const selectedSessions = normalizeSessionsList(
    sessionsFilter && sessionsFilter.length > 0
      ? sessionsFilter
      : typeof sessionFilter === 'number' && sessionFilter >= 1
        ? [sessionFilter]
        : []
  );

  const scopeDateText = formatMultiExamDatesLabel(selectedDates, 5);
  const scopeSessText = formatMultiSessionsLabel(selectedSessions);

  const printedAt = new Date().toLocaleString('id-ID', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const totalUsedQuestions = rows.length;
  const totalTested = rows.reduce((s, r) => s + r.testedStudentCount, 0);
  const easyCount = rows.filter((r) => r.difficulty === 'MUDAH').length;
  const mediumCount = rows.filter((r) => r.difficulty === 'SEDANG').length;
  const hardCount = rows.filter((r) => r.difficulty === 'SUKAR').length;
  const allFeedbacks: Array<
    QuestionFeedbackEntry & { rowExamTitle: string; rowProdiName: string; rowCode: string }
  > = rows
    .flatMap((r) =>
      r.feedbacks.map((fb) => ({
        ...fb,
        rowExamTitle: fb.questionTitle || r.examTitle,
        rowProdiName: fb.prodiName || r.prodiName || config.name,
        rowCode: fb.questionCode || fb.variantLabel || r.questionCode,
      }))
    )
    .sort((a, b) => a.stationOrder - b.stationOrder || (a.updatedAt < b.updatedAt ? 1 : -1));

  const activeNblMethod = normalizeNblMethod(rows[0]?.nblMethod ?? config.nblMethod);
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

  // Header Banner
  doc.setFillColor(15, 118, 110); // teal-700
  doc.rect(marginX, 10, pageWidth - marginX * 2, 15, 'F');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(11.5);
  doc.setTextColor(255, 255, 255);
  doc.text(
    `LAPORAN HASIL EVALUASI SOAL OSCE — ${config.shortName.toUpperCase()}`,
    marginX + 4,
    16.2
  );
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.1);
  doc.text(
    `Tanggal: ${scopeDateText}  |  Sesi: ${scopeSessText}  |  Metode NBL: ${getNblMethodShortLabel(activeNblMethod)}  |  NBL Total (${config.stations.length} Stase): ${totalNbl.toFixed(2)}`,
    marginX + 4,
    21.8
  );

  // Metadata Row
  doc.setTextColor(30, 41, 59);
  doc.setFontSize(8.1);
  doc.setFont('helvetica', 'bold');
  doc.text(`Program Studi: ${config.name}   |   Sesi: ${scopeSessText}`, marginX, 29.8);
  doc.setFont('helvetica', 'normal');
  doc.text(`Dicetak: ${printedAt}`, pageWidth - marginX, 29.8, { align: 'right' });

  // KPI Summary Strip
  doc.setFillColor(248, 250, 252);
  doc.setDrawColor(203, 213, 225);
  doc.rect(marginX, 32, pageWidth - marginX * 2, 8.5, 'FD');
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8);
  doc.setTextColor(15, 23, 42);
  doc.text(
    `Soal Diujikan: ${totalUsedQuestions}   |   Total Penilaian: ${totalTested}   |   Mudah: ${easyCount}   |   Sedang: ${mediumCount}   |   Sukar: ${hardCount}   |   Total Catatan & Saran Penguji: ${allFeedbacks.length}`,
    marginX + 3,
    37.5
  );

  // Section 1: Rekap Identitas Soal, Penguji & Statistik Kelulusan
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 118, 110);
  doc.text(
    `1. Rekap Identitas Soal Terpakai, Penguji Bertugas, dan Statistik Kelulusan (${scopeDateText})`,
    marginX,
    46
  );

  const analysisHead = [
    'No',
    'Prodi & Stase',
    'Cut-off\n(NBL)',
    'Kode / Paket & Judul Soal',
    'Penguji Bertugas',
    'Sesi',
    'Mhs Diuji',
    'Rata-Rata',
    'Max / Min',
    'Lulus NBL',
    'Tingkat Kesukaran',
    'Catatan',
  ];

  const analysisBody = rows.map((row, idx) => {
    const sessionsText =
      row.sessions.length > 0 ? row.sessions.map((s) => `Sesi ${s}`).join(', ') : scopeSessText;
    const examinersText =
      row.examinerNames.length > 0 ? row.examinerNames.join('\n') : '-';
    const cutoff = row.cutoffScore ?? config.passingGrade;

    return [
      String(idx + 1),
      `${row.prodiName || config.shortName}\nStase ${row.stationOrder}: ${row.stationName}`,
      cutoff.toFixed(2),
      `[${row.questionCode || row.variantLabel}]\n${row.examTitle || '-'}`,
      examinersText,
      sessionsText,
      row.testedStudentCount > 0 ? `${row.testedStudentCount} mhs` : '0',
      row.averageScore !== null
        ? row.averageScore.toLocaleString('id-ID', {
            minimumFractionDigits: 1,
            maximumFractionDigits: 1,
          })
        : '-',
      row.highestScore !== null && row.lowestScore !== null
        ? `Max: ${row.highestScore}\nMin: ${row.lowestScore}`
        : '-',
      row.passRatePct !== null
        ? `${row.passRatePct}%\n(${row.passedCount}/${row.testedStudentCount})`
        : '-',
      formatPdfDifficulty(row.difficulty),
      String(row.feedbacks.length),
    ];
  });

  autoTable(doc, {
    startY: 49,
    margin: { left: marginX, right: marginX, bottom: 18 },
    head: [analysisHead],
    body: analysisBody,
    theme: 'grid',
    styles: {
      font: 'helvetica',
      fontSize: 7.3,
      cellPadding: 1.9,
      textColor: [15, 23, 42],
      lineColor: [203, 213, 225],
      lineWidth: 0.2,
      valign: 'top',
      overflow: 'linebreak',
    },
    headStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontStyle: 'bold',
      halign: 'center',
      fontSize: 7.3,
    },
    columnStyles: {
      0: { halign: 'center', cellWidth: 8 },
      1: { cellWidth: 34 },
      2: { halign: 'center', cellWidth: 16, fontStyle: 'bold', textColor: [180, 83, 9] },
      3: { cellWidth: 52 },
      4: { cellWidth: 38 },
      5: { halign: 'center', cellWidth: 17 },
      6: { halign: 'center', cellWidth: 15 },
      7: { halign: 'center', cellWidth: 16, fontStyle: 'bold' },
      8: { halign: 'center', cellWidth: 19 },
      9: { halign: 'center', cellWidth: 20 },
      10: { halign: 'center', cellWidth: 25, fontStyle: 'bold' },
      11: { halign: 'center', cellWidth: 13 },
    },
    didParseCell: (hookData) => {
      if (hookData.section !== 'body') return;
      const row = rows[hookData.row.index];
      if (!row) return;
      if (hookData.column.index === 10) {
        if (row.difficulty === 'MUDAH') {
          hookData.cell.styles.textColor = [5, 150, 105];
        } else if (row.difficulty === 'SEDANG') {
          hookData.cell.styles.textColor = [180, 83, 9];
        } else if (row.difficulty === 'SUKAR') {
          hookData.cell.styles.textColor = [220, 38, 38];
        } else {
          hookData.cell.styles.textColor = [100, 116, 139];
        }
      }
    },
  });

  // Section 2: Seluruh Catatan, Saran Perbaikan & Masukan Kualitatif Penguji (UTUH TANPA TERPOTONG)
  let nextY =
    ((doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY ?? 120) + 9;
  if (nextY > pageHeight - 36) {
    doc.addPage();
    nextY = 16;
  }

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 118, 110);
  doc.text(
    `2. Seluruh Catatan, Saran Perbaikan & Masukan Kualitatif Dosen Penguji (${allFeedbacks.length} masukan — ditampilkan utuh)`,
    marginX,
    nextY
  );

  if (allFeedbacks.length === 0) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(8.2);
    doc.setTextColor(100, 116, 139);
    doc.text(
      `Belum terdapat catatan atau saran perbaikan soal dari dosen penguji pada tanggal ${scopeDateText}.`,
      marginX,
      nextY + 6
    );
    nextY += 12;
  } else {
    const feedbackHead = [
      'No',
      'Stase, Prodi & Kode Soal',
      'Judul Soal',
      'Sesi & Penguji',
      'Peserta Terkait',
      'Catatan, Saran Perbaikan & Masukan Kualitatif Penguji (Utuh)',
    ];

    const feedbackBody = allFeedbacks.map((fb, idx) => {
      const sesiStr = fb.sessionNumber ? `Sesi ${fb.sessionNumber}` : 'Sesi -';
      const studentStr =
        fb.studentName || fb.studentNim
          ? `${fb.studentName || '-'}\n(${fb.studentNim || '-'})`
          : 'Evaluasi Umum Soal';
      const fullQualitative = fb.notes
        ? `${fb.feedback}\n\n[Catatan Penilaian Tambahan]: ${fb.notes}`
        : fb.feedback;

      return [
        String(idx + 1),
        `Stase ${fb.stationOrder}: ${fb.stationName}\n${fb.rowProdiName}\nKode/Paket: ${fb.rowCode}`,
        fb.rowExamTitle || '-',
        `${fb.examinerName || 'Dosen Penguji'}\n${sesiStr}${fb.examDate ? ` · ${formatIndonesianDate(fb.examDate)}` : ''}`,
        studentStr,
        fullQualitative,
      ];
    });

    autoTable(doc, {
      startY: nextY + 3,
      margin: { left: marginX, right: marginX, bottom: 18 },
      head: [feedbackHead],
      body: feedbackBody,
      theme: 'grid',
      styles: {
        font: 'helvetica',
        fontSize: 7.6,
        cellPadding: 2.2,
        textColor: [15, 23, 42],
        lineColor: [203, 213, 225],
        lineWidth: 0.2,
        valign: 'top',
        overflow: 'linebreak',
      },
      headStyles: {
        fillColor: [241, 245, 249],
        textColor: [15, 23, 42],
        fontStyle: 'bold',
        halign: 'center',
        fontSize: 7.5,
      },
      columnStyles: {
        0: { halign: 'center', cellWidth: 8 },
        1: { cellWidth: 42 },
        2: { cellWidth: 42 },
        3: { cellWidth: 38 },
        4: { cellWidth: 32 },
        5: { cellWidth: 111 },
      },
    });

    nextY =
      ((doc as unknown as { lastAutoTable?: { finalY?: number } }).lastAutoTable?.finalY ?? 120) + 6;
  }

  // Signature block
  if (nextY + 26 > pageHeight - 12) {
    doc.addPage();
    nextY = 18;
  }
  const signX = pageWidth - marginX - 60;
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.4);
  doc.setTextColor(51, 65, 85);
  doc.text(`Semarang, ${scopeDateText}`, signX, nextY + 4);
  doc.setFont('helvetica', 'bold');
  doc.text('Koordinator OSCE Center (KOC),', signX, nextY + 8.5);
  doc.line(signX, nextY + 22, signX + 54, nextY + 22);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.text('NIP / Tanda Tangan', signX, nextY + 26);

  // Page numbering footer
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.5);
    doc.setTextColor(100, 116, 139);
    doc.text(
      `Laporan Hasil Evaluasi Soal OSCE | ${config.shortName} | Tanggal Ujian: ${scopeDateText} (${scopeSessText})`,
      marginX,
      pageHeight - 7
    );
    doc.text(`Halaman ${p} dari ${totalPages}`, pageWidth - marginX, pageHeight - 7, {
      align: 'right',
    });
  }

  const datePart = sanitizePart(formatMultiExamDatesFilenamePart(selectedDates));
  const prodiPart = prodiId === 'trp' ? 'TRP' : 'Radiologi';
  const sessPart = formatMultiSessionsFilenamePart(selectedSessions);

  const filename = `Laporan_Evaluasi_Soal_OSCE_${datePart}_${prodiPart}${sessPart}.pdf`;
  doc.save(filename);
  return filename;
}
