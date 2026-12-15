import React, { useMemo, useState } from 'react';
import {
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Check,
  Trash2,
  UserMinus,
  UserRoundPen,
  X,
} from 'lucide-react';
import {
  ATTENDANCE_STATUS_OPTIONS,
  AttendanceStatus,
  Group,
  ScoreRecord,
  Student,
} from '../../types/osce';
import { isStudentAbsent } from '../../utils/osceHelpers';
import {
  saveReorderedStudentsToPocketBase,
  saveStudentAttendanceToPocketBase,
  saveStudentReplacementToPocketBase,
} from '../../services/pocketbaseSync';

interface LiveParticipantControlListProps {
  group: Group;
  students: Student[];
  scores?: ScoreRecord[];
  token: string;
  onRefreshState: () => Promise<void>;
  onDeleteStudent?: (studentId: string) => void;
  onFeedback?: (msg: { type: 'ok' | 'err'; text: string } | null) => void;
}

export const LiveParticipantControlList: React.FC<LiveParticipantControlListProps> = ({
  group,
  students,
  scores = [],
  token,
  onRefreshState,
  onDeleteStudent,
  onFeedback,
}) => {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [swapSourceId, setSwapSourceId] = useState<string | null>(null);
  const [noteDrafts, setNoteDrafts] = useState<Record<string, string>>({});
  const [replaceTarget, setReplaceTarget] = useState<Student | null>(null);
  const [replaceNim, setReplaceNim] = useState('');
  const [replaceName, setReplaceName] = useState('');
  const [replaceKelas, setReplaceKelas] = useState('');
  const [replaceReason, setReplaceReason] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const groupStudents = useMemo(
    () =>
      students
        .filter((s) => s.groupId === group.id)
        .sort((a, b) => a.orderInGroup - b.orderInGroup),
    [students, group.id]
  );

  const scoredStudentIds = useMemo(() => {
    const set = new Set<string>();
    for (const sc of scores) {
      if (sc.groupId === group.id && sc.validated) {
        set.add(sc.studentId);
      }
    }
    return set;
  }, [scores, group.id]);

  const notify = (msg: { type: 'ok' | 'err'; text: string } | null) => {
    setLocalError(msg?.type === 'err' ? msg.text : null);
    onFeedback?.(msg);
  };

  const handleSwapPair = async (studentIdA: string, studentIdB: string) => {
    setBusyId(studentIdA);
    notify(null);
    try {
      const res = await fetch('/api/admin/students/reorder', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          groupId: group.id,
          studentIdA,
          studentIdB,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        notify({ type: 'err', text: data.error || 'Gagal menukar urutan peserta.' });
        return;
      }

      const updatedStudents = (data.updatedStudents || []) as Student[];
      try {
        await saveReorderedStudentsToPocketBase(updatedStudents);
      } catch {
        // Non-fatal: WS already broadcasted real-time state; auto-sync covers any lag
      }

      setSwapSourceId(null);
      notify({
        type: 'ok',
        text: `Urutan peserta pada ${group.name} diperbarui dan disinkronkan real-time ke bilik penguji.`,
      });
      await onRefreshState();
    } catch {
      notify({ type: 'err', text: 'Gagal terhubung ke server saat mengubah urutan peserta.' });
    } finally {
      setBusyId(null);
    }
  };

  const handleMove = (index: number, direction: -1 | 1) => {
    const targetIdx = index + direction;
    if (targetIdx < 0 || targetIdx >= groupStudents.length) return;
    void handleSwapPair(groupStudents[index].id, groupStudents[targetIdx].id);
  };

  const handleToggleSwap = (studentId: string) => {
    if (!swapSourceId) {
      setSwapSourceId(studentId);
      return;
    }
    if (swapSourceId === studentId) {
      setSwapSourceId(null);
      return;
    }
    void handleSwapPair(swapSourceId, studentId);
  };

  const handleSaveAttendance = async (
    student: Student,
    nextStatus: AttendanceStatus,
    nextNote: string
  ) => {
    setBusyId(student.id);
    notify(null);
    try {
      const res = await fetch(`/api/admin/students/${student.id}/attendance`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          attendanceStatus: nextStatus,
          attendanceNote: nextNote.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        notify({ type: 'err', text: data.error || 'Gagal menyimpan status kehadiran peserta.' });
        return;
      }

      const updated = data.student as Student;
      try {
        await saveStudentAttendanceToPocketBase(updated);
      } catch {
        // Non-fatal; WS already synced tablets
      }
      setNoteDrafts((prev) => {
        if (!(student.id in prev)) return prev;
        const next = { ...prev };
        delete next[student.id];
        return next;
      });
      notify({
        type: 'ok',
        text:
          nextStatus === 'Hadir'
            ? `Status kehadiran ${updated.name} diatur ke Hadir.`
            : `${updated.name} ditandai "${nextStatus}" — layar penguji otomatis menampilkan penanda TIDAK HADIR.`,
      });
      await onRefreshState();
    } catch {
      notify({ type: 'err', text: 'Gagal terhubung ke server saat menyimpan kehadiran.' });
    } finally {
      setBusyId(null);
    }
  };

  const openReplaceModal = (st: Student) => {
    setLocalError(null);
    setReplaceTarget(st);
    setReplaceNim('');
    setReplaceName('');
    setReplaceKelas(st.kelas || '');
    setReplaceReason('');
  };

  const handleConfirmReplace = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!replaceTarget) return;
    if (!replaceNim.trim() || !replaceName.trim()) {
      setLocalError('NIM dan Nama Lengkap peserta pengganti wajib diisi.');
      return;
    }

    setBusyId(replaceTarget.id);
    setLocalError(null);
    try {
      const res = await fetch(`/api/admin/students/${replaceTarget.id}/replace`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          nim: replaceNim.trim(),
          name: replaceName.trim(),
          kelas: replaceKelas.trim(),
          reason: replaceReason.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setLocalError(data.error || 'Gagal mengganti peserta.');
        return;
      }

      const updated = data.student as Student;
      try {
        await saveStudentReplacementToPocketBase(updated);
      } catch {
        // Non-fatal; WS already synced tablets
      }
      setReplaceTarget(null);
      notify({
        type: 'ok',
        text: `Peserta nomor urut #${updated.orderInGroup} diganti menjadi ${updated.name} (${updated.nim}).`,
      });
      await onRefreshState();
    } catch {
      setLocalError('Gagal terhubung ke server saat mengganti peserta.');
    } finally {
      setBusyId(null);
    }
  };

  if (groupStudents.length === 0) {
    return (
      <div className="py-4 text-center text-xs text-slate-500">
        Belum ada mahasiswa pada kelompok ini.
      </div>
    );
  }

  return (
    <div className="space-y-2.5">
      {swapSourceId && (
        <div className="px-3 py-2 rounded-lg bg-teal-50 border border-teal-200 text-xs text-teal-900 flex items-center justify-between gap-2">
          <span>
            Mode Tukar Urutan aktif: klik tombol <strong>Tukar ke Sini</strong> pada baris
            peserta tujuan.
          </span>
          <button
            type="button"
            onClick={() => setSwapSourceId(null)}
            className="font-bold text-teal-800 hover:underline cursor-pointer"
          >
            Batal Tukar
          </button>
        </div>
      )}

      {localError && !replaceTarget && (
        <div className="px-3 py-2 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800">
          {localError}
        </div>
      )}

      <div className="overflow-x-auto border border-slate-200 rounded-xl bg-white">
        <table className="w-full text-xs text-left border-collapse">
          <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
            <tr>
              <th className="px-2.5 py-2.5 text-center w-28">Urut / Geser</th>
              <th className="px-3 py-2.5">NIM</th>
              <th className="px-3 py-2.5 min-w-44">Nama Mahasiswa</th>
              <th className="px-2.5 py-2.5">Kelas</th>
              <th className="px-3 py-2.5 min-w-52">Status Kehadiran</th>
              <th className="px-3 py-2.5 min-w-44">Keterangan / Alasan</th>
              <th className="px-2.5 py-2.5 text-right whitespace-nowrap">Aksi Live</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100 text-xs">
            {groupStudents.map((st, idx) => {
              const absent = isStudentAbsent(st);
              const statusVal: AttendanceStatus = st.attendanceStatus || 'Hadir';
              const savedNote = st.attendanceNote || '';
              const draftNote = st.id in noteDrafts ? noteDrafts[st.id] : savedNote;
              const isRowBusy = busyId === st.id;
              const isSwapSource = swapSourceId === st.id;
              const hasValidatedScore = scoredStudentIds.has(st.id);

              return (
                <tr
                  key={st.id}
                  className={
                    isSwapSource
                      ? 'bg-teal-50/70'
                      : absent
                        ? 'bg-rose-50/40'
                        : 'hover:bg-slate-50/60'
                  }
                >
                  <td className="px-2.5 py-2 whitespace-nowrap">
                    <div className="flex items-center justify-center gap-1">
                      <span className="font-mono-tabular font-bold text-slate-700 w-5 text-center">
                        {st.orderInGroup}
                      </span>
                      <button
                        type="button"
                        disabled={Boolean(busyId) || idx === 0}
                        onClick={() => handleMove(idx, -1)}
                        title="Naikkan urutan"
                        className="p-1 rounded border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowUp className="w-3 h-3" />
                      </button>
                      <button
                        type="button"
                        disabled={Boolean(busyId) || idx === groupStudents.length - 1}
                        onClick={() => handleMove(idx, 1)}
                        title="Turunkan urutan"
                        className="p-1 rounded border border-slate-200 bg-white hover:bg-slate-100 disabled:opacity-30 cursor-pointer"
                      >
                        <ArrowDown className="w-3 h-3" />
                      </button>
                    </div>
                  </td>

                  <td className="px-3 py-2 font-mono-tabular font-semibold text-slate-800 whitespace-nowrap">
                    <div>{st.nim}</div>
                    {st.replacedFromNim && (
                      <div className="text-[10px] font-normal text-slate-500">
                        Ex: {st.replacedFromNim}
                      </div>
                    )}
                  </td>

                  <td className="px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-slate-900">{st.name}</span>
                      {absent && (
                        <span className="px-1.5 py-0.5 rounded bg-rose-100 border border-rose-300 text-[10px] font-bold text-rose-800 inline-flex items-center gap-1">
                          <UserMinus className="w-3 h-3" />
                          <span>TIDAK HADIR</span>
                        </span>
                      )}
                      {st.replacedFromName && (
                        <span className="px-1.5 py-0.5 rounded bg-amber-100 border border-amber-300 text-[10px] font-semibold text-amber-900">
                          Pengganti
                        </span>
                      )}
                      {hasValidatedScore && (
                        <span className="px-1.5 py-0.5 rounded bg-emerald-50 border border-emerald-200 text-[10px] font-semibold text-emerald-700 inline-flex items-center gap-0.5">
                          <Check className="w-2.5 h-2.5" />
                          <span>Dinilai</span>
                        </span>
                      )}
                    </div>
                    {st.replacedFromName && (
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        Menggantikan: {st.replacedFromName}
                        {st.replacementReason ? ` · ${st.replacementReason}` : ''}
                      </div>
                    )}
                  </td>

                  <td className="px-2.5 py-2 font-medium text-teal-800 whitespace-nowrap">
                    {st.kelas || '-'}
                  </td>

                  <td className="px-3 py-2">
                    <select
                      disabled={isRowBusy}
                      value={statusVal}
                      onChange={(e) =>
                        void handleSaveAttendance(
                          st,
                          e.target.value as AttendanceStatus,
                          draftNote
                        )
                      }
                      aria-label={`Status kehadiran ${st.name}`}
                      className={`w-full min-h-8 px-2 py-1 rounded-lg border text-xs font-semibold ${
                        absent
                          ? 'border-rose-300 bg-rose-50 text-rose-900'
                          : 'border-slate-300 bg-white text-slate-800'
                      }`}
                    >
                      {ATTENDANCE_STATUS_OPTIONS.map((opt) => (
                        <option key={opt} value={opt}>
                          {opt}
                        </option>
                      ))}
                    </select>
                  </td>

                  <td className="px-3 py-2">
                    <input
                      type="text"
                      disabled={isRowBusy}
                      value={draftNote}
                      onChange={(e) =>
                        setNoteDrafts((prev) => ({ ...prev, [st.id]: e.target.value }))
                      }
                      onBlur={() => {
                        if (draftNote.trim() !== savedNote.trim()) {
                          void handleSaveAttendance(st, statusVal, draftNote);
                        }
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          if (draftNote.trim() !== savedNote.trim()) {
                            void handleSaveAttendance(st, statusVal, draftNote);
                          }
                        }
                      }}
                      placeholder="Catatan singkat (mis. Sakit)"
                      maxLength={240}
                      className="w-full min-h-8 px-2.5 py-1 rounded-lg border border-slate-300 bg-white text-xs"
                    />
                  </td>

                  <td className="px-2.5 py-2 text-right whitespace-nowrap">
                    <div className="inline-flex items-center gap-1.5">
                      <button
                        type="button"
                        disabled={Boolean(busyId)}
                        onClick={() => handleToggleSwap(st.id)}
                        className={`min-h-8 px-2 py-1 rounded-lg border text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer ${
                          isSwapSource
                            ? 'border-teal-700 bg-teal-700 text-white'
                            : swapSourceId
                              ? 'border-amber-400 bg-amber-50 hover:bg-amber-100 text-amber-900'
                              : 'border-slate-300 bg-white hover:bg-slate-100 text-slate-700'
                        }`}
                      >
                        <ArrowLeftRight className="w-3 h-3" />
                        <span>
                          {isSwapSource
                            ? 'Batal'
                            : swapSourceId
                              ? 'Tukar ke Sini'
                              : 'Tukar'}
                        </span>
                      </button>

                      <button
                        type="button"
                        disabled={Boolean(busyId)}
                        onClick={() => openReplaceModal(st)}
                        className="min-h-8 px-2 py-1 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                        title="Ganti peserta ini dengan mahasiswa pengganti"
                      >
                        <UserRoundPen className="w-3 h-3" />
                        <span>Ganti Peserta</span>
                      </button>

                      {onDeleteStudent && (
                        <button
                          type="button"
                          disabled={Boolean(busyId)}
                          onClick={() => onDeleteStudent(st.id)}
                          className="p-1.5 rounded text-slate-400 hover:text-red-600 cursor-pointer"
                          title="Hapus peserta"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {/* Modal Ganti Peserta */}
      {replaceTarget && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-[1px] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-replace-student-title"
        >
          <form
            onSubmit={handleConfirmReplace}
            className="bg-white border border-slate-200 rounded-2xl max-w-md w-full p-5 space-y-4 shadow-xl"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 id="modal-replace-student-title" className="text-base font-bold text-slate-900">
                  Ganti Peserta Nomor Urut #{replaceTarget.orderInGroup}
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Peserta awal: {replaceTarget.name} ({replaceTarget.nim}) · {group.name}
                </p>
              </div>
              <button
                type="button"
                disabled={Boolean(busyId)}
                onClick={() => setReplaceTarget(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
                aria-label="Tutup modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {localError && (
              <div className="p-2.5 rounded-lg bg-rose-50 border border-rose-200 text-xs text-rose-800">
                {localError}
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  NIM Peserta Pengganti
                </label>
                <input
                  type="text"
                  required
                  value={replaceNim}
                  onChange={(e) => setReplaceNim(e.target.value)}
                  placeholder="mis. P1337430122045"
                  maxLength={40}
                  className="w-full min-h-10 px-3 py-2 rounded-xl border border-slate-300 font-mono-tabular text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Nama Lengkap Peserta Pengganti
                </label>
                <input
                  type="text"
                  required
                  value={replaceName}
                  onChange={(e) => setReplaceName(e.target.value)}
                  placeholder="Nama lengkap mahasiswa pengganti"
                  maxLength={140}
                  className="w-full min-h-10 px-3 py-2 rounded-xl border border-slate-300 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Kelas (Opsional)
                </label>
                <input
                  type="text"
                  value={replaceKelas}
                  onChange={(e) => setReplaceKelas(e.target.value)}
                  placeholder="mis. Reguler A"
                  maxLength={60}
                  className="w-full min-h-10 px-3 py-2 rounded-xl border border-slate-300 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  Alasan Penggantian (Opsional)
                </label>
                <input
                  type="text"
                  value={replaceReason}
                  onChange={(e) => setReplaceReason(e.target.value)}
                  placeholder="mis. Tukar sesi susulan / peserta awal sakit"
                  maxLength={240}
                  className="w-full min-h-10 px-3 py-2 rounded-xl border border-slate-300 text-sm"
                />
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                disabled={Boolean(busyId)}
                onClick={() => setReplaceTarget(null)}
                className="min-h-10 px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-700 text-xs font-semibold cursor-pointer"
              >
                Batal
              </button>
              <button
                type="submit"
                disabled={Boolean(busyId)}
                className="min-h-10 px-4 py-2 rounded-xl bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-xs font-semibold cursor-pointer"
              >
                {busyId ? 'Menyimpan...' : 'Simpan Pengganti'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
