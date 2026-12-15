import React, { useEffect, useMemo, useState } from 'react';
import {
  Calendar,
  ChevronDown,
  ChevronRight,
  Download,
  FileSpreadsheet,
  Layers,
  ListOrdered,
  Shuffle,
  Trash2,
  Upload,
  UserPlus,
  Users,
} from 'lucide-react';
import {
  EXAM_SESSION_NUMBERS,
  Group,
  PlottingAssignment,
  ProdiConfig,
  ProdiId,
  ScoreRecord,
  Student,
} from '../../types/osce';
import {
  ParsedGroupedBlock,
  ParsedStudentEntry,
  formatExamScheduleLabel,
  formatIndonesianDate,
  getTodayIsoDate,
  isValidIsoDate,
  matchesExamSchedule,
  normalizeEnabledSessions,
  parseDelimitedGroupedStudents,
  parseDelimitedStudents,
  sortGroupsChronologically,
  sortStudentEntries,
} from '../../utils/osceHelpers';
import {
  batchHardDeleteSessionCleanupInPocketBase,
  batchSaveGroupsAndStudentsToPocketBase,
  saveGroupScheduleToPocketBase,
  saveProdiActiveScheduleToPocketBase,
} from '../../services/pocketbaseSync';
import { enqueueOfflineItem } from '../../services/offlineSyncQueue';
import { exportOsceBackupExcel } from '../../utils/exportBackupExcel';
import { HardDeleteConfirmModal } from './HardDeleteConfirmModal';
import { LiveParticipantControlList } from './LiveParticipantControlList';

interface StudentGroupingManagerProps {
  configs: Record<ProdiId, ProdiConfig>;
  groups: Group[];
  students: Student[];
  scores?: ScoreRecord[];
  plotting?: PlottingAssignment[];
  prodiId: ProdiId;
  token: string;
  onRefreshState: () => Promise<void>;
}

type UploadMode = 'raw' | 'grouped';

export const StudentGroupingManager: React.FC<StudentGroupingManagerProps> = ({
  configs,
  groups,
  students,
  scores = [],
  plotting = [],
  prodiId,
  token,
  onRefreshState,
}) => {
  const [uploadMode, setUploadMode] = useState<UploadMode>('raw');
  const [examDate, setExamDate] = useState<string>(() =>
    isValidIsoDate(configs[prodiId].examDate)
      ? configs[prodiId].examDate!
      : getTodayIsoDate()
  );
  const [sessionNumber, setSessionNumber] = useState<number>(() => {
    const enabled = normalizeEnabledSessions(configs[prodiId].enabledSessions);
    return enabled[0] ?? 1;
  });
  const [capacity, setCapacity] = useState<number>(configs[prodiId].defaultCapacity);
  const [groupPrefix, setGroupPrefix] = useState('Kelompok');
  const [shuffle, setShuffle] = useState(false);

  // Mode 1 (raw list) state
  const [rawPaste, setRawPaste] = useState('');
  const [parsedEntries, setParsedEntries] = useState<ParsedStudentEntry[]>([]);

  // Mode 2 (grouped blocks) state
  const [groupedPaste, setGroupedPaste] = useState('');
  const [parsedGroups, setParsedGroups] = useState<ParsedGroupedBlock[]>([]);

  const [busy, setBusy] = useState(false);
  const [savingGroupId, setSavingGroupId] = useState<string | null>(null);
  const [dateDrafts, setDateDrafts] = useState<Record<string, string>>({});
  const [downloadingTemplate, setDownloadingTemplate] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [filterExamDate, setFilterExamDate] = useState<string>('');
  const [filterSession, setFilterSession] = useState<number>(0);
  const [selectedGroupIds, setSelectedGroupIds] = useState<string[]>([]);
  const [expandedGroupIds, setExpandedGroupIds] = useState<Record<string, boolean>>({});
  const [deleteScoresChecked, setDeleteScoresChecked] = useState<boolean>(true);
  const [deleteModal, setDeleteModal] = useState<{
    kind: 'student' | 'group' | 'selected-groups' | 'session';
    title: string;
    description: string;
    itemLabel: string;
    targetGroupIds: string[];
    targetStudentIds: string[];
    scopeLabel: string;
    examDateLabel?: string;
    sessionLabel?: number | 'ALL';
    scopeTag?: string;
  } | null>(null);

  useEffect(() => {
    const cfg = configs[prodiId];
    setCapacity(cfg.defaultCapacity);
    setExamDate(isValidIsoDate(cfg.examDate) ? cfg.examDate! : getTodayIsoDate());
    const enabled = normalizeEnabledSessions(cfg.enabledSessions);
    setSessionNumber((prev) => (enabled.includes(prev) ? prev : enabled[0] ?? 1));
    setFilterExamDate('');
    setFilterSession(0);
    setSelectedGroupIds([]);
    setExpandedGroupIds({});
    setDeleteModal(null);
    setMessage(null);
  }, [prodiId, configs]);

  const computedDaySession = useMemo(
    () => formatExamScheduleLabel(examDate, sessionNumber),
    [examDate, sessionNumber]
  );

  const previewEntries = useMemo(
    () => (shuffle ? parsedEntries : sortStudentEntries(parsedEntries)),
    [parsedEntries, shuffle]
  );

  const groupedTotalMembers = useMemo(
    () => parsedGroups.reduce((sum, blk) => sum + blk.members.length, 0),
    [parsedGroups]
  );

  // Hierarchical Tanggal -> Sesi -> Kelompok preview for Mode 2
  const groupedPreviewHierarchy = useMemo(() => {
    const dateMap = new Map<
      string,
      {
        examDate: string;
        fromFileDate: boolean;
        sessions: Map<
          number,
          {
            sessionNumber: number;
            fromFileSession: boolean;
            blocks: Array<{
              block: ParsedGroupedBlock;
              fromFileDate: boolean;
              fromFileSession: boolean;
            }>;
          }
        >;
      }
    >();

    for (const blk of parsedGroups) {
      const fromFileDate = Boolean(blk.examDate && isValidIsoDate(blk.examDate));
      const fromFileSession = Boolean(
        blk.sessionNumber && blk.sessionNumber >= 1 && blk.sessionNumber <= 10
      );
      const effDate = fromFileDate ? blk.examDate! : examDate;
      const effSession = fromFileSession ? blk.sessionNumber! : sessionNumber;

      let dateNode = dateMap.get(effDate);
      if (!dateNode) {
        dateNode = {
          examDate: effDate,
          fromFileDate,
          sessions: new Map(),
        };
        dateMap.set(effDate, dateNode);
      } else if (fromFileDate) {
        dateNode.fromFileDate = true;
      }

      let sessNode = dateNode.sessions.get(effSession);
      if (!sessNode) {
        sessNode = {
          sessionNumber: effSession,
          fromFileSession,
          blocks: [],
        };
        dateNode.sessions.set(effSession, sessNode);
      } else if (fromFileSession) {
        sessNode.fromFileSession = true;
      }

      sessNode.blocks.push({ block: blk, fromFileDate, fromFileSession });
    }

    return Array.from(dateMap.values())
      .sort((a, b) => a.examDate.localeCompare(b.examDate))
      .map((d) => {
        const sessions = Array.from(d.sessions.values())
          .sort((a, b) => a.sessionNumber - b.sessionNumber)
          .map((s) => ({
            ...s,
            studentCount: s.blocks.reduce((acc, item) => acc + item.block.members.length, 0),
          }));
        return {
          examDate: d.examDate,
          fromFileDate: d.fromFileDate,
          sessions,
          groupCount: sessions.reduce((acc, s) => acc + s.blocks.length, 0),
          studentCount: sessions.reduce((acc, s) => acc + s.studentCount, 0),
        };
      });
  }, [parsedGroups, examDate, sessionNumber]);

  // Hierarchical Tanggal -> Sesi summary for Mode 1 (raw upload)
  const rawPreviewScheduleBuckets = useMemo(() => {
    const bucketMap = new Map<
      string,
      {
        examDate: string;
        sessionNumber: number;
        fromFile: boolean;
        count: number;
      }
    >();
    for (const item of previewEntries) {
      const hasFileDate = Boolean(item.examDate && isValidIsoDate(item.examDate));
      const hasFileSess = Boolean(
        item.sessionNumber && item.sessionNumber >= 1 && item.sessionNumber <= 10
      );
      const effDate = hasFileDate ? item.examDate! : examDate;
      const effSess = hasFileSess ? item.sessionNumber! : sessionNumber;
      const key = `${effDate}::${effSess}`;
      const existing = bucketMap.get(key);
      if (existing) {
        existing.count += 1;
        if (hasFileDate || hasFileSess) existing.fromFile = true;
      } else {
        bucketMap.set(key, {
          examDate: effDate,
          sessionNumber: effSess,
          fromFile: hasFileDate || hasFileSess,
          count: 1,
        });
      }
    }
    return Array.from(bucketMap.values()).sort((a, b) => {
      const dCmp = a.examDate.localeCompare(b.examDate);
      return dCmp !== 0 ? dCmp : a.sessionNumber - b.sessionNumber;
    });
  }, [previewEntries, examDate, sessionNumber]);

  const handleModeSwitch = (mode: UploadMode) => {
    setUploadMode(mode);
    setMessage(null);
  };

  const handleParsePasteRaw = (text: string) => {
    setRawPaste(text);
    setParsedEntries(parseDelimitedStudents(text));
  };

  const handleParsePasteGrouped = (text: string) => {
    setGroupedPaste(text);
    setParsedGroups(parseDelimitedGroupedStudents(text));
  };

  const handleDownloadTemplate = async (mode: UploadMode) => {
    setDownloadingTemplate(true);
    setMessage(null);
    try {
      const res = await fetch(`/api/admin/template/students?mode=${mode}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        setMessage({ type: 'err', text: 'Gagal mengunduh template upload peserta.' });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download =
        mode === 'grouped'
          ? 'Template_Blok_Kelompok_OSCE.xlsx'
          : 'Template_Upload_Peserta_OSCE.xlsx';
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setDownloadingTemplate(false);
    }
  };

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setMessage(null);

    const ext = file.name.split('.').pop()?.toLowerCase();
    if (ext === 'csv' || ext === 'txt') {
      const text = await file.text();
      if (uploadMode === 'grouped') {
        handleParsePasteGrouped(text);
        setMessage({
          type: 'ok',
          text: `File "${file.name}" berhasil dibaca sebagai blok kelompok.`,
        });
      } else {
        handleParsePasteRaw(text);
        setMessage({
          type: 'ok',
          text: `File CSV "${file.name}" berhasil dibaca. Data diurutkan otomatis berdasarkan Kelas (A–Z) dan NIM.`,
        });
      }
      e.target.value = '';
      return;
    }

    // Parse .xlsx / .xls via server endpoint
    setBusy(true);
    try {
      const arrayBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      let binary = '';
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const base64 = btoa(binary);

      const res = await fetch('/api/admin/parse-excel', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          base64,
          type: uploadMode === 'grouped' ? 'students_grouped' : 'students',
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: 'err', text: data.error || 'Gagal membaca file Excel.' });
        return;
      }

      if (uploadMode === 'grouped') {
        const blocks: ParsedGroupedBlock[] = Array.isArray(data.groups) ? data.groups : [];
        if (blocks.length === 0) {
          setParsedGroups([]);
          setGroupedPaste('');
          setMessage({
            type: 'err',
            text: `Tidak ditemukan data kelompok pada "${file.name}". Gunakan format kolom Tanggal | Sesi | Kelompok | No | NIM | Nama Mahasiswa | Kelas atau format blok per kelompok.`,
          });
          return;
        }
        setParsedGroups(blocks);
        const hasAnySchedule = blocks.some((b) => Boolean(b.examDate || b.sessionNumber));
        if (hasAnySchedule) {
          const lines = ['Tanggal\tSesi\tKelompok\tNo\tNIM\tNama Mahasiswa\tKelas'];
          for (const blk of blocks) {
            const dStr = blk.examDate || '';
            const sStr = blk.sessionNumber ? `Sesi ${blk.sessionNumber}` : '';
            for (const m of blk.members) {
              lines.push(
                `${m.examDate || dStr}\t${m.sessionNumber ? `Sesi ${m.sessionNumber}` : sStr}\t${blk.groupName}\t${m.orderInGroup}\t${m.nim}\t${m.name}\t${m.kelas || ''}`
              );
            }
          }
          setGroupedPaste(lines.join('\n'));
        } else {
          setGroupedPaste(
            blocks
              .map(
                (blk) =>
                  `${blk.groupName}\n${blk.members
                    .map(
                      (m) =>
                        `${m.orderInGroup}\t${m.nim}\t${m.name}${m.kelas ? `\t${m.kelas}` : ''}`
                    )
                    .join('\n')}`
              )
              .join('\n\n')
          );
        }
        const total = blocks.reduce((s, b) => s + b.members.length, 0);
        const distinctDates = new Set(blocks.map((b) => b.examDate || examDate)).size;
        setMessage({
          type: 'ok',
          text: `Berhasil membaca ${blocks.length} kelompok (${total} peserta, ${distinctDates} tanggal ujian) dari "${file.name}".`,
        });
      } else {
        const loaded: ParsedStudentEntry[] = Array.isArray(data.entries) ? data.entries : [];
        setParsedEntries(loaded);
        const hasAnySchedule = loaded.some((item) => Boolean(item.examDate || item.sessionNumber));
        if (hasAnySchedule) {
          setRawPaste(
            [
              'Tanggal\tSesi\tNO\tNIM\tNama Mahasiswa\tKelas',
              ...loaded.map(
                (item, idx) =>
                  `${item.examDate || ''}\t${item.sessionNumber ? `Sesi ${item.sessionNumber}` : ''}\t${idx + 1}\t${item.nim}\t${item.name}\t${item.kelas || ''}`
              ),
            ].join('\n')
          );
        } else {
          setRawPaste(
            loaded
              .map((item, idx) => `${idx + 1}\t${item.nim}\t${item.name}\t${item.kelas || ''}`)
              .join('\n')
          );
        }
        setMessage({
          type: 'ok',
          text: `Berhasil memuat ${loaded.length} peserta dari "${file.name}".`,
        });
      }
    } catch {
      setMessage({ type: 'err', text: 'Gagal memproses file Excel.' });
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const handleSaveBatch = async (e: React.FormEvent) => {
    e.preventDefault();
    setMessage(null);

    if (uploadMode === 'grouped') {
      if (parsedGroups.length === 0) {
        setMessage({
          type: 'err',
          text: 'Unggah file Excel blok kelompok atau tempel format data kelompok terlebih dahulu.',
        });
        return;
      }

      setBusy(true);
      try {
        const res = await fetch('/api/admin/students/batch-grouped', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            prodiId,
            daySession: computedDaySession,
            examDate,
            sessionNumber,
            groups: parsedGroups,
          }),
        });
        const data = await res.json();
        if (!res.ok) {
          setMessage({ type: 'err', text: data.error || 'Gagal menyimpan blok kelompok.' });
          return;
        }

        // Persist directly to PocketBase
        const createdGroupsList: Group[] = Array.isArray(data.groups) ? data.groups : [];
        const createdStudentsList: Student[] = Array.isArray(data.students) ? data.students : [];
        const cloudRes = await batchSaveGroupsAndStudentsToPocketBase({
          groups: createdGroupsList,
          students: createdStudentsList,
        });
        if (data.prodiConfig) {
          void saveProdiActiveScheduleToPocketBase(
            prodiId,
            data.prodiConfig as ProdiConfig,
            data.activeGroupIds?.[prodiId] ?? null
          ).catch(() => {});
        }

        const uniqueSchedules = Array.from(
          new Set(createdGroupsList.map((g) => g.daySession).filter(Boolean))
        );
        const scheduleDesc =
          uniqueSchedules.length === 1
            ? `jadwal ${uniqueSchedules[0]}`
            : `${uniqueSchedules.length} jadwal Tanggal & Sesi`;

        setGroupedPaste('');
        setParsedGroups([]);
        setMessage({
          type: 'ok',
          text: `${data.createdGroupsCount} kelompok (${data.createdStudentsCount} mahasiswa) berhasil disimpan pada ${scheduleDesc} & tersinkron ke PocketBase (${cloudRes.batches} batch).`,
        });
        await onRefreshState();
      } finally {
        setBusy(false);
      }
      return;
    }

    // Mode 1: Raw list + automatic grouping
    if (parsedEntries.length === 0) {
      setMessage({
        type: 'err',
        text: 'Tempel daftar peserta atau unggah file Excel/CSV terlebih dahulu.',
      });
      return;
    }

    setBusy(true);
    try {
      const res = await fetch('/api/admin/students/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          prodiId,
          daySession: computedDaySession,
          examDate,
          sessionNumber,
          capacity,
          groupPrefix,
          shuffle,
          entries: parsedEntries,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: 'err', text: data.error || 'Gagal menyimpan peserta.' });
        return;
      }

      // Persist directly to PocketBase
      const createdGroupsList: Group[] = Array.isArray(data.groups) ? data.groups : [];
      const createdStudentsList: Student[] = Array.isArray(data.students) ? data.students : [];
      const cloudRes = await batchSaveGroupsAndStudentsToPocketBase({
        groups: createdGroupsList,
        students: createdStudentsList,
      });
      if (data.prodiConfig) {
        void saveProdiActiveScheduleToPocketBase(
          prodiId,
          data.prodiConfig as ProdiConfig,
          data.activeGroupIds?.[prodiId] ?? null
        ).catch(() => {});
      }

      setRawPaste('');
      setParsedEntries([]);
      setMessage({
        type: 'ok',
        text: `${data.createdStudentsCount} mahasiswa berhasil dibagi ke dalam ${data.createdGroupsCount} kelompok & tersinkron ke PocketBase (${cloudRes.batches} batch).`,
      });
      await onRefreshState();
    } finally {
      setBusy(false);
    }
  };

  const toggleSelectGroup = (groupId: string) => {
    setSelectedGroupIds((prev) =>
      prev.includes(groupId) ? prev.filter((id) => id !== groupId) : [...prev, groupId]
    );
  };

  const handleDeleteGroup = (groupId: string) => {
    const grp = groups.find((g) => g.id === groupId);
    if (!grp) return;
    const grpStudents = students.filter((s) => s.groupId === groupId);
    setDeleteScoresChecked(true);
    setDeleteModal({
      kind: 'group',
      title: 'Hapus Kelompok & Peserta Secara Permanen',
      description:
        'Kelompok ini beserta seluruh mahasiswa anggota dan jadwal plotting terkait akan dihapus permanen dari PocketBase.',
      itemLabel: `${grp.name} (${grp.daySession}) — ${grpStudents.length} Peserta`,
      targetGroupIds: [groupId],
      targetStudentIds: grpStudents.map((s) => s.id),
      scopeLabel: grp.daySession || configs[prodiId].shortName,
      examDateLabel: grp.examDate || 'ALL',
      sessionLabel: grp.sessionNumber || 'ALL',
      scopeTag: grp.name,
    });
  };

  const handleDeleteStudent = (studentId: string) => {
    const st = students.find((s) => s.id === studentId);
    if (!st) return;
    const grp = groups.find((g) => g.id === st.groupId);
    setDeleteScoresChecked(true);
    setDeleteModal({
      kind: 'student',
      title: 'Hapus Peserta Ujian Permanen',
      description:
        'Data mahasiswa ini akan dihapus permanen dari server dan PocketBase.',
      itemLabel: `${st.name} (NIM: ${st.nim})${grp ? ` — ${grp.name}` : ''}`,
      targetGroupIds: [],
      targetStudentIds: [studentId],
      scopeLabel: grp?.daySession || st.daySession || configs[prodiId].shortName,
      examDateLabel: st.examDate || grp?.examDate || 'ALL',
      sessionLabel: st.sessionNumber || grp?.sessionNumber || 'ALL',
      scopeTag: st.nim,
    });
  };

  const handleRequestDeleteSelectedGroups = () => {
    const targetGroups = groups.filter(
      (g) => g.prodiId === prodiId && selectedGroupIds.includes(g.id)
    );
    if (targetGroups.length === 0) return;
    const gIdSet = new Set(targetGroups.map((g) => g.id));
    const targetStudents = students.filter((s) => s.prodiId === prodiId && gIdSet.has(s.groupId));
    setDeleteScoresChecked(true);
    setDeleteModal({
      kind: 'selected-groups',
      title: 'Kosongkan Kelompok & Peserta Terpilih',
      description:
        'Seluruh kelompok terpilih, daftar peserta, jadwal plotting, serta nilai ujian terkait akan dihapus permanen dari PocketBase.',
      itemLabel: `${targetGroups.length} Kelompok Terpilih (${targetStudents.length} Peserta)`,
      targetGroupIds: targetGroups.map((g) => g.id),
      targetStudentIds: targetStudents.map((s) => s.id),
      scopeLabel: `${configs[prodiId].shortName} · Pilihan KOC`,
      examDateLabel: filterExamDate || 'ALL',
      sessionLabel: filterSession > 0 ? filterSession : 'ALL',
      scopeTag: `${targetGroups.length}Kelompok`,
    });
  };

  const handleRequestDeleteByDateSession = () => {
    if (visibleGroups.length === 0) return;
    const gIdSet = new Set(visibleGroups.map((g) => g.id));
    const targetStudents = students.filter((s) => s.prodiId === prodiId && gIdSet.has(s.groupId));
    const dateDesc = filterExamDate ? formatIndonesianDate(filterExamDate) : 'Semua Tanggal';
    const sessDesc = filterSession > 0 ? `Sesi ${filterSession}` : 'Semua Sesi (1–10)';
    setDeleteScoresChecked(true);
    setDeleteModal({
      kind: 'session',
      title: 'Hapus Data Peserta per Tanggal / Sesi',
      description:
        'Pembersihan sesi lampau akan menghapus seluruh kelompok, peserta, plotting, dan nilai ujian pada filter Tanggal & Sesi ini secara permanen di PocketBase.',
      itemLabel: `${configs[prodiId].name} — ${dateDesc} · ${sessDesc}`,
      targetGroupIds: visibleGroups.map((g) => g.id),
      targetStudentIds: targetStudents.map((s) => s.id),
      scopeLabel: `${dateDesc} · ${sessDesc}`,
      examDateLabel: filterExamDate || 'ALL',
      sessionLabel: filterSession > 0 ? filterSession : 'ALL',
    });
  };

  const modalImpact = useMemo(() => {
    if (!deleteModal) return null;
    const gSet = new Set(deleteModal.targetGroupIds);
    const sSet = new Set(deleteModal.targetStudentIds);
    const targetGroups = groups.filter((g) => gSet.has(g.id));
    const targetStudents = students.filter((s) => sSet.has(s.id));
    const targetPlotting = plotting.filter((p) => p.prodiId === prodiId && gSet.has(p.groupId));
    const targetScores = scores.filter(
      (sc) => sc.prodiId === prodiId && (gSet.has(sc.groupId) || sSet.has(sc.studentId))
    );
    return {
      targetGroups,
      targetStudents,
      targetPlotting,
      targetScores,
    };
  }, [deleteModal, groups, students, plotting, scores, prodiId]);

  const handleDownloadModalBackup = (): string => {
    if (!deleteModal || !modalImpact) return '';
    return exportOsceBackupExcel({
      prodiId,
      config: configs[prodiId],
      students: modalImpact.targetStudents,
      groups: modalImpact.targetGroups.length > 0 ? modalImpact.targetGroups : groups.filter((g) => g.prodiId === prodiId),
      scores: modalImpact.targetScores,
      examDateLabel: deleteModal.examDateLabel,
      sessionLabel: deleteModal.sessionLabel,
      scopeTag: deleteModal.scopeTag,
    });
  };

  const executeConfirmDelete = async ({ backupDownloaded }: { backupDownloaded: boolean }) => {
    if (!deleteModal || !modalImpact) return;
    setBusy(true);
    setMessage(null);
    try {
      if (deleteModal.kind === 'student') {
        const studentId = deleteModal.targetStudentIds[0];
        const res = await fetch(
          `/api/admin/students/${studentId}?deleteScores=${deleteScoresChecked ? 'true' : 'false'}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Gagal menghapus peserta.');
        await batchHardDeleteSessionCleanupInPocketBase({
          prodiId,
          studentIds: [studentId],
          scores: deleteScoresChecked ? data.deletedScores || modalImpact.targetScores : [],
          notificationIds: deleteScoresChecked ? data.deletedNotificationIds || [] : [],
          students,
          groups,
          prodiConfig: configs[prodiId],
        });
      } else if (deleteModal.kind === 'group') {
        const groupId = deleteModal.targetGroupIds[0];
        const res = await fetch(
          `/api/admin/groups/${groupId}?deleteScores=${deleteScoresChecked ? 'true' : 'false'}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Gagal menghapus kelompok.');
        await batchHardDeleteSessionCleanupInPocketBase({
          prodiId,
          groupIds: [groupId],
          studentIds: data.deletedStudentIds || deleteModal.targetStudentIds,
          plottingIds: data.deletedPlottingIds || [],
          plottingEntries: modalImpact.targetPlotting,
          scores: deleteScoresChecked ? data.deletedScores || modalImpact.targetScores : [],
          notificationIds: deleteScoresChecked ? data.deletedNotificationIds || [] : [],
          students,
          groups,
          prodiConfig: configs[prodiId],
        });
        setSelectedGroupIds((prev) => prev.filter((id) => id !== groupId));
      } else {
        const res = await fetch('/api/admin/sessions/cleanup', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            prodiId,
            groupIds: deleteModal.targetGroupIds,
            deleteScores: deleteScoresChecked,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Gagal membersihkan data sesi.');
        await batchHardDeleteSessionCleanupInPocketBase({
          prodiId,
          groupIds: data.deletedGroupIds || deleteModal.targetGroupIds,
          studentIds: data.deletedStudentIds || deleteModal.targetStudentIds,
          plottingIds: data.deletedPlottingIds || [],
          plottingEntries: modalImpact.targetPlotting,
          scores: deleteScoresChecked ? data.deletedScores || modalImpact.targetScores : [],
          notificationIds: deleteScoresChecked ? data.deletedNotificationIds || [] : [],
          students,
          groups,
          prodiConfig: configs[prodiId],
        });
        const deletedSet = new Set(deleteModal.targetGroupIds);
        setSelectedGroupIds((prev) => prev.filter((id) => !deletedSet.has(id)));
      }

      setDeleteModal(null);
      setMessage({
        type: 'ok',
        text: backupDownloaded
          ? 'Backup Excel tersimpan & data sesi berhasil dibersihkan dari PocketBase.'
          : 'Data berhasil dihapus permanen dari PocketBase.',
      });
      await onRefreshState();
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menghapus data secara permanen.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handleUpdateGroupSchedule = async (
    groupId: string,
    nextExamDate: string,
    nextSessionNumber: number
  ) => {
    setSavingGroupId(groupId);
    setMessage(null);
    const existingGroup = groups.find((g) => g.id === groupId);
    const updatedDaySession = formatExamScheduleLabel(nextExamDate, nextSessionNumber);
    const optimisticGroup: Group | null = existingGroup
      ? {
          ...existingGroup,
          examDate: nextExamDate,
          sessionNumber: nextSessionNumber,
          daySession: updatedDaySession,
        }
      : null;

    try {
      const res = await fetch(`/api/admin/groups/${groupId}/schedule`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          examDate: nextExamDate,
          sessionNumber: nextSessionNumber,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({
          type: 'err',
          text: data.error || 'Gagal memperbarui jadwal tanggal & sesi kelompok.',
        });
        return;
      }

      const persistedGroup: Group | null = (data.group as Group | undefined) || optimisticGroup;
      if (persistedGroup) {
        try {
          await saveGroupScheduleToPocketBase(persistedGroup);
          setMessage({
            type: 'ok',
            text: `Jadwal ${persistedGroup.name} (${updatedDaySession}) tersimpan permanen ke PocketBase.`,
          });
        } catch {
          enqueueOfflineItem({
            key: `group_schedule:${persistedGroup.id}`,
            type: 'group_schedule',
            payload: {
              groupId: persistedGroup.id,
              prodiId: persistedGroup.prodiId,
              groupName: persistedGroup.name,
              examDate: persistedGroup.examDate || nextExamDate,
              sessionNumber: persistedGroup.sessionNumber || nextSessionNumber,
              daySession: persistedGroup.daySession || updatedDaySession,
              capacity: persistedGroup.capacity,
            },
          });
          setMessage({
            type: 'ok',
            text: `Jadwal ${persistedGroup.name} tersimpan di server & antrean lokal (offline) — otomatis diunggah ke PocketBase saat koneksi pulih.`,
          });
        }
      }
      await onRefreshState();
      setDateDrafts((prev) => {
        if (!(groupId in prev)) return prev;
        const next = { ...prev };
        delete next[groupId];
        return next;
      });
    } catch {
      if (optimisticGroup) {
        enqueueOfflineItem({
          key: `group_schedule:${optimisticGroup.id}`,
          type: 'group_schedule',
          payload: {
            groupId: optimisticGroup.id,
            prodiId: optimisticGroup.prodiId,
            groupName: optimisticGroup.name,
            examDate: optimisticGroup.examDate || nextExamDate,
            sessionNumber: optimisticGroup.sessionNumber || nextSessionNumber,
            daySession: optimisticGroup.daySession || updatedDaySession,
            capacity: optimisticGroup.capacity,
          },
        });
        setMessage({
          type: 'ok',
          text: `Koneksi terputus — perubahan jadwal ${optimisticGroup.name} disimpan ke antrean lokal (offline) dan akan otomatis diunggah saat online.`,
        });
      } else {
        setMessage({
          type: 'err',
          text: 'Terjadi kesalahan saat memperbarui jadwal kelompok.',
        });
      }
    } finally {
      setSavingGroupId(null);
    }
  };

  const handleDownloadAnnouncement = async () => {
    const res = await fetch(`/api/admin/export/announcement/${prodiId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return;
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `Pengumuman_Kelompok_Plotting_${prodiId}.xlsx`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const prodiGroups = useMemo(
    () => groups.filter((g) => g.prodiId === prodiId),
    [groups, prodiId]
  );

  const visibleGroups = useMemo(() => {
    const fallbackDate = isValidIsoDate(configs[prodiId].examDate)
      ? configs[prodiId].examDate!
      : '';

    return sortGroupsChronologically(
      prodiGroups.filter((g) => matchesExamSchedule(g, filterExamDate, filterSession)),
      fallbackDate
    );
  }, [prodiGroups, filterExamDate, filterSession, configs, prodiId]);

  const toggleExpandGroup = (groupId: string) => {
    setExpandedGroupIds((prev) => ({
      ...prev,
      [groupId]: !prev[groupId],
    }));
  };

  const enabledSessions = normalizeEnabledSessions(configs[prodiId].enabledSessions);

  return (
    <div className="space-y-6">
      {/* Header Workspace */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-bold text-slate-900">
              Upload Massal Peserta &amp; Pembagian Kelompok
            </h2>
            <span className="px-2.5 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-xs font-bold text-teal-800">
              {configs[prodiId].name}
            </span>
          </div>
          <p className="text-sm text-slate-500 mt-0.5">
            Pilih Mode 1 untuk daftar mentah (otomatis urut Kelas A–Z &amp; NIM lalu bagi kelompok)
            atau Mode 2 untuk file Excel yang sudah disusun per blok kelompok.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            disabled={prodiGroups.length === 0}
            onClick={handleDownloadAnnouncement}
            className="min-h-10 px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 disabled:opacity-40 text-sm font-semibold text-slate-800 inline-flex items-center gap-2 cursor-pointer"
          >
            <Download className="w-4 h-4" />
            <span>Unduh Jadwal Kelompok &amp; Plotting (.xlsx)</span>
          </button>
        </div>
      </div>

      {/* Batch Upload Form with 2 Upload Mode Selector */}
      <form
        onSubmit={handleSaveBatch}
        className="bg-white border border-slate-200 rounded-xl p-5 space-y-5"
      >
        {/* 2 Pilihan Mode Upload */}
        <div className="space-y-2">
          <div className="text-xs font-bold text-slate-600 uppercase tracking-wide">
            Pilih Mode Upload Peserta
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <button
              type="button"
              onClick={() => handleModeSwitch('raw')}
              className={`p-3.5 rounded-xl border text-left transition-colors cursor-pointer flex items-start gap-3 ${
                uploadMode === 'raw'
                  ? 'border-teal-700 bg-teal-50/70'
                  : 'border-slate-200 bg-white hover:bg-slate-50'
              }`}
            >
              <div
                className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                  uploadMode === 'raw'
                    ? 'bg-teal-700 text-white'
                    : 'bg-slate-100 text-slate-600'
                }`}
              >
                <ListOrdered className="w-4 h-4" />
              </div>
              <div>
                <div className="text-sm font-bold text-slate-900">
                  Mode 1: Upload Daftar Mentah &amp; Bagi Otomatis
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  Format tabel biasa NO | NIM | NAMA | KELAS. Otomatis urut Kelas (A–Z) lalu NIM
                  (menaik) sebelum dibagi sesuai kapasitas ({configs[prodiId].defaultCapacity}{' '}
                  peserta/kelompok).
                </div>
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleModeSwitch('grouped')}
              className={`p-3.5 rounded-xl border text-left transition-colors cursor-pointer flex items-start gap-3 ${
                uploadMode === 'grouped'
                  ? 'border-teal-700 bg-teal-50/70'
                  : 'border-slate-200 bg-white hover:bg-slate-50'
              }`}
            >
              <div
                className={`w-9 h-9 rounded-lg flex items-center justify-center shrink-0 ${
                  uploadMode === 'grouped'
                    ? 'bg-teal-700 text-white'
                    : 'bg-slate-100 text-slate-600'
                }`}
              >
                <Layers className="w-4 h-4" />
              </div>
              <div>
                <div className="text-sm font-bold text-slate-900">
                  Mode 2: Upload File Sudah Terbagi Kelompok
                </div>
                <div className="text-xs text-slate-500 mt-0.5">
                  Format blok jadwal resmi (.xlsx / .xls): header kelompok di kolom A (mis. Kelompok
                  1), diikuti baris No Urut (A) | NIM (B) | Nama (C) | Kelas opsional (D).
                </div>
              </div>
            </button>
          </div>
        </div>

        {/* Session & Grouping Controls */}
        {uploadMode === 'raw' ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-4">
            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                Tanggal Ujian
              </label>
              <div className="relative">
                <Calendar className="w-4 h-4 text-teal-700 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  type="date"
                  value={examDate}
                  onChange={(e) => setExamDate(e.target.value)}
                  className="w-full min-h-11 pl-9 pr-3 py-2 rounded-lg border border-slate-300 text-sm font-mono-tabular"
                />
              </div>
              <div className="text-[11px] text-teal-800 font-medium mt-1 truncate">
                {formatIndonesianDate(examDate)}
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                Sesi Ujian (1 s.d. 10)
              </label>
              <select
                value={sessionNumber}
                onChange={(e) => setSessionNumber(Number(e.target.value))}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-semibold text-slate-800"
              >
                {EXAM_SESSION_NUMBERS.map((num) => (
                  <option key={num} value={num}>
                    Sesi {num}
                    {enabledSessions.includes(num) ? '' : ' (Nonaktif di Pengaturan Stase)'}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                Kapasitas Maksimal / Kelompok
              </label>
              <input
                type="number"
                min={1}
                max={50}
                value={capacity}
                onChange={(e) => setCapacity(Math.max(1, Number(e.target.value)))}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 text-sm font-mono-tabular"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                Awalan Nama Kelompok
              </label>
              <input
                type="text"
                value={groupPrefix}
                onChange={(e) => setGroupPrefix(e.target.value)}
                placeholder="Kelompok"
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 text-sm"
              />
            </div>

            <div className="flex items-end min-h-11 pb-2">
              <label className="inline-flex items-center gap-2.5 text-sm font-medium text-slate-700 cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={shuffle}
                  onChange={(e) => setShuffle(e.target.checked)}
                  className="w-4 h-4 accent-teal-700 rounded"
                />
                <Shuffle className="w-4 h-4 text-slate-500" />
                <span>Acak urutan sebelum dibagi</span>
              </label>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 items-center p-4 rounded-xl bg-slate-50 border border-slate-200">
            <div className="lg:col-span-3">
              <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                Tanggal Ujian
              </label>
              <input
                type="date"
                value={examDate}
                onChange={(e) => setExamDate(e.target.value)}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-mono-tabular"
              />
              <div className="text-[11px] text-teal-800 font-medium mt-1 truncate">
                {formatIndonesianDate(examDate)}
              </div>
            </div>
            <div className="lg:col-span-2">
              <label className="block text-xs font-semibold text-slate-600 mb-1.5">
                Sesi Ujian
              </label>
              <select
                value={sessionNumber}
                onChange={(e) => setSessionNumber(Number(e.target.value))}
                className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 bg-white text-sm font-semibold"
              >
                {EXAM_SESSION_NUMBERS.map((num) => (
                  <option key={num} value={num}>
                    Sesi {num}
                  </option>
                ))}
              </select>
            </div>
            <div className="lg:col-span-7 text-xs text-slate-600 leading-relaxed">
              <div className="font-bold text-slate-800 mb-0.5">
                Format Multi-Tanggal &amp; Multi-Sesi (.xlsx / .xls / .csv)
              </div>
              Mendukung format tabel lengkap:{' '}
              <span className="font-mono-tabular font-semibold text-teal-900">
                Tanggal | Sesi | Kelompok | No | NIM | Nama Mahasiswa | Kelas
              </span>{' '}
              (1 file dapat langsung memuat banyak sesi &amp; beberapa hari ujian sekaligus), maupun
              format blok per kelompok. Jika kolom <span className="font-semibold">Tanggal</span>{' '}
              atau <span className="font-semibold">Sesi</span> kosong, sistem otomatis menggunakan
              pilihan Tanggal &amp; Sesi di sebelah kiri.
            </div>
          </div>
        )}

        {/* Input + Preview Split */}
        {uploadMode === 'raw' ? (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-6 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-semibold text-slate-600">
                  Tempel / Unggah Data Peserta (Tanggal | Sesi | NO | NIM | NAMA | KELAS)
                </label>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={downloadingTemplate}
                    onClick={() => handleDownloadTemplate('raw')}
                    className="min-h-9 px-3 py-1.5 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 text-xs font-semibold text-teal-900 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>
                      {downloadingTemplate
                        ? 'Menyiapkan...'
                        : 'Unduh Template Upload (.xlsx)'}
                    </span>
                  </button>

                  <label className="min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Unggah .xlsx / .xls / .csv</span>
                    <input
                      type="file"
                      accept=".xlsx,.xls,.csv,.txt"
                      onChange={handleFileUpload}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>

              <textarea
                rows={7}
                value={rawPaste}
                onChange={(e) => handleParsePasteRaw(e.target.value)}
                placeholder={
                  'Tanggal\tSesi\tNO\tNIM\tNama Mahasiswa\tKelas\n2026-12-03\tSesi 1\t1\t202401001\tAulia Rahmawati\tKelas A\n2026-12-03\tSesi 2\t2\t202401002\tBudi Santoso\tKelas B'
                }
                className="w-full p-3 rounded-xl border border-slate-300 text-sm font-mono-tabular focus:outline-none focus:ring-2 focus:ring-teal-600"
              />
            </div>

            <div className="lg:col-span-6 flex flex-col justify-between border border-slate-200 rounded-xl p-4 bg-slate-50/70">
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-slate-600">
                  <span>
                    Pratinjau Data Terbaca{' '}
                    {previewEntries.length > 0 && (
                      <span className="font-normal text-slate-500">
                        ({shuffle ? 'Urutan acak saat simpan' : 'Urut: Kelas A–Z → NIM'})
                      </span>
                    )}
                  </span>
                  <span className="font-mono-tabular">
                    {previewEntries.length} peserta · Estimasi{' '}
                    {rawPreviewScheduleBuckets.reduce(
                      (sum, b) => sum + Math.ceil(b.count / capacity),
                      0
                    )}{' '}
                    kelompok
                  </span>
                </div>

                {rawPreviewScheduleBuckets.length > 0 && (
                  <div className="flex flex-wrap gap-1.5 pb-1">
                    {rawPreviewScheduleBuckets.map((b) => (
                      <span
                        key={`${b.examDate}-${b.sessionNumber}`}
                        className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold border ${
                          b.fromFile
                            ? 'bg-teal-50 border-teal-200 text-teal-900'
                            : 'bg-slate-100 border-slate-200 text-slate-700'
                        }`}
                      >
                        <Calendar className="w-3 h-3" />
                        <span>
                          {formatIndonesianDate(b.examDate)} · Sesi {b.sessionNumber} ({b.count} mhs)
                        </span>
                      </span>
                    ))}
                  </div>
                )}

                {previewEntries.length === 0 ? (
                  <div className="py-10 text-center text-xs text-slate-400">
                    <FileSpreadsheet className="w-6 h-6 mx-auto mb-1.5 text-slate-300" />
                    Belum ada baris peserta yang terbaca.
                  </div>
                ) : (
                  <div className="max-h-48 overflow-y-auto border border-slate-200 rounded-lg bg-white">
                    <table className="w-full text-xs text-left border-collapse">
                      <thead className="bg-slate-50 border-b border-slate-200 text-slate-600 sticky top-0">
                        <tr>
                          <th className="px-2.5 py-1.5 w-10 text-center">No</th>
                          <th className="px-2.5 py-1.5">Jadwal</th>
                          <th className="px-2.5 py-1.5">NIM</th>
                          <th className="px-2.5 py-1.5">Nama</th>
                          <th className="px-2.5 py-1.5">Kelas</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {previewEntries.slice(0, 60).map((item, idx) => (
                          <tr key={`${item.nim}-${idx}`}>
                            <td className="px-2.5 py-1.5 text-center font-mono-tabular text-slate-400">
                              {idx + 1}
                            </td>
                            <td className="px-2.5 py-1.5 text-[11px] text-slate-600 whitespace-nowrap">
                              {item.examDate || examDate} · S{item.sessionNumber || sessionNumber}
                            </td>
                            <td className="px-2.5 py-1.5 font-mono-tabular font-semibold text-slate-700 whitespace-nowrap">
                              {item.nim}
                            </td>
                            <td className="px-2.5 py-1.5 text-slate-900">{item.name}</td>
                            <td className="px-2.5 py-1.5 font-medium text-teal-800 whitespace-nowrap">
                              {item.kelas || '-'}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                    {previewEntries.length > 60 && (
                      <div className="px-3 py-1.5 text-xs text-slate-500 bg-slate-50 border-t border-slate-100">
                        +{previewEntries.length - 60} peserta lainnya...
                      </div>
                    )}
                  </div>
                )}
              </div>

              <div className="pt-3 flex items-center justify-end">
                <button
                  type="submit"
                  disabled={busy || previewEntries.length === 0}
                  className="min-h-11 px-5 py-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-40 text-white text-sm font-semibold inline-flex items-center gap-2 cursor-pointer"
                >
                  <UserPlus className="w-4 h-4" />
                  <span>Bagi Kelompok &amp; Simpan</span>
                </button>
              </div>
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-5 space-y-2.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label className="text-xs font-semibold text-slate-600">
                  Unggah / Tempel Data Kelompok (Tanggal &amp; Sesi)
                </label>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={downloadingTemplate}
                    onClick={() => handleDownloadTemplate('grouped')}
                    className="min-h-9 px-3 py-1.5 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 text-xs font-semibold text-teal-900 inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" />
                    <span>
                      {downloadingTemplate
                        ? 'Menyiapkan...'
                        : 'Unduh Template Blok (.xlsx)'}
                    </span>
                  </button>

                  <label className="min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-700 inline-flex items-center gap-1.5 cursor-pointer">
                    <Upload className="w-3.5 h-3.5" />
                    <span>Unggah .xlsx / .xls / .csv</span>
                    <input
                      type="file"
                      accept=".xlsx,.xls,.csv,.txt"
                      onChange={handleFileUpload}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>

              <textarea
                rows={9}
                value={groupedPaste}
                onChange={(e) => handleParsePasteGrouped(e.target.value)}
                placeholder={
                  'Tanggal\tSesi\tKelompok\tNo\tNIM\tNama Mahasiswa\tKelas\n2026-12-03\tSesi 1\tKelompok 1\t1\t202401001\tAulia Rahmawati\tKelas A\n2026-12-03\tSesi 1\tKelompok 1\t2\t202401002\tBima Pratama\tKelas A\n2026-12-03\tSesi 2\tKelompok 2\t1\t202401004\tDimas Saputra\tKelas B\n\n(Atau format blok: Kelompok 1 | 2026-12-03 | Sesi 1)'
                }
                className="w-full p-3 rounded-xl border border-slate-300 text-sm font-mono-tabular focus:outline-none focus:ring-2 focus:ring-teal-600"
              />
            </div>

            <div className="lg:col-span-7 flex flex-col justify-between border border-slate-200 rounded-xl p-4 bg-slate-50/70">
              <div className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-semibold text-slate-600">
                  <span>Pratinjau Hierarki (Tanggal → Sesi → Kelompok)</span>
                  <span className="font-mono-tabular text-teal-900">
                    {groupedPreviewHierarchy.length} tanggal · {parsedGroups.length} kelompok ·{' '}
                    {groupedTotalMembers} peserta
                  </span>
                </div>

                {groupedPreviewHierarchy.length === 0 ? (
                  <div className="py-12 text-center text-xs text-slate-400">
                    <Layers className="w-6 h-6 mx-auto mb-1.5 text-slate-300" />
                    Belum ada blok kelompok yang terbaca. Unggah file .xlsx/.xls/.csv atau tempel
                    data peserta beserta kolom Tanggal &amp; Sesi di sebelah kiri.
                  </div>
                ) : (
                  <div className="max-h-72 overflow-y-auto space-y-3 pr-1">
                    {groupedPreviewHierarchy.map((dateGroup) => (
                      <div
                        key={dateGroup.examDate}
                        className="border border-teal-200 rounded-xl bg-white overflow-hidden"
                      >
                        {/* Level 1: Tanggal */}
                        <div className="px-3 py-2 bg-teal-50/90 border-b border-teal-200 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2 text-xs font-bold text-teal-950">
                            <Calendar className="w-3.5 h-3.5 text-teal-700" />
                            <span>{formatIndonesianDate(dateGroup.examDate)}</span>
                            <span className="font-mono-tabular text-[11px] font-medium text-teal-700">
                              ({dateGroup.examDate})
                            </span>
                            <span
                              className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                dateGroup.fromFileDate
                                  ? 'bg-emerald-100 text-emerald-900'
                                  : 'bg-slate-200 text-slate-700'
                              }`}
                            >
                              {dateGroup.fromFileDate ? 'Tanggal dari File' : 'Bawaan Form'}
                            </span>
                          </div>
                          <span className="text-[11px] font-mono-tabular font-semibold text-teal-800">
                            {dateGroup.sessions.length} sesi · {dateGroup.groupCount} kelompok ·{' '}
                            {dateGroup.studentCount} mhs
                          </span>
                        </div>

                        {/* Level 2: Sesi */}
                        <div className="p-2.5 space-y-2.5 bg-slate-50/50">
                          {dateGroup.sessions.map((sessNode) => (
                            <div
                              key={`${dateGroup.examDate}-s${sessNode.sessionNumber}`}
                              className="border border-slate-200 rounded-lg bg-white overflow-hidden"
                            >
                              <div className="px-3 py-1.5 bg-slate-100/90 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2 text-xs">
                                <div className="flex items-center gap-2 font-bold text-slate-800">
                                  <span>Sesi {sessNode.sessionNumber}</span>
                                  <span
                                    className={`px-1.5 py-0.5 rounded text-[10px] font-semibold ${
                                      sessNode.fromFileSession
                                        ? 'bg-teal-100 text-teal-900'
                                        : 'bg-slate-200 text-slate-600'
                                    }`}
                                  >
                                    {sessNode.fromFileSession ? 'Sesi dari File' : 'Bawaan Form'}
                                  </span>
                                </div>
                                <span className="font-mono-tabular text-[11px] text-slate-600 font-semibold">
                                  {sessNode.blocks.length} kelompok · {sessNode.studentCount}{' '}
                                  mahasiswa
                                </span>
                              </div>

                              {/* Level 3: Kelompok */}
                              <div className="divide-y divide-slate-200">
                                {sessNode.blocks.map(({ block: blk }, blkIdx) => (
                                  <div key={`${blk.groupName}-${blkIdx}`}>
                                    <div className="px-3 py-1.5 bg-white flex items-center justify-between text-xs font-bold text-slate-800">
                                      <span>{blk.groupName}</span>
                                      <span className="font-mono-tabular text-teal-800">
                                        {blk.members.length} anggota
                                      </span>
                                    </div>
                                    <table className="w-full text-xs text-left border-collapse">
                                      <thead className="bg-slate-50 text-slate-500 border-y border-slate-100">
                                        <tr>
                                          <th className="px-2.5 py-1 w-10 text-center">No</th>
                                          <th className="px-2.5 py-1">NIM</th>
                                          <th className="px-2.5 py-1">Nama</th>
                                          <th className="px-2.5 py-1">Kelas</th>
                                        </tr>
                                      </thead>
                                      <tbody className="divide-y divide-slate-100">
                                        {blk.members.map((m, idx) => (
                                          <tr key={`${m.nim}-${idx}`}>
                                            <td className="px-2.5 py-1 text-center font-mono-tabular text-slate-400">
                                              {m.orderInGroup}
                                            </td>
                                            <td className="px-2.5 py-1 font-mono-tabular font-semibold text-slate-700 whitespace-nowrap">
                                              {m.nim}
                                            </td>
                                            <td className="px-2.5 py-1 text-slate-900">{m.name}</td>
                                            <td className="px-2.5 py-1 font-medium text-teal-800 whitespace-nowrap">
                                              {m.kelas || '-'}
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                ))}
                              </div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="pt-3 flex items-center justify-end">
                <button
                  type="submit"
                  disabled={busy || parsedGroups.length === 0}
                  className="min-h-11 px-5 py-2.5 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-40 text-white text-sm font-semibold inline-flex items-center gap-2 cursor-pointer"
                >
                  <UserPlus className="w-4 h-4" />
                  <span>
                    Simpan {parsedGroups.length} Kelompok ({groupedTotalMembers} Mhs) ke PocketBase
                  </span>
                </button>
              </div>
            </div>
          </div>
        )}

        {message && (
          <div
            className={`p-3 rounded-xl border text-sm ${
              message.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-red-50 border-red-200 text-red-800'
            }`}
          >
            {message.text}
          </div>
        )}
      </form>

      {/* Groups & Students List */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Users className="w-5 h-5 text-slate-600" />
            <h3 className="text-base font-bold text-slate-900">
              Daftar Kelompok {configs[prodiId].shortName}
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              type="date"
              value={filterExamDate}
              onChange={(e) => setFilterExamDate(e.target.value)}
              className="min-h-10 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-sm font-mono-tabular"
              title="Filter Tanggal Ujian"
            />
            {filterExamDate && (
              <button
                type="button"
                onClick={() => setFilterExamDate('')}
                className="min-h-10 px-3 py-1.5 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-semibold text-slate-600 cursor-pointer"
              >
                Semua Tanggal
              </button>
            )}
            <select
              value={filterSession}
              onChange={(e) => setFilterSession(Number(e.target.value))}
              className="min-h-10 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-sm font-medium"
            >
              <option value={0}>Semua Sesi (1–10)</option>
              {EXAM_SESSION_NUMBERS.map((num) => (
                <option key={num} value={num}>
                  Sesi {num}
                </option>
              ))}
            </select>

            {selectedGroupIds.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={handleRequestDeleteSelectedGroups}
                className="min-h-10 px-3.5 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Kosongkan Data Terpilih ({selectedGroupIds.length})</span>
              </button>
            )}

            {visibleGroups.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={handleRequestDeleteByDateSession}
                className="min-h-10 px-3.5 py-1.5 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 disabled:opacity-50 text-rose-700 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Trash2 className="w-3.5 h-3.5" />
                <span>Hapus Data per Tanggal / Sesi ({visibleGroups.length})</span>
              </button>
            )}
          </div>
        </div>

        {visibleGroups.length === 0 ? (
          <div className="py-12 text-center border border-dashed border-slate-200 rounded-xl text-sm text-slate-500">
            Belum ada kelompok mahasiswa untuk {configs[prodiId].name}. Silakan unggah daftar
            mahasiswa pada formulir di atas.
          </div>
        ) : (
          <div className="divide-y divide-slate-200 border border-slate-200 rounded-xl overflow-hidden bg-white">
            {visibleGroups.map((grp) => {
              const grpStudents = students
                .filter((s) => s.groupId === grp.id)
                .sort((a, b) => a.orderInGroup - b.orderInGroup);

              const distinctClasses = Array.from(
                new Set(grpStudents.map((s) => s.kelas).filter(Boolean))
              );

              const grpExamDate = isValidIsoDate(grp.examDate)
                ? grp.examDate!
                : isValidIsoDate(configs[prodiId].examDate)
                  ? configs[prodiId].examDate!
                  : '';
              const grpSession =
                typeof grp.sessionNumber === 'number' &&
                grp.sessionNumber >= 1 &&
                grp.sessionNumber <= 10
                  ? grp.sessionNumber
                  : 1;
              const isSavingSchedule = savingGroupId === grp.id;
              const isExpanded = Boolean(expandedGroupIds[grp.id]);

              return (
                <div key={grp.id} className="bg-white">
                  {/* Flat Clickable List Row */}
                  <div
                    role="button"
                    tabIndex={0}
                    aria-expanded={isExpanded}
                    onClick={() => toggleExpandGroup(grp.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        toggleExpandGroup(grp.id);
                      }
                    }}
                    className={`px-4 py-3 flex flex-col lg:flex-row lg:items-center justify-between gap-3 cursor-pointer transition-colors ${
                      isExpanded ? 'bg-teal-50/50' : 'hover:bg-slate-50'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <input
                        type="checkbox"
                        checked={selectedGroupIds.includes(grp.id)}
                        onClick={(e) => e.stopPropagation()}
                        onChange={() => toggleSelectGroup(grp.id)}
                        aria-label={`Pilih kelompok ${grp.name}`}
                        className="h-4 w-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500 cursor-pointer shrink-0"
                      />

                      <span className="text-slate-500 shrink-0">
                        {isExpanded ? (
                          <ChevronDown className="w-4 h-4 text-teal-700" />
                        ) : (
                          <ChevronRight className="w-4 h-4" />
                        )}
                      </span>

                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-sm font-bold text-slate-900">{grp.name}</span>
                          <span className="px-2 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-[11px] font-semibold text-teal-800">
                            {grpExamDate
                              ? `${formatIndonesianDate(grpExamDate)} · Sesi ${grpSession}`
                              : `Sesi ${grpSession}`}
                          </span>
                          <span className="px-2 py-0.5 rounded-md bg-slate-100 border border-slate-200 text-[11px] font-semibold text-slate-700">
                            1 Sirkuit (Stase 1–{configs[prodiId].stations.length})
                          </span>
                          <span className="text-xs font-mono-tabular font-semibold text-slate-600">
                            {grpStudents.length}/{grp.capacity} peserta
                          </span>
                          {distinctClasses.length > 0 && (
                            <span className="text-xs text-slate-500">
                              · {distinctClasses.join(', ')}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Per-group Schedule Controls & Delete Action */}
                    <div
                      className="flex flex-wrap items-center gap-2 shrink-0 pl-9 lg:pl-0"
                      onClick={(e) => e.stopPropagation()}
                    >
                      <Calendar className="w-3.5 h-3.5 text-teal-700 hidden sm:inline" />
                      <input
                        type="date"
                        value={dateDrafts[grp.id] ?? grpExamDate}
                        disabled={busy || isSavingSchedule}
                        onChange={(e) => {
                          const nextVal = e.target.value;
                          setDateDrafts((prev) => ({ ...prev, [grp.id]: nextVal }));
                          if (/^(19|20|21)\d{2}-\d{2}-\d{2}$/.test(nextVal)) {
                            void handleUpdateGroupSchedule(grp.id, nextVal, grpSession);
                          }
                        }}
                        onBlur={() => {
                          setDateDrafts((prev) => {
                            if (!(grp.id in prev)) return prev;
                            const next = { ...prev };
                            delete next[grp.id];
                            return next;
                          });
                        }}
                        aria-label={`Tanggal ujian ${grp.name}`}
                        className="px-2 py-1 rounded-lg border border-slate-300 bg-white text-xs font-mono-tabular text-slate-800"
                      />
                      <select
                        value={grpSession}
                        disabled={busy || isSavingSchedule}
                        onChange={(e) =>
                          void handleUpdateGroupSchedule(
                            grp.id,
                            grpExamDate,
                            Number(e.target.value)
                          )
                        }
                        aria-label={`Sesi ujian ${grp.name}`}
                        className="px-2 py-1 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-800"
                      >
                        {EXAM_SESSION_NUMBERS.map((num) => (
                          <option key={num} value={num}>
                            Sesi {num}
                          </option>
                        ))}
                      </select>
                      {isSavingSchedule && (
                        <span className="text-[11px] text-teal-800 font-medium">Menyimpan...</span>
                      )}
                      <button
                        type="button"
                        disabled={busy || isSavingSchedule}
                        onClick={() => handleDeleteGroup(grp.id)}
                        className="p-2 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50 cursor-pointer"
                        title="Hapus kelompok beserta pesertanya"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>

                  {/* Expandable Member List with Live Reorder, Swap, Replace & Attendance Controls */}
                  {isExpanded && (
                    <div className="border-t border-slate-200 bg-slate-50/60 px-4 py-3">
                      <LiveParticipantControlList
                        group={grp}
                        students={students}
                        scores={scores}
                        token={token}
                        onRefreshState={onRefreshState}
                        onDeleteStudent={handleDeleteStudent}
                        onFeedback={setMessage}
                      />
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <HardDeleteConfirmModal
        open={Boolean(deleteModal)}
        title={deleteModal?.title || 'Hapus Permanen dari PocketBase'}
        description={deleteModal?.description || ''}
        itemLabel={deleteModal?.itemLabel}
        requireBackup={Boolean(
          deleteModal &&
            (deleteModal.kind === 'session' ||
              deleteModal.kind === 'selected-groups' ||
              (modalImpact?.targetScores.length ?? 0) > 0)
        )}
        summary={
          deleteModal && modalImpact
            ? {
                scopeLabel: deleteModal.scopeLabel,
                groupsCount:
                  modalImpact.targetGroups.length > 0 ? modalImpact.targetGroups.length : undefined,
                studentsCount: modalImpact.targetStudents.length,
                scoresCount: modalImpact.targetScores.length,
                plottingCount:
                  modalImpact.targetPlotting.length > 0
                    ? modalImpact.targetPlotting.length
                    : undefined,
              }
            : undefined
        }
        showDeleteScoresOption={(modalImpact?.targetScores.length ?? 0) > 0}
        deleteScoresChecked={deleteScoresChecked}
        onToggleDeleteScores={setDeleteScoresChecked}
        onDownloadBackup={handleDownloadModalBackup}
        busy={busy}
        onCancel={() => !busy && setDeleteModal(null)}
        onConfirm={executeConfirmDelete}
      />
    </div>
  );
};
