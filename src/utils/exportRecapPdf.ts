import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import {
  ASSESSMENT_ASPECTS,
  Group,
  NblMethod,
  ProdiConfig,
  ScoreRecord,
  StationNblInfo,
  StudentRecapSummary,
} from '../types/osce';
import {
  RotationSlot,
  buildRotationSequence,
  compareGroupsChronologically,
  computeAllStationsNbl,
  computeTotalNbl,
  formatIndonesianDate,
  formatMultiExamDatesFilenamePart,
  formatMultiExamDatesLabel,
  formatMultiSessionsFilenamePart,
  formatMultiSessionsLabel,
  getAttendanceShortLabel,
  getItemExamDate,
  getItemSessionNumber,
  getNblMethodShortLabel,
  getStandardChecklistScore,
  isStudentAbsent,
  isValidIsoDate,
  normalizeActiveAspects,
  normalizeExamDatesList,
  normalizeNblMethod,
  normalizeSessionsList,
} from './osceHelpers';

export interface ExportRecapPdfOptions {
  config: ProdiConfig;
  recaps: StudentRecapSummary[];
  groups: Group[];
  selectedGroupId: string;
  daySessionLabel: string;
  examDateFilter?: string;
  examDatesFilter?: string[];
  sessionFilter?: number;
  sessionsFilter?: number[];
  stationNblMap?: Record<string, StationNblInfo>;
  nblMethod?: NblMethod;
}

interface SessionBucket {
  key: string;
  examDate: string;
  sessionNumber: number;
  dateLabel: string;
  sessionLabel: string;
  recaps: StudentRecapSummary[];
}

interface ExecutiveRowStats {
  key: string;
  label: string;
  registered: number;
  present: number;
  absent: number;
  remedial: number;
  kompeten: number;
  tidakKompeten: number;
  inProcess: number;
  passRatePct: number;
}

interface ExaminerStationLoad {
  stationId: string;
  stationOrder: number;
  stationName: string;
  studentIds: Set<string>;
}

interface ExaminerDayLoad {
  examinerKey: string;
  examinerName: string;
  stations: Map<string, ExaminerStationLoad>;
  totalStudentIds: Set<string>;
}

interface ExaminerDayBucket {
  examDate: string;
  dateLabel: string;
  examiners: ExaminerDayLoad[];
}

interface PdfReportMetadata {
  prodiLabel: string;
  dateLabel: string;
  sessionLabel: string;
  packageLabel: string;
  groupLabel: string;
  ruleLabel: string;
  printedAtDate: string;
  printedAtDateTime: string;
}

function truncateText(text: string, maxLen: number): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 3)).trim()}...`;
}

function sanitizeFilenamePart(raw: string): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
}

function isRemedialParticipant(rec: StudentRecapSummary): boolean {
  const combined = `${rec.student.kelas || ''} ${rec.groupName || ''} ${rec.student.daySession || ''}`;
  return /\b(remidi|remedial|mengulang)\b/i.test(combined);
}

function getLastTableFinalY(doc: jsPDF, fallbackY: number): number {
  const internal = doc as unknown as { lastAutoTable?: { finalY?: number } };
  return typeof internal.lastAutoTable?.finalY === 'number'
    ? internal.lastAutoTable.finalY
    : fallbackY;
}

function drawOfficialKopHeader(params: {
  doc: jsPDF;
  meta: PdfReportMetadata;
  marginX: number;
  pageWidth: number;
  sectionTag?: string;
  includeMetadataBox: boolean;
}): number {
  const { doc, meta, marginX, pageWidth, sectionTag, includeMetadataBox } = params;
  const contentWidth = pageWidth - marginX * 2;
  const centerX = pageWidth / 2;

  // Institutional Top Banner Accent
  doc.setFillColor(15, 118, 110); // Teal-700
  doc.rect(marginX, 9, contentWidth, 1.6, 'F');

  // Official Kop (Poltekkes Kemenkes Semarang)
  doc.setTextColor(15, 23, 42);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.5);
  doc.text('KEMENTERIAN KESEHATAN REPUBLIK INDONESIA', centerX, 14.5, { align: 'center' });

  doc.setFontSize(10.5);
  doc.setTextColor(15, 118, 110);
  doc.text('POLITEKNIK KESEHATAN KEMENKES SEMARANG', centerX, 19, { align: 'center' });

  doc.setFontSize(9);
  doc.setTextColor(15, 23, 42);
  doc.text('JURUSAN TEKNIK RADIODIAGNOSTIK DAN RADIOTERAPI', centerX, 23.2, { align: 'center' });

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.5);
  doc.setTextColor(71, 85, 105);
  doc.text(
    `${meta.prodiLabel}  |  Jl. Tirto Agung, Pedalangan, Banyumanik, Semarang  |  ROAD (Radiology OSCE Assessment Dashboard)`,
    centerX,
    26.8,
    { align: 'center' }
  );

  // Double institutional divider rule
  doc.setDrawColor(15, 23, 42);
  doc.setLineWidth(0.6);
  doc.line(marginX, 28.8, pageWidth - marginX, 28.8);
  doc.setLineWidth(0.2);
  doc.line(marginX, 29.7, pageWidth - marginX, 29.7);

  // Main Report Title
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(10.5);
  doc.setTextColor(15, 23, 42);
  doc.text(
    truncateText(
      `LAPORAN NILAI MAHASISWA UJIAN OSCE — ${meta.dateLabel.toUpperCase()} (${meta.sessionLabel.toUpperCase()})`,
      115
    ),
    centerX,
    34.8,
    { align: 'center' }
  );

  if (sectionTag) {
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.2);
    doc.setTextColor(15, 118, 110);
    doc.text(sectionTag, centerX, 39, { align: 'center' });
  }

  let cursorY = sectionTag ? 41.5 : 37.5;

  if (includeMetadataBox) {
    const boxHeight = 19.5;
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.25);
    doc.rect(marginX, cursorY, contentWidth, boxHeight, 'FD');

    const leftColX = marginX + 3;
    const leftValX = marginX + 36;
    const rightColX = marginX + contentWidth * 0.52;
    const rightValX = rightColX + 36;

    const row1Y = cursorY + 5;
    const row2Y = cursorY + 10.5;
    const row3Y = cursorY + 16;

    doc.setFontSize(7.6);

    // Row 1
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(51, 65, 85);
    doc.text('Program Studi', leftColX, row1Y);
    doc.text('Hari / Tanggal', rightColX, row1Y);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(15, 23, 42);
    doc.text(`: ${truncateText(meta.prodiLabel, 48)}`, leftValX, row1Y);
    doc.text(`: ${truncateText(meta.dateLabel, 48)}`, rightValX, row1Y);

    // Row 2
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(51, 65, 85);
    doc.text('Sesi / Gelombang', leftColX, row2Y);
    doc.text('Paket Soal Aktif', rightColX, row2Y);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(15, 23, 42);
    doc.text(`: ${truncateText(meta.sessionLabel, 48)}`, leftValX, row2Y);
    doc.text(`: ${truncateText(meta.packageLabel, 48)}`, rightValX, row2Y);

    // Row 3
    doc.setFont('helvetica', 'bold');
    doc.setTextColor(51, 65, 85);
    doc.text('Cakupan Kelompok', leftColX, row3Y);
    doc.text('Ketentuan Lulus', rightColX, row3Y);
    doc.setFont('helvetica', 'normal');
    doc.setTextColor(15, 23, 42);
    doc.text(`: ${truncateText(meta.groupLabel, 46)}`, leftValX, row3Y);
    doc.text(`: ${truncateText(meta.ruleLabel, 56)}`, rightValX, row3Y);

    cursorY += boxHeight + 4;
  } else {
    // Compact single-line context bar for subsequent sections
    const barH = 7;
    doc.setFillColor(248, 250, 252);
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.2);
    doc.rect(marginX, cursorY, contentWidth, barH, 'FD');

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.4);
    doc.setTextColor(30, 41, 59);
    doc.text(
      truncateText(
        `${meta.prodiLabel}  |  Tanggal: ${meta.dateLabel}  |  Sesi: ${meta.sessionLabel}  |  ${meta.ruleLabel}`,
        155
      ),
      marginX + 3,
      cursorY + 4.6
    );
    doc.text(`Dicetak: ${meta.printedAtDateTime}`, pageWidth - marginX - 3, cursorY + 4.6, {
      align: 'right',
    });

    cursorY += barH + 4;
  }

  return cursorY;
}

function drawSectionHeading(doc: jsPDF, marginX: number, y: number, title: string, subtitle?: string): number {
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(9.5);
  doc.setTextColor(15, 118, 110);
  doc.text(title, marginX, y);
  if (subtitle) {
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.6);
    doc.setTextColor(71, 85, 105);
    doc.text(subtitle, marginX, y + 4);
    return y + 7;
  }
  return y + 3.5;
}

function buildStationCellText(
  sc: ScoreRecord | undefined,
  activeAspects: number[],
  scoreValueOverride?: number,
  passedOverride?: boolean
): string {
  if (!sc) return 'Belum\nDinilai';
  const scoreVal = typeof scoreValueOverride === 'number' ? scoreValueOverride : sc.finalScore;
  const passed = typeof passedOverride === 'boolean' ? passedOverride : sc.passedStation;
  const statusText = passed ? 'Lulus' : 'Tidak Lulus';
  const aspectSummary = activeAspects
    .map((aspectId) => `A${aspectId}:${sc.aspectScores?.[aspectId] ?? 0}`)
    .join(' ');
  const aspectWithGlobal = sc.globalRating
    ? `${aspectSummary} | GR:${sc.globalRating}`
    : aspectSummary;
  const examinerLine = `Pgj: ${truncateText(sc.examinerName || '-', 22)}`;

  const rawNotes = sc.notes?.trim() || '';
  const quickTagText =
    !rawNotes && Array.isArray(sc.quickTags) && sc.quickTags.length > 0
      ? sc.quickTags.slice(0, 2).join(', ')
      : '';
  const combinedNote = rawNotes || quickTagText;

  const lines = [
    scoreVal.toFixed(2),
    statusText,
    aspectWithGlobal,
    examinerLine,
  ];
  if (combinedNote) {
    lines.push(`Cat: ${truncateText(combinedNote, 60)}`);
  }
  return lines.join('\n');
}

function buildSessionBuckets(
  recaps: StudentRecapSummary[],
  groupMetaById: Map<string, Group>,
  fallbackDate: string
): SessionBucket[] {
  const bucketMap = new Map<string, SessionBucket>();

  for (const rec of recaps) {
    const grp = groupMetaById.get(rec.student.groupId);
    const examDate =
      getItemExamDate(rec.student, '') ||
      (grp ? getItemExamDate(grp, fallbackDate) : fallbackDate) ||
      '';
    const sessionNumber = grp
      ? getItemSessionNumber(grp, getItemSessionNumber(rec.student, 1))
      : getItemSessionNumber(rec.student, 1);
    const key = `${examDate || 'NODATE'}|${sessionNumber}`;

    const existing = bucketMap.get(key);
    if (existing) {
      existing.recaps.push(rec);
    } else {
      const dateLabel = isValidIsoDate(examDate)
        ? formatIndonesianDate(examDate)
        : 'Jadwal Umum';
      const sessionLabel = `Sesi ${sessionNumber}`;
      bucketMap.set(key, {
        key,
        examDate,
        sessionNumber,
        dateLabel,
        sessionLabel,
        recaps: [rec],
      });
    }
  }

  return Array.from(bucketMap.values())
    .sort((a, b) => {
      if (a.examDate !== b.examDate) {
        if (!a.examDate) return 1;
        if (!b.examDate) return -1;
        return a.examDate.localeCompare(b.examDate);
      }
      return a.sessionNumber - b.sessionNumber;
    })
    .map((bucket) => ({
      ...bucket,
      recaps: [...bucket.recaps].sort((a, b) => {
        const grpA = groupMetaById.get(a.student.groupId);
        const grpB = groupMetaById.get(b.student.groupId);
        if (grpA && grpB) {
          const gCmp = compareGroupsChronologically(grpA, grpB, fallbackDate);
          if (gCmp !== 0) return gCmp;
        } else if (grpA && !grpB) {
          return -1;
        } else if (!grpA && grpB) {
          return 1;
        }
        const gNameCmp = (a.groupName || '').localeCompare(b.groupName || '', 'id', {
          numeric: true,
          sensitivity: 'base',
        });
        if (gNameCmp !== 0) return gNameCmp;
        return (
          a.student.orderInGroup - b.student.orderInGroup ||
          a.student.nim.localeCompare(b.student.nim, 'id', { numeric: true })
        );
      }),
    }));
}

function buildExaminerDayBuckets(
  recaps: StudentRecapSummary[],
  config: ProdiConfig,
  groupMetaById: Map<string, Group>,
  fallbackDate: string
): ExaminerDayBucket[] {
  const dayMap = new Map<string, Map<string, ExaminerDayLoad>>();

  for (const rec of recaps) {
    const grp = groupMetaById.get(rec.student.groupId);
    const defaultStuDate =
      getItemExamDate(rec.student, '') ||
      (grp ? getItemExamDate(grp, fallbackDate) : fallbackDate) ||
      '';

    for (const st of config.stations) {
      const sc = rec.stationScores[st.id];
      if (!sc) continue;

      const scoreDate =
        (isValidIsoDate(sc.examDate) ? String(sc.examDate).trim() : '') ||
        defaultStuDate ||
        'NODATE';

      let exMap = dayMap.get(scoreDate);
      if (!exMap) {
        exMap = new Map<string, ExaminerDayLoad>();
        dayMap.set(scoreDate, exMap);
      }

      const examinerName = (sc.examinerName || 'Dosen Penguji').trim();
      const examinerKey = sc.examinerId
        ? `${sc.examinerId}::${examinerName.toLowerCase()}`
        : examinerName.toLowerCase();

      let exLoad = exMap.get(examinerKey);
      if (!exLoad) {
        exLoad = {
          examinerKey,
          examinerName,
          stations: new Map<string, ExaminerStationLoad>(),
          totalStudentIds: new Set<string>(),
        };
        exMap.set(examinerKey, exLoad);
      }

      let stLoad = exLoad.stations.get(st.id);
      if (!stLoad) {
        stLoad = {
          stationId: st.id,
          stationOrder: st.order,
          stationName: st.name,
          studentIds: new Set<string>(),
        };
        exLoad.stations.set(st.id, stLoad);
      }

      stLoad.studentIds.add(rec.student.id);
      exLoad.totalStudentIds.add(rec.student.id);
    }
  }

  return Array.from(dayMap.entries())
    .sort(([dateA], [dateB]) => {
      if (dateA === 'NODATE' && dateB !== 'NODATE') return 1;
      if (dateB === 'NODATE' && dateA !== 'NODATE') return -1;
      return dateA.localeCompare(dateB);
    })
    .map(([examDate, exMap]) => ({
      examDate,
      dateLabel:
        examDate !== 'NODATE' && isValidIsoDate(examDate)
          ? formatIndonesianDate(examDate)
          : 'Jadwal Ujian',
      examiners: Array.from(exMap.values()).sort((a, b) =>
        a.examinerName.localeCompare(b.examinerName, 'id', { sensitivity: 'base' })
      ),
    }));
}

export function exportRecapPdfByGroup({
  config,
  recaps,
  groups,
  selectedGroupId,
  daySessionLabel,
  examDateFilter,
  examDatesFilter,
  sessionFilter,
  sessionsFilter,
  stationNblMap,
  nblMethod,
}: ExportRecapPdfOptions): string {
  const effectiveNblMethod = normalizeNblMethod(nblMethod ?? config.nblMethod);
  const effectiveStationNblMap =
    stationNblMap ?? computeAllStationsNbl(config, [], effectiveNblMethod);
  const totalNbl = computeTotalNbl(config, effectiveStationNblMap);
  const doc = new jsPDF({
    orientation: 'landscape',
    unit: 'mm',
    format: 'a4',
  });

  const pageWidth = doc.internal.pageSize.getWidth(); // 297mm
  const pageHeight = doc.internal.pageSize.getHeight(); // 210mm
  const marginX = 10;
  const contentWidth = pageWidth - marginX * 2; // 277mm

  const fallbackDate = isValidIsoDate(config.examDate) ? config.examDate! : '';
  const groupMetaById = new Map<string, Group>();
  for (const g of groups) {
    groupMetaById.set(g.id, g);
  }

  const sessionBuckets = buildSessionBuckets(recaps, groupMetaById, fallbackDate);
  const rotationSlots: RotationSlot[] = buildRotationSequence(config);

  // Build dynamic metadata from active multi-date & multi-session filters + dataset
  const uniqueDates = Array.from(
    new Set(sessionBuckets.map((b) => b.examDate).filter((d) => isValidIsoDate(d)))
  ).sort();
  const normalizedSelectedDates = normalizeExamDatesList(
    examDatesFilter && examDatesFilter.length > 0
      ? examDatesFilter
      : examDateFilter && isValidIsoDate(examDateFilter)
        ? [examDateFilter]
        : uniqueDates
  );
  const dateLabel =
    normalizedSelectedDates.length > 0
      ? formatMultiExamDatesLabel(normalizedSelectedDates, 4)
      : 'Semua Hari Pelaksanaan';

  const normalizedSelectedSessions = normalizeSessionsList(
    sessionsFilter && sessionsFilter.length > 0
      ? sessionsFilter
      : typeof sessionFilter === 'number' && sessionFilter >= 1 && sessionFilter <= 10
        ? [sessionFilter]
        : []
  );
  const uniqueSessions = Array.from(
    new Set(sessionBuckets.map((b) => b.sessionNumber))
  ).sort((a, b) => a - b);
  const sessionLabel =
    normalizedSelectedSessions.length > 0
      ? formatMultiSessionsLabel(normalizedSelectedSessions)
      : uniqueSessions.length > 0
        ? `Semua Sesi (${uniqueSessions.map((s) => `Sesi ${s}`).join(', ')})`
        : daySessionLabel === 'ALL'
          ? 'Semua Sesi'
          : daySessionLabel;

  const packageVariants = Array.from(
    new Set(
      config.stations
        .map((s) => (s.syncedQuestionLabel || '').trim())
        .filter(Boolean)
    )
  );
  const packageLabel =
    packageVariants.length > 0
      ? packageVariants.join(' / ')
      : 'Paket Soal Aktif per Stase';

  const uniqueGroupsCount = new Set(recaps.map((r) => r.student.groupId)).size;
  const selectedGroupMeta = selectedGroupId !== 'ALL' ? groupMetaById.get(selectedGroupId) : null;
  const groupLabel = selectedGroupMeta
    ? `${selectedGroupMeta.name} (${selectedGroupMeta.daySession})`
    : `Semua Kelompok (${uniqueGroupsCount} Kelompok, ${recaps.length} Peserta)`;

  const now = new Date();
  const printedAtDate = now.toLocaleDateString('id-ID', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  });
  const printedAtDateTime = now.toLocaleString('id-ID', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

  const meta: PdfReportMetadata = {
    prodiLabel: config.name,
    dateLabel,
    sessionLabel,
    packageLabel,
    groupLabel,
    ruleLabel: `Metode NBL: ${getNblMethodShortLabel(effectiveNblMethod)} | LULUS jika Total AM ≥ NBL Total (${totalNbl.toFixed(2)})`,
    printedAtDate,
    printedAtDateTime,
  };

  // =========================================================================
  // HALAMAN 1 — BAGIAN I: RINGKASAN EKSEKUTIF KELULUSAN & KEHADIRAN PESERTA
  // =========================================================================
  let cursorY = drawOfficialKopHeader({
    doc,
    meta,
    marginX,
    pageWidth,
    sectionTag: 'BAGIAN I: RINGKASAN EKSEKUTIF KELULUSAN & KEHADIRAN PESERTA',
    includeMetadataBox: true,
  });

  const execRows: ExecutiveRowStats[] = sessionBuckets.map((bucket) => {
    const registered = bucket.recaps.length;
    const present = bucket.recaps.filter((r) => !isStudentAbsent(r.student) && r.validatedCount > 0).length;
    const absent = registered - present;
    const remedial = bucket.recaps.filter((r) => !isStudentAbsent(r.student) && isRemedialParticipant(r)).length;
    const kompeten = bucket.recaps.filter((r) => r.status === 'LULUS').length;
    const tidakKompeten = bucket.recaps.filter((r) => r.status === 'TIDAK LULUS').length;
    const inProcess = bucket.recaps.filter((r) => r.status === 'PROSES').length;
    const passRatePct = present > 0 ? (kompeten / present) * 100 : 0;

    return {
      key: bucket.key,
      label: `${bucket.dateLabel} — ${bucket.sessionLabel}`,
      registered,
      present,
      absent,
      remedial,
      kompeten,
      tidakKompeten,
      inProcess,
      passRatePct,
    };
  });

  const totalExec: ExecutiveRowStats = {
    key: 'TOTAL',
    label: 'TOTAL KESELURUHAN',
    registered: execRows.reduce((s, r) => s + r.registered, 0),
    present: execRows.reduce((s, r) => s + r.present, 0),
    absent: execRows.reduce((s, r) => s + r.absent, 0),
    remedial: execRows.reduce((s, r) => s + r.remedial, 0),
    kompeten: execRows.reduce((s, r) => s + r.kompeten, 0),
    tidakKompeten: execRows.reduce((s, r) => s + r.tidakKompeten, 0),
    inProcess: execRows.reduce((s, r) => s + r.inProcess, 0),
    passRatePct: 0,
  };
  totalExec.passRatePct =
    totalExec.present > 0 ? (totalExec.kompeten / totalExec.present) * 100 : 0;

  // Executive KPI Cards Row (5 compact boxes)
  const kpiCards = [
    {
      title: 'TERDAFTAR',
      value: String(totalExec.registered),
      sub: `${uniqueGroupsCount} Kelompok`,
      bg: [248, 250, 252] as [number, number, number],
      border: [203, 213, 225] as [number, number, number],
      fg: [15, 23, 42] as [number, number, number],
    },
    {
      title: 'HADIR UJIAN',
      value: String(totalExec.present),
      sub: `Tdk Hadir: ${totalExec.absent} | Remidi: ${totalExec.remedial}`,
      bg: [240, 253, 250] as [number, number, number],
      border: [153, 246, 228] as [number, number, number],
      fg: [15, 118, 110] as [number, number, number],
    },
    {
      title: 'LULUS (AM >= NBL TOTAL)',
      value: String(totalExec.kompeten),
      sub: `${totalExec.passRatePct.toFixed(1)}% dari peserta hadir`,
      bg: [236, 253, 245] as [number, number, number],
      border: [167, 243, 208] as [number, number, number],
      fg: [4, 120, 87] as [number, number, number],
    },
    {
      title: 'TIDAK LULUS',
      value: String(totalExec.tidakKompeten),
      sub: totalExec.present > 0 ? `${((totalExec.tidakKompeten / totalExec.present) * 100).toFixed(1)}% dari peserta hadir` : '0.0%',
      bg: [254, 242, 242] as [number, number, number],
      border: [254, 202, 202] as [number, number, number],
      fg: [185, 28, 28] as [number, number, number],
    },
    {
      title: 'DALAM PROSES',
      value: String(totalExec.inProcess),
      sub: 'Penilaian stase berjalan',
      bg: [255, 251, 235] as [number, number, number],
      border: [253, 230, 138] as [number, number, number],
      fg: [180, 83, 9] as [number, number, number],
    },
  ];

  const cardGap = 3;
  const cardWidth = (contentWidth - cardGap * (kpiCards.length - 1)) / kpiCards.length;
  const cardHeight = 16.5;
  kpiCards.forEach((card, idx) => {
    const x = marginX + idx * (cardWidth + cardGap);
    doc.setFillColor(...card.bg);
    doc.setDrawColor(...card.border);
    doc.setLineWidth(0.25);
    doc.rect(x, cursorY, cardWidth, cardHeight, 'FD');

    doc.setFont('helvetica', 'bold');
    doc.setFontSize(6.8);
    doc.setTextColor(71, 85, 105);
    doc.text(card.title, x + 2.8, cursorY + 4.5);

    doc.setFontSize(12);
    doc.setTextColor(...card.fg);
    doc.text(card.value, x + 2.8, cursorY + 10.7);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(6.5);
    doc.setTextColor(71, 85, 105);
    doc.text(truncateText(card.sub, 34), x + 2.8, cursorY + 14.5);
  });

  cursorY += cardHeight + 6;
  cursorY = drawSectionHeading(
    doc,
    marginX,
    cursorY,
    'Rekapitulasi Kehadiran & Kelulusan per Sesi Waktu',
    `Kelulusan otomatis: Total AM Peserta >= NBL Total (${totalNbl.toFixed(2)}) menggunakan ${getNblMethodShortLabel(effectiveNblMethod)}.`
  );

  const execHead = [
    [
      'NO',
      'HARI / TANGGAL & SESI',
      'TERDAFTAR',
      'HADIR',
      'TIDAK HADIR',
      'PESERTA REMIDI',
      'LULUS',
      'TIDAK LULUS',
      'DALAM PROSES',
      '% KELULUSAN',
    ],
  ];

  const execBody = execRows.map((row, idx) => [
    String(idx + 1),
    row.label,
    String(row.registered),
    String(row.present),
    String(row.absent),
    String(row.remedial),
    String(row.kompeten),
    String(row.tidakKompeten),
    String(row.inProcess),
    `${row.passRatePct.toFixed(1)}%`,
  ]);

  const execFoot = [
    [
      '',
      totalExec.label,
      String(totalExec.registered),
      String(totalExec.present),
      String(totalExec.absent),
      String(totalExec.remedial),
      String(totalExec.kompeten),
      String(totalExec.tidakKompeten),
      String(totalExec.inProcess),
      `${totalExec.passRatePct.toFixed(1)}%`,
    ],
  ];

  autoTable(doc, {
    startY: cursorY,
    margin: { left: marginX, right: marginX, bottom: 18 },
    head: execHead,
    body: execBody,
    foot: execFoot,
    showHead: 'everyPage',
    rowPageBreak: 'avoid',
    theme: 'grid',
    styles: {
      font: 'helvetica',
      fontSize: 8,
      cellPadding: 2.4,
      textColor: [15, 23, 42],
      lineColor: [203, 213, 225],
      lineWidth: 0.2,
      valign: 'middle',
      halign: 'center',
    },
    headStyles: {
      fillColor: [15, 118, 110],
      textColor: [255, 255, 255],
      fontStyle: 'bold',
      fontSize: 7.4,
      halign: 'center',
    },
    footStyles: {
      fillColor: [241, 245, 249],
      textColor: [15, 23, 42],
      fontStyle: 'bold',
      fontSize: 8,
      halign: 'center',
    },
    columnStyles: {
      0: { cellWidth: 10 },
      1: { halign: 'left', cellWidth: 85, fontStyle: 'bold' },
      2: { cellWidth: 22 },
      3: { cellWidth: 20 },
      4: { cellWidth: 22 },
      5: { cellWidth: 24 },
      6: { cellWidth: 26, textColor: [4, 120, 87], fontStyle: 'bold' },
      7: { cellWidth: 26, textColor: [185, 28, 28], fontStyle: 'bold' },
      8: { cellWidth: 21 },
      9: { cellWidth: 21, fontStyle: 'bold' },
    },
    didParseCell: (hookData) => {
      if (hookData.section === 'foot' && hookData.column.index === 1) {
        hookData.cell.styles.halign = 'left';
      }
      if (hookData.section === 'body' && hookData.column.index === 9) {
        const row = execRows[hookData.row.index];
        if (row) {
          hookData.cell.styles.textColor =
            row.passRatePct >= 75
              ? [4, 120, 87]
              : row.passRatePct >= 50
                ? [180, 83, 9]
                : [185, 28, 28];
        }
      }
    },
  });

  const execFinalY = getLastTableFinalY(doc, cursorY + 30);
  doc.setFont('helvetica', 'italic');
  doc.setFontSize(7.2);
  doc.setTextColor(100, 116, 139);
  doc.text(
    'Catatan: Peserta Hadir adalah peserta dengan minimal 1 nilai stase tervalidasi. Persentase kelulusan dihitung dari (Jumlah Kompeten / Jumlah Hadir) x 100%.',
    marginX,
    Math.min(execFinalY + 5, pageHeight - 16)
  );

  // =========================================================================
  // BAGIAN II: MATRIKS REKAPITULASI NILAI & KELULUSAN MAHASISWA
  // =========================================================================
  doc.addPage();
  cursorY = drawOfficialKopHeader({
    doc,
    meta,
    marginX,
    pageWidth,
    sectionTag: 'BAGIAN II: MATRIKS REKAPITULASI NILAI & KELULUSAN MAHASISWA',
    includeMetadataBox: false,
  });

  const aspectLegendText =
    'Legenda Rubrik (Skor 0-3): ' +
    ASSESSMENT_ASPECTS.map((a) => `A${a.id}=${a.shortLabel}`).join(' | ') +
    ' | GR=Global Rating (S/L/B/TL)';

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(6.8);
  doc.setTextColor(71, 85, 105);
  doc.text(truncateText(aspectLegendText, 180), marginX, cursorY + 1);
  cursorY += 4.5;

  // Dynamic Column Widths across A4 Landscape (277mm usable)
  const wNo = 6.5;
  const wNim = 19;
  const wName = 30;
  const wTotalAm = 17;
  const wPassCount = 13.5;
  const wFinalAvg = 13;
  const wStatus = 20;
  const restSlotCount = rotationSlots.filter((s) => s.type === 'REST').length;
  const activeSlotCount = rotationSlots.length - restSlotCount;
  const wRest = 10;
  const fixedColWidth = wNo + wNim + wName + wTotalAm + wPassCount + wFinalAvg + wStatus;
  const activeWidthPool = contentWidth - fixedColWidth - restSlotCount * wRest;
  const wActive =
    activeSlotCount > 0
      ? Math.max(15, Math.floor((activeWidthPool / activeSlotCount) * 10) / 10)
      : 20;

  const slotColStart = 3;
  const slotColEnd = slotColStart + rotationSlots.length - 1;
  const totalAmColIdx = slotColEnd + 1;
  const passCountColIdx = slotColEnd + 2;
  const finalAvgColIdx = slotColEnd + 3;
  const statusColIdx = slotColEnd + 4;

  const matrixColumnStyles: Record<number, Record<string, unknown>> = {
    0: { halign: 'center', cellWidth: wNo },
    1: { halign: 'center', cellWidth: wNim, fontStyle: 'bold' },
    2: { halign: 'left', cellWidth: wName },
    [totalAmColIdx]: { halign: 'center', cellWidth: wTotalAm, fontStyle: 'bold' },
    [passCountColIdx]: { halign: 'center', cellWidth: wPassCount, fontStyle: 'bold' },
    [finalAvgColIdx]: { halign: 'center', cellWidth: wFinalAvg, fontStyle: 'bold' },
    [statusColIdx]: { halign: 'center', cellWidth: wStatus, fontStyle: 'bold' },
  };

  rotationSlots.forEach((slot, idx) => {
    const colIdx = slotColStart + idx;
    matrixColumnStyles[colIdx] = {
      halign: 'center',
      cellWidth: slot.type === 'REST' ? wRest : wActive,
    };
  });

  const matrixHeadRow = [
    'NO',
    'NIM',
    'NAMA MAHASISWA',
    ...rotationSlots.map((slot) => {
      if (slot.type === 'REST') {
        return `Stase ${slot.rotationNumber}\nISTIRAHAT`;
      }
      const st = slot.station!;
      const cutoff = effectiveStationNblMap[st.id]?.cutoffScore ?? config.passingGrade;
      return `Stase ${st.order}\n${truncateText(st.name, 16)}\nNBL: ${cutoff.toFixed(2)}`;
    }),
    `TOTAL AM\nNBL: ${totalNbl.toFixed(2)}`,
    'STASE\nLULUS',
    'RATA-RATA\nNILAI',
    'STATUS\nKELULUSAN',
  ];

  sessionBuckets.forEach((bucket, bucketIdx) => {
    if (bucketIdx > 0 && cursorY > pageHeight - 46) {
      doc.addPage();
      cursorY = drawOfficialKopHeader({
        doc,
        meta,
        marginX,
        pageWidth,
        sectionTag: 'BAGIAN II: MATRIKS REKAPITULASI NILAI & KELULUSAN MAHASISWA (LANJUTAN)',
        includeMetadataBox: false,
      });
    }

    const bucketLulus = bucket.recaps.filter((r) => r.status === 'LULUS').length;
    const bucketTidak = bucket.recaps.filter((r) => r.status === 'TIDAK LULUS').length;
    const bucketTidakHadir = bucket.recaps.filter((r) => r.status === 'TIDAK HADIR').length;
    const bucketProses = bucket.recaps.filter((r) => r.status === 'PROSES').length;

    // Session Subheader Band
    doc.setFillColor(241, 245, 249);
    doc.setDrawColor(148, 163, 184);
    doc.setLineWidth(0.2);
    doc.rect(marginX, cursorY, contentWidth, 6.5, 'FD');
    doc.setFont('helvetica', 'bold');
    doc.setFontSize(8.2);
    doc.setTextColor(15, 23, 42);
    doc.text(
      `${bucket.dateLabel}  -  ${bucket.sessionLabel}`,
      marginX + 3,
      cursorY + 4.4
    );
    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.4);
    doc.setTextColor(51, 65, 85);
    doc.text(
      `Peserta: ${bucket.recaps.length}  |  Lulus: ${bucketLulus}  |  Tidak Lulus: ${bucketTidak}${bucketTidakHadir > 0 ? `  |  Tidak Hadir: ${bucketTidakHadir}` : ''}${bucketProses > 0 ? `  |  Proses: ${bucketProses}` : ''}  |  NBL Total: ${totalNbl.toFixed(2)}`,
      pageWidth - marginX - 3,
      cursorY + 4.4,
      { align: 'right' }
    );
    cursorY += 7.5;

    const bodyRows = bucket.recaps.map((rec, idx) => {
      const absent = isStudentAbsent(rec.student);
      const slotCells = rotationSlots.map((slot) => {
        if (slot.type === 'REST') return 'ISTIRAHAT';
        const st = slot.station!;
        const sc = rec.stationScores[st.id];
        if (!sc && absent) return 'TIDAK HADIR';
        const scoreVal = sc
          ? (rec.stationScoreValues?.[st.id] ?? getStandardChecklistScore(sc, st))
          : undefined;
        const cutoff = effectiveStationNblMap[st.id]?.cutoffScore ?? config.passingGrade;
        const passed = sc
          ? (rec.stationPassedMap?.[st.id] ?? (scoreVal ?? sc.finalScore) >= cutoff)
          : undefined;
        return buildStationCellText(sc, normalizeActiveAspects(st.activeAspects), scoreVal, passed);
      });

      const kelasPart = rec.student.kelas ? ` (${rec.student.kelas})` : '';
      const nameCell = `${rec.student.name}\n${rec.groupName}${kelasPart}`;
      const statusCell =
        rec.status === 'TIDAK HADIR'
          ? `TIDAK HADIR\n(${getAttendanceShortLabel(rec.student.attendanceStatus)})`
          : rec.status;

      return [
        String(idx + 1),
        rec.student.nim,
        nameCell,
        ...slotCells,
        rec.validatedCount > 0 ? rec.totalActualMark.toFixed(2) : '-',
        `${rec.passedStationsCount} / ${rec.totalActiveStations} Stase`,
        rec.validatedCount > 0 ? rec.averageScore.toFixed(2) : '-',
        statusCell,
      ];
    });

    const validatedBucketRecaps = bucket.recaps.filter(
      (r) => !isStudentAbsent(r.student) && r.validatedCount > 0
    );
    const bucketOverallAvg =
      validatedBucketRecaps.length > 0
        ? (
            validatedBucketRecaps.reduce((acc, r) => acc + r.averageScore, 0) /
            validatedBucketRecaps.length
          ).toFixed(2)
        : '-';

    const slotFootCells = rotationSlots.map((slot) => {
      if (slot.type === 'REST') return '-';
      const st = slot.station!;
      const cutoff = effectiveStationNblMap[st.id]?.cutoffScore ?? config.passingGrade;
      const entries = bucket.recaps
        .map((r) => {
          const sc = r.stationScores[st.id];
          if (!sc) return null;
          const scoreVal = r.stationScoreValues?.[st.id] ?? getStandardChecklistScore(sc, st);
          const passed = r.stationPassedMap?.[st.id] ?? scoreVal >= cutoff;
          return { scoreVal, passed };
        })
        .filter((x): x is { scoreVal: number; passed: boolean } => Boolean(x));
      if (entries.length === 0) return `NBL: ${cutoff.toFixed(2)}\n-`;
      const avg = entries.reduce((sum, e) => sum + e.scoreVal, 0) / entries.length;
      const passCnt = entries.filter((e) => e.passed).length;
      return `NBL: ${cutoff.toFixed(2)}\nAvg: ${avg.toFixed(2)} (${passCnt}/${entries.length})`;
    });

    const footRow = [
      '',
      '',
      'NBL & Rata-Rata Stase',
      ...slotFootCells,
      `NBL Total\n${totalNbl.toFixed(2)}`,
      '',
      bucketOverallAvg,
      `AM >= ${totalNbl.toFixed(2)}`,
    ];

    autoTable(doc, {
      startY: cursorY,
      margin: { left: marginX, right: marginX, bottom: 16 },
      head: [matrixHeadRow],
      body: bodyRows,
      foot: [footRow],
      showHead: 'everyPage',
      showFoot: 'lastPage',
      rowPageBreak: 'avoid',
      theme: 'grid',
      styles: {
        font: 'helvetica',
        fontSize: 5.5,
        cellPadding: 1.3,
        textColor: [15, 23, 42],
        lineColor: [203, 213, 225],
        lineWidth: 0.2,
        valign: 'middle',
        overflow: 'linebreak',
      },
      headStyles: {
        fillColor: [15, 118, 110],
        textColor: [255, 255, 255],
        fontStyle: 'bold',
        halign: 'center',
        fontSize: 6.0,
        cellPadding: 1.7,
      },
      footStyles: {
        fillColor: [254, 249, 195],
        textColor: [146, 64, 14],
        fontStyle: 'bold',
        halign: 'center',
        fontSize: 5.8,
      },
      columnStyles: matrixColumnStyles as Record<string, never>,
      didParseCell: (hookData) => {
        const colIdx = hookData.column.index;

        if (colIdx >= slotColStart && colIdx <= slotColEnd) {
          const slot = rotationSlots[colIdx - slotColStart];
          if (slot?.type === 'REST') {
            hookData.cell.styles.fillColor =
              hookData.section === 'head' ? [100, 116, 139] : [226, 232, 240];
            hookData.cell.styles.textColor =
              hookData.section === 'head' ? [255, 255, 255] : [71, 85, 105];
            hookData.cell.styles.fontStyle = 'bolditalic';
            hookData.cell.styles.halign = 'center';
            return;
          }
        }

        if (hookData.section === 'body') {
          if (colIdx >= slotColStart && colIdx <= slotColEnd) {
            const slot = rotationSlots[colIdx - slotColStart];
            const st = slot?.station;
            const rec = bucket.recaps[hookData.row.index];
            const sc = st && rec ? rec.stationScores[st.id] : undefined;
            if (sc && st && rec) {
              const scoreVal =
                rec.stationScoreValues?.[st.id] ?? getStandardChecklistScore(sc, st);
              const cutoff = effectiveStationNblMap[st.id]?.cutoffScore ?? config.passingGrade;
              const passedByNbl = rec.stationPassedMap?.[st.id] ?? scoreVal >= cutoff;
              hookData.cell.styles.fillColor = passedByNbl
                ? [240, 253, 244]
                : [254, 242, 242];
              hookData.cell.styles.textColor = passedByNbl
                ? [6, 95, 70]
                : [153, 27, 27];
            } else {
              hookData.cell.styles.textColor = [148, 163, 184];
            }
          }

          if (colIdx === totalAmColIdx) {
            const rec = bucket.recaps[hookData.row.index];
            if (rec && rec.validatedCount === rec.totalActiveStations && rec.totalActiveStations > 0) {
              const passedAll = rec.totalActualMark >= rec.totalNbl;
              hookData.cell.styles.fillColor = passedAll ? [236, 253, 245] : [254, 242, 242];
              hookData.cell.styles.textColor = passedAll ? [4, 120, 87] : [185, 28, 28];
            }
          }

          if (colIdx === statusColIdx) {
            const statusText = String(hookData.cell.raw || '');
            hookData.cell.styles.fontSize = 6.2;
            hookData.cell.styles.fontStyle = 'bold';
            if (statusText === 'LULUS') {
              hookData.cell.styles.fillColor = [209, 250, 229];
              hookData.cell.styles.textColor = [4, 120, 87];
            } else if (statusText === 'TIDAK LULUS') {
              hookData.cell.styles.fillColor = [254, 226, 226];
              hookData.cell.styles.textColor = [185, 28, 28];
            } else if (statusText.startsWith('TIDAK HADIR')) {
              hookData.cell.styles.fillColor = [255, 228, 230];
              hookData.cell.styles.textColor = [159, 18, 57];
            } else {
              hookData.cell.styles.fillColor = [254, 243, 199];
              hookData.cell.styles.textColor = [180, 83, 9];
            }
          }
        }

        if (hookData.section === 'foot' && colIdx === 2) {
          hookData.cell.styles.halign = 'left';
        }
      },
    });

    cursorY = getLastTableFinalY(doc, cursorY + 25) + 6;
  });

  // =========================================================================
  // BAGIAN III: REKAPITULASI BEBAN MENGUJI DOSEN PENGUJI PER STASE (HALAMAN BARU)
  // =========================================================================
  doc.addPage();
  cursorY = drawOfficialKopHeader({
    doc,
    meta,
    marginX,
    pageWidth,
    sectionTag: 'BAGIAN III: REKAPITULASI BEBAN MENGUJI DOSEN PENGUJI PER STASE',
    includeMetadataBox: false,
  });

  const examinerDayBuckets = buildExaminerDayBuckets(recaps, config, groupMetaById, fallbackDate);

  if (examinerDayBuckets.length === 0) {
    doc.setFont('helvetica', 'italic');
    doc.setFontSize(8.5);
    doc.setTextColor(100, 116, 139);
    doc.text(
      'Belum ada rekaman nilai tervalidasi dari dosen penguji pada filter jadwal yang dipilih.',
      marginX,
      cursorY + 6
    );
    cursorY += 14;
  } else {
    examinerDayBuckets.forEach((dayBucket, dayIdx) => {
      if (dayIdx > 0 && cursorY > pageHeight - 46) {
        doc.addPage();
        cursorY = drawOfficialKopHeader({
          doc,
          meta,
          marginX,
          pageWidth,
          sectionTag: 'BAGIAN III: REKAPITULASI BEBAN MENGUJI DOSEN PENGUJI PER STASE (LANJUTAN)',
          includeMetadataBox: false,
        });
      }

      const dayTotalExaminers = dayBucket.examiners.length;
      const dayTotalExams = dayBucket.examiners.reduce(
        (acc, ex) =>
          acc + Array.from(ex.stations.values()).reduce((s, st) => s + st.studentIds.size, 0),
        0
      );

      cursorY = drawSectionHeading(
        doc,
        marginX,
        cursorY + 1,
        `Rekap Menguji Hari-${dayIdx + 1}: ${dayBucket.dateLabel}`,
        `Total Dosen Penguji Aktif: ${dayTotalExaminers} dosen  |  Total Mahasiswa-Stase Diuji: ${dayTotalExams} penilaian`
      );

      const exRows: Array<[string, string, string, string, string]> = [];
      dayBucket.examiners.forEach((ex, exIdx) => {
        const sortedStations = Array.from(ex.stations.values()).sort(
          (a, b) => a.stationOrder - b.stationOrder
        );
        const totalByExaminer = ex.totalStudentIds.size;

        sortedStations.forEach((stLoad, stIdx) => {
          exRows.push([
            stIdx === 0 ? String(exIdx + 1) : '',
            stIdx === 0 ? ex.examinerName : `${ex.examinerName} (lanjutan)`,
            `Stase ${stLoad.stationOrder} - ${stLoad.stationName}`,
            `${stLoad.studentIds.size} Mahasiswa`,
            stIdx === 0 ? `${totalByExaminer} Mahasiswa` : '',
          ]);
        });
      });

      const exHead = [
        [
          'NO',
          'NAMA DOSEN PENGUJI',
          'STASE YANG DIUJI',
          'JUMLAH MAHASISWA DIUJI',
          'TOTAL MAHASISWA DIUJI',
        ],
      ];

      const exFoot = [
        [
          '',
          `TOTAL HARI-${dayIdx + 1} (${dayTotalExaminers} Dosen)`,
          '',
          `${dayTotalExams} Penilaian`,
          `${dayTotalExams} Penilaian`,
        ],
      ];

      autoTable(doc, {
        startY: cursorY,
        margin: { left: marginX, right: marginX, bottom: 18 },
        head: exHead,
        body: exRows,
        foot: exFoot,
        showHead: 'everyPage',
        showFoot: 'lastPage',
        rowPageBreak: 'avoid',
        theme: 'grid',
        styles: {
          font: 'helvetica',
          fontSize: 8,
          cellPadding: 2.3,
          textColor: [15, 23, 42],
          lineColor: [203, 213, 225],
          lineWidth: 0.2,
          valign: 'middle',
        },
        headStyles: {
          fillColor: [15, 118, 110],
          textColor: [255, 255, 255],
          fontStyle: 'bold',
          halign: 'center',
          fontSize: 7.8,
        },
        footStyles: {
          fillColor: [241, 245, 249],
          textColor: [15, 23, 42],
          fontStyle: 'bold',
          fontSize: 8,
          halign: 'center',
        },
        columnStyles: {
          0: { halign: 'center', cellWidth: 12 },
          1: { halign: 'left', cellWidth: 72, fontStyle: 'bold' },
          2: { halign: 'left', cellWidth: 105 },
          3: { halign: 'center', cellWidth: 44 },
          4: { halign: 'center', cellWidth: 44, fontStyle: 'bold' },
        },
        didParseCell: (hookData) => {
          if (hookData.section === 'foot' && hookData.column.index === 1) {
            hookData.cell.styles.halign = 'left';
          }
          if (hookData.section === 'body' && hookData.column.index === 1) {
            const txt = String(hookData.cell.raw || '');
            if (txt.endsWith('(lanjutan)')) {
              hookData.cell.styles.fontStyle = 'italic';
              hookData.cell.styles.textColor = [100, 116, 139];
            }
          }
        },
      });

      cursorY = getLastTableFinalY(doc, cursorY + 24) + 7;
    });
  }

  // =========================================================================
  // BLOK TANDA TANGAN PENGESAHAN PIMPINAN (BAGIAN AKHIR LAPORAN)
  // =========================================================================
  const signatureBlockHeight = 44;
  if (cursorY + signatureBlockHeight > pageHeight - 15) {
    doc.addPage();
    cursorY = 20;
  } else {
    cursorY += 4;
  }

  const leftSignX = marginX + 10;
  const rightSignX = pageWidth - marginX - 78;

  doc.setFont('helvetica', 'normal');
  doc.setFontSize(8.5);
  doc.setTextColor(15, 23, 42);

  // Left: Ketua Jurusan / Ketua Program Studi
  doc.text('Mengetahui,', leftSignX, cursorY);
  doc.setFont('helvetica', 'bold');
  doc.text('Ketua Jurusan / Ketua Program Studi', leftSignX, cursorY + 4.5);
  doc.setFont('helvetica', 'normal');
  doc.text('Poltekkes Kemenkes Semarang', leftSignX, cursorY + 8.8);

  // Right: Koordinator OSCE Center (KOC)
  doc.text(`Semarang, ${printedAtDate}`, rightSignX, cursorY);
  doc.setFont('helvetica', 'bold');
  doc.text('Koordinator OSCE Center (KOC)', rightSignX, cursorY + 4.5);
  doc.setFont('helvetica', 'normal');
  doc.text(truncateText(config.name, 42), rightSignX, cursorY + 8.8);

  // Signature lines & NIP fields
  const lineY = cursorY + 29;
  doc.setDrawColor(71, 85, 105);
  doc.setLineWidth(0.3);

  doc.line(leftSignX, lineY, leftSignX + 64, lineY);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.text('( ................................................... )', leftSignX, lineY + 4.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.8);
  doc.text('NIP. .............................................', leftSignX, lineY + 8.8);

  doc.line(rightSignX, lineY, rightSignX + 64, lineY);
  doc.setFont('helvetica', 'bold');
  doc.setFontSize(8.2);
  doc.text('( ................................................... )', rightSignX, lineY + 4.5);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(7.8);
  doc.text('NIP. .............................................', rightSignX, lineY + 8.8);

  // =========================================================================
  // FOOTER NOMOR HALAMAN DI SELURUH HALAMAN
  // =========================================================================
  const totalPages = doc.getNumberOfPages();
  for (let p = 1; p <= totalPages; p++) {
    doc.setPage(p);
    doc.setDrawColor(203, 213, 225);
    doc.setLineWidth(0.2);
    doc.line(marginX, pageHeight - 11.5, pageWidth - marginX, pageHeight - 11.5);

    doc.setFont('helvetica', 'normal');
    doc.setFontSize(7.2);
    doc.setTextColor(100, 116, 139);
    doc.text(
      truncateText(
        `ROAD — Radiology OSCE Assessment Dashboard | Poltekkes Kemenkes Semarang | ${config.shortName} | ${dateLabel}`,
        140
      ),
      marginX,
      pageHeight - 7
    );
    doc.text(`Halaman ${p} dari ${totalPages}`, pageWidth - marginX, pageHeight - 7, {
      align: 'right',
    });
  }

  const dateSlug = sanitizeFilenamePart(
    formatMultiExamDatesFilenamePart(normalizedSelectedDates)
  );
  const prodiSlug = config.prodiId === 'trp' ? 'TRP' : 'Radiologi';
  const sessionSlug = formatMultiSessionsFilenamePart(normalizedSelectedSessions);
  const groupSlug =
    selectedGroupId !== 'ALL' && selectedGroupMeta
      ? `_${sanitizeFilenamePart(selectedGroupMeta.name)}`
      : '';
  const fileName = `Laporan_Nilai_OSCE_${dateSlug}_${prodiSlug}${sessionSlug}${groupSlug}.pdf`;
  doc.save(fileName);
  return fileName;
}
