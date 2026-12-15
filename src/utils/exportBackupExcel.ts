import * as XLSX from 'xlsx';
import {
  Group,
  ProdiConfig,
  ProdiId,
  ScoreRecord,
  Student,
} from '../types/osce';
import {
  compareGroupsChronologically,
  formatIndonesianDate,
  getAttendanceShortLabel,
  getItemExamDate,
  getItemSessionNumber,
  isStudentAbsent,
  isValidIsoDate,
} from './osceHelpers';

export interface ExportOsceBackupParams {
  prodiId: ProdiId;
  config: ProdiConfig;
  students: Student[];
  groups: Group[];
  scores: ScoreRecord[];
  examDateLabel?: string; // ISO date 'YYYY-MM-DD', multi-date slug, or 'ALL'
  sessionLabel?: number | string;
  scopeTag?: string; // optional extra tag e.g. group name or NIM
}

const sanitizeFilenamePart = (raw: string): string =>
  String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);

const globalRatingLabel = (code: ScoreRecord['globalRating']): string => {
  switch (code) {
    case 'S':
      return 'Superior (S)';
    case 'L':
      return 'Lulus (L)';
    case 'B':
      return 'Borderline (B)';
    case 'TL':
      return 'Tidak Lulus (TL)';
    default:
      return '-';
  }
};

export function exportOsceBackupExcel(params: ExportOsceBackupParams): string {
  const {
    prodiId,
    config,
    students,
    groups,
    scores,
    examDateLabel,
    sessionLabel,
    scopeTag,
  } = params;

  const sortedStations = [...config.stations].sort((a, b) => a.order - b.order);
  const groupMap = new Map(groups.map((g) => [g.id, g]));
  const studentMap = new Map(students.map((s) => [s.id, s]));
  const stationMap = new Map(sortedStations.map((st) => [st.id, st]));

  const scoreByStudentStation = new Map<string, ScoreRecord>();
  for (const sc of scores) {
    scoreByStudentStation.set(`${sc.studentId}::${sc.stationId}`, sc);
  }

  // Ensure students list covers any studentId present in scores even if student already removed
  const effectiveStudents: Student[] = [...students];
  const existingStudentIds = new Set(students.map((s) => s.id));
  for (const sc of scores) {
    if (!existingStudentIds.has(sc.studentId)) {
      existingStudentIds.add(sc.studentId);
      const grp = groupMap.get(sc.groupId);
      effectiveStudents.push({
        id: sc.studentId,
        prodiId: sc.prodiId,
        nim: sc.studentNim || sc.studentId,
        name: sc.studentNim ? `Peserta ${sc.studentNim}` : sc.studentId,
        kelas: '-',
        daySession: grp?.daySession || '-',
        examDate: sc.examDate || grp?.examDate || '',
        sessionNumber: sc.sessionNumber || grp?.sessionNumber || 1,
        groupId: sc.groupId,
        orderInGroup: 999,
        createdAt: sc.updatedAt || new Date().toISOString(),
      });
    }
  }

  const fallbackDate = isValidIsoDate(config.examDate) ? config.examDate! : '';
  const orderedStudents = effectiveStudents.sort((a, b) => {
    const grpA = groupMap.get(a.groupId);
    const grpB = groupMap.get(b.groupId);
    if (grpA && grpB) {
      const gCmp = compareGroupsChronologically(grpA, grpB, fallbackDate);
      if (gCmp !== 0) return gCmp;
    } else if (grpA && !grpB) {
      return -1;
    } else if (!grpA && grpB) {
      return 1;
    }
    const gA = grpA?.name || '';
    const gB = grpB?.name || '';
    if (gA !== gB) {
      return gA.localeCompare(gB, 'id', { numeric: true, sensitivity: 'base' });
    }
    return a.orderInGroup - b.orderInGroup || a.nim.localeCompare(b.nim, 'id', { numeric: true });
  });

  // =========================================================================
  // SHEET 1: Matriks Rekap Nilai
  // =========================================================================
  const matrixHeaders: string[] = [
    'No',
    'NIM',
    'Nama Mahasiswa',
    'Kelas',
    'Kelompok',
    'Tanggal Ujian',
    'Sesi',
  ];
  for (const st of sortedStations) {
    matrixHeaders.push(`Stase ${st.order} (${st.name})`);
    matrixHeaders.push(`Global Stase ${st.order}`);
  }
  matrixHeaders.push(
    'Stase Selesai',
    'Stase Lulus',
    'Rata-Rata Nilai',
    'Rata-Rata Global',
    'Status Akhir'
  );

  const matrixRows: Array<Array<string | number>> = [
    [
      `BACKUP ARSIP REKAP NILAI OSCE — ${config.name.toUpperCase()}`,
      '',
      `Dicetak: ${new Date().toLocaleString('id-ID')}`,
    ],
    [
      `Cakupan: ${
        examDateLabel && examDateLabel !== 'ALL'
          ? formatIndonesianDate(examDateLabel)
          : 'Semua Tanggal'
      } • ${
        sessionLabel && sessionLabel !== 'ALL' ? `Sesi ${sessionLabel}` : 'Semua Sesi'
      }${scopeTag ? ` • ${scopeTag}` : ''}`,
    ],
    [],
    matrixHeaders,
  ];

  orderedStudents.forEach((student, idx) => {
    const grp = groupMap.get(student.groupId);
    const stDate = getItemExamDate(student, grp ? getItemExamDate(grp, '') : '');
    const stSess = getItemSessionNumber(student, grp ? getItemSessionNumber(grp, 1) : 1);

    const row: Array<string | number> = [
      idx + 1,
      student.nim,
      student.name,
      student.kelas || '-',
      grp?.name || student.groupId || '-',
      stDate ? formatIndonesianDate(stDate) : '-',
      `Sesi ${stSess}`,
    ];

    let sumScore = 0;
    let sumGlobal = 0;
    let globalCount = 0;
    let completedCount = 0;
    let passedCount = 0;

    for (const st of sortedStations) {
      const sc = scoreByStudentStation.get(`${student.id}::${st.id}`);
      if (sc) {
        completedCount += 1;
        sumScore += Number(sc.finalScore || 0);
        if (sc.passedStation) passedCount += 1;
        if (sc.globalRating) {
          sumGlobal += Number(sc.globalScore || 0);
          globalCount += 1;
        }
        row.push(Number(sc.finalScore || 0));
        row.push(sc.globalRating || '-');
      } else {
        row.push('-');
        row.push('-');
      }
    }

    const avgScore =
      completedCount > 0 ? Number((sumScore / completedCount).toFixed(2)) : 0;
    const avgGlobal =
      globalCount > 0 ? Number((sumGlobal / globalCount).toFixed(2)) : 0;
    const statusAkhir =
      completedCount === 0
        ? isStudentAbsent(student)
          ? `TIDAK HADIR (${getAttendanceShortLabel(student.attendanceStatus)})`
          : 'BELUM DINILAI'
        : completedCount < sortedStations.length
          ? 'PROSES'
          : passedCount >= config.minPassStations && avgScore >= config.passingGrade
            ? 'KOMPETEN'
            : 'TIDAK KOMPETEN';

    row.push(
      `${completedCount}/${sortedStations.length}`,
      `${passedCount}/${config.minPassStations}`,
      completedCount > 0 ? avgScore : '-',
      globalCount > 0 ? avgGlobal : '-',
      statusAkhir
    );

    matrixRows.push(row);
  });

  // =========================================================================
  // SHEET 2: Detail Nilai Stase & Global
  // =========================================================================
  const detailHeaders = [
    'No',
    'NIM',
    'Nama Mahasiswa',
    'Kelas',
    'Kelompok',
    'Tanggal Ujian',
    'Sesi',
    'Stase',
    'Dosen Penguji',
    'Aspek 1',
    'Aspek 2',
    'Aspek 3',
    'Aspek 4',
    'Aspek 5',
    'Aspek 6',
    'Total Poin',
    'Pembagi',
    'Nilai Akhir',
    'Lulus Stase',
    'Global Rating',
    'Skor Global',
    'Tervalidasi',
    'Waktu Simpan',
  ];

  const detailRows: Array<Array<string | number>> = [detailHeaders];
  const sortedScores = [...scores].sort((a, b) => {
    const stA = studentMap.get(a.studentId)?.nim || a.studentNim || a.studentId;
    const stB = studentMap.get(b.studentId)?.nim || b.studentNim || b.studentId;
    if (stA !== stB) return stA.localeCompare(stB);
    const ordA = stationMap.get(a.stationId)?.order ?? a.stationOrder ?? 99;
    const ordB = stationMap.get(b.stationId)?.order ?? b.stationOrder ?? 99;
    return ordA - ordB;
  });

  sortedScores.forEach((sc, idx) => {
    const student = studentMap.get(sc.studentId);
    const grp = groupMap.get(sc.groupId || student?.groupId || '');
    const st = stationMap.get(sc.stationId);
    const scDate =
      sc.examDate ||
      (student ? getItemExamDate(student, '') : '') ||
      (grp ? getItemExamDate(grp, '') : '');
    const scSess =
      sc.sessionNumber ??
      (student ? getItemSessionNumber(student, 1) : grp ? getItemSessionNumber(grp, 1) : 1);

    detailRows.push([
      idx + 1,
      student?.nim || sc.studentNim || sc.studentId,
      student?.name || '-',
      student?.kelas || '-',
      grp?.name || sc.groupId || '-',
      scDate ? formatIndonesianDate(scDate) : '-',
      `Sesi ${scSess}`,
      st ? `Stase ${st.order} - ${st.name}` : sc.stationId,
      sc.examinerName || sc.examinerId || '-',
      sc.aspectScores?.[1] ?? '-',
      sc.aspectScores?.[2] ?? '-',
      sc.aspectScores?.[3] ?? '-',
      sc.aspectScores?.[4] ?? '-',
      sc.aspectScores?.[5] ?? '-',
      sc.aspectScores?.[6] ?? '-',
      Number(sc.totalPoints ?? 0),
      Number(sc.divisor ?? 0),
      Number(sc.finalScore ?? 0),
      sc.passedStation ? 'LULUS' : 'TIDAK LULUS',
      globalRatingLabel(sc.globalRating),
      Number(sc.globalScore ?? 0),
      sc.validated ? 'YA' : 'DRAFT',
      sc.updatedAt ? new Date(sc.updatedAt).toLocaleString('id-ID') : '-',
    ]);
  });

  // =========================================================================
  // SHEET 3: Evaluasi & Catatan Penguji
  // =========================================================================
  const evalHeaders = [
    'No',
    'NIM',
    'Nama Mahasiswa',
    'Kelompok',
    'Tanggal Ujian',
    'Sesi',
    'Stase',
    'Dosen Penguji',
    'Tag Cepat',
    'Catatan Penguji (Peserta)',
    'Umpan Balik Evaluasi Soal',
    'Waktu Update',
  ];

  const evalRows: Array<Array<string | number>> = [evalHeaders];
  const scoresWithNotes = sortedScores.filter(
    (sc) =>
      (sc.notes && sc.notes.trim().length > 0) ||
      (sc.questionFeedback && sc.questionFeedback.trim().length > 0) ||
      (Array.isArray(sc.quickTags) && sc.quickTags.length > 0)
  );
  const evalSource = scoresWithNotes.length > 0 ? scoresWithNotes : sortedScores;

  evalSource.forEach((sc, idx) => {
    const student = studentMap.get(sc.studentId);
    const grp = groupMap.get(sc.groupId || student?.groupId || '');
    const st = stationMap.get(sc.stationId);
    const scDate =
      sc.examDate ||
      (student ? getItemExamDate(student, '') : '') ||
      (grp ? getItemExamDate(grp, '') : '');
    const scSess =
      sc.sessionNumber ??
      (student ? getItemSessionNumber(student, 1) : grp ? getItemSessionNumber(grp, 1) : 1);

    evalRows.push([
      idx + 1,
      student?.nim || sc.studentNim || sc.studentId,
      student?.name || '-',
      grp?.name || sc.groupId || '-',
      scDate ? formatIndonesianDate(scDate) : '-',
      `Sesi ${scSess}`,
      st ? `Stase ${st.order} - ${st.name}` : sc.stationId,
      sc.examinerName || sc.examinerId || '-',
      Array.isArray(sc.quickTags) && sc.quickTags.length > 0 ? sc.quickTags.join(', ') : '-',
      sc.notes?.trim() || '-',
      sc.questionFeedback?.trim() || '-',
      sc.updatedAt ? new Date(sc.updatedAt).toLocaleString('id-ID') : '-',
    ]);
  });

  // Build workbook
  const wb = XLSX.utils.book_new();

  const wsMatrix = XLSX.utils.aoa_to_sheet(matrixRows);
  wsMatrix['!cols'] = [
    { wch: 5 },
    { wch: 16 },
    { wch: 28 },
    { wch: 12 },
    { wch: 18 },
    { wch: 18 },
    { wch: 9 },
    ...sortedStations.flatMap(() => [{ wch: 18 }, { wch: 12 }]),
    { wch: 13 },
    { wch: 13 },
    { wch: 15 },
    { wch: 15 },
    { wch: 20 },
  ];
  XLSX.utils.book_append_sheet(wb, wsMatrix, 'Matriks Rekap Nilai');

  const wsDetail = XLSX.utils.aoa_to_sheet(detailRows);
  wsDetail['!cols'] = [
    { wch: 5 },
    { wch: 16 },
    { wch: 26 },
    { wch: 12 },
    { wch: 16 },
    { wch: 18 },
    { wch: 9 },
    { wch: 24 },
    { wch: 22 },
    { wch: 9 },
    { wch: 9 },
    { wch: 9 },
    { wch: 9 },
    { wch: 9 },
    { wch: 9 },
    { wch: 11 },
    { wch: 10 },
    { wch: 12 },
    { wch: 14 },
    { wch: 18 },
    { wch: 12 },
    { wch: 12 },
    { wch: 20 },
  ];
  XLSX.utils.book_append_sheet(wb, wsDetail, 'Detail Nilai Stase & Global');

  const wsEval = XLSX.utils.aoa_to_sheet(evalRows);
  wsEval['!cols'] = [
    { wch: 5 },
    { wch: 16 },
    { wch: 26 },
    { wch: 16 },
    { wch: 18 },
    { wch: 9 },
    { wch: 24 },
    { wch: 22 },
    { wch: 26 },
    { wch: 36 },
    { wch: 42 },
    { wch: 20 },
  ];
  XLSX.utils.book_append_sheet(wb, wsEval, 'Evaluasi & Catatan Penguji');

  // Build standardized filename: Backup_OSCE_[Prodi]_[Tanggal]_[Sesi].xlsx
  const prodiPart = prodiId === 'radiologi' ? 'Radiologi' : 'TRP';
  const todayIso = new Date().toISOString().slice(0, 10);
  const datePart =
    examDateLabel && examDateLabel !== 'ALL'
      ? sanitizeFilenamePart(examDateLabel)
      : todayIso;
  const sessionPart =
    typeof sessionLabel === 'number' && sessionLabel > 0
      ? `Sesi${sessionLabel}`
      : typeof sessionLabel === 'string' && sessionLabel && sessionLabel !== 'ALL'
        ? sanitizeFilenamePart(sessionLabel)
        : scopeTag
          ? sanitizeFilenamePart(scopeTag)
          : 'SemuaSesi';

  const filename = `Backup_OSCE_${prodiPart}_${datePart}_${sessionPart}.xlsx`;
  XLSX.writeFile(wb, filename);
  return filename;
}
