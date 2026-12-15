import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Database,
  FileSpreadsheet,
  Loader2,
  ShieldAlert,
  Trash2,
  X,
} from 'lucide-react';

export interface HardDeleteSummary {
  scopeLabel?: string;
  groupsCount?: number;
  studentsCount?: number;
  scoresCount?: number;
  questionsCount?: number;
  plottingCount?: number;
  feedbackCount?: number;
}

interface HardDeleteConfirmModalProps {
  open: boolean;
  title: string;
  description: string;
  itemLabel?: string;
  requireBackup?: boolean;
  summary?: HardDeleteSummary;
  showDeleteScoresOption?: boolean;
  deleteScoresChecked?: boolean;
  onToggleDeleteScores?: (checked: boolean) => void;
  onDownloadBackup?: () => string | void;
  onConfirm: (meta: { backupDownloaded: boolean }) => Promise<void> | void;
  onCancel: () => void;
  busy?: boolean;
}

export const HardDeleteConfirmModal: React.FC<HardDeleteConfirmModalProps> = ({
  open,
  title,
  description,
  itemLabel,
  requireBackup = false,
  summary,
  showDeleteScoresOption = false,
  deleteScoresChecked = true,
  onToggleDeleteScores,
  onDownloadBackup,
  onConfirm,
  onCancel,
  busy = false,
}) => {
  const [backupDownloaded, setBackupDownloaded] = useState(false);
  const [downloadedFilename, setDownloadedFilename] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(false);

  useEffect(() => {
    if (open) {
      setBackupDownloaded(false);
      setDownloadedFilename(null);
      setAcknowledged(false);
    }
  }, [open, title, itemLabel]);

  if (!open) return null;

  const handleDownloadClick = () => {
    if (!onDownloadBackup) return;
    const fname = onDownloadBackup();
    setBackupDownloaded(true);
    setDownloadedFilename(typeof fname === 'string' && fname ? fname : 'Backup_OSCE.xlsx');
  };

  const canExecuteDelete = !busy && (!requireBackup || backupDownloaded || acknowledged);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4"
      role="dialog"
      aria-modal="true"
      aria-labelledby="hard-delete-modal-title"
    >
      <div className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-xl overflow-hidden animate-in fade-in zoom-in-95 duration-150">
        {/* Header */}
        <div className="px-5 py-4 bg-rose-50 border-b border-rose-200 flex items-start justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-rose-600 text-white flex items-center justify-center shrink-0 shadow-xs">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h3
                id="hard-delete-modal-title"
                className="text-base font-bold text-rose-950 leading-snug"
              >
                {title}
              </h3>
              <p className="text-xs text-rose-800 mt-0.5 flex items-center gap-1.5">
                <Database className="w-3.5 h-3.5 shrink-0" />
                <span>Sinkronisasi Hapus Permanen (Hard Delete) ke PocketBase</span>
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="p-1.5 rounded-lg text-rose-700 hover:bg-rose-100 disabled:opacity-40 cursor-pointer"
            aria-label="Tutup dialog"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-5 space-y-4 max-h-[75vh] overflow-y-auto">
          <p className="text-sm text-slate-700 leading-relaxed">{description}</p>

          {itemLabel && (
            <div className="px-3.5 py-2.5 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-700">
              <span className="font-semibold text-slate-500 uppercase tracking-wider text-[10px] block mb-0.5">
                Target Penghapusan Permanen
              </span>
              <span className="font-bold text-slate-900">{itemLabel}</span>
            </div>
          )}

          {/* Impact Summary Grid */}
          {summary && (
            <div className="rounded-xl border border-amber-200 bg-amber-50/70 p-3.5 space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-bold text-amber-900 flex items-center gap-1.5">
                  <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                  Ringkasan Data yang Akan Dihapus Permanen dari PocketBase
                </span>
                {summary.scopeLabel && (
                  <span className="text-[11px] font-semibold px-2 py-0.5 rounded-md bg-white border border-amber-200 text-amber-800">
                    {summary.scopeLabel}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                {typeof summary.groupsCount === 'number' && (
                  <div className="bg-white rounded-lg border border-amber-200/80 px-3 py-2">
                    <div className="text-[11px] text-slate-500">Kelompok</div>
                    <div className="text-lg font-extrabold text-slate-900">
                      {summary.groupsCount}
                    </div>
                  </div>
                )}
                {typeof summary.studentsCount === 'number' && (
                  <div className="bg-white rounded-lg border border-amber-200/80 px-3 py-2">
                    <div className="text-[11px] text-slate-500">Peserta</div>
                    <div className="text-lg font-extrabold text-slate-900">
                      {summary.studentsCount}
                    </div>
                  </div>
                )}
                {typeof summary.scoresCount === 'number' && (
                  <div className="bg-white rounded-lg border border-rose-200 px-3 py-2">
                    <div className="text-[11px] text-rose-600 font-medium">Rekaman Nilai</div>
                    <div className="text-lg font-extrabold text-rose-700">
                      {summary.scoresCount}
                    </div>
                  </div>
                )}
                {typeof summary.questionsCount === 'number' && (
                  <div className="bg-white rounded-lg border border-amber-200/80 px-3 py-2">
                    <div className="text-[11px] text-slate-500">Paket Soal</div>
                    <div className="text-lg font-extrabold text-slate-900">
                      {summary.questionsCount}
                    </div>
                  </div>
                )}
                {typeof summary.plottingCount === 'number' && (
                  <div className="bg-white rounded-lg border border-amber-200/80 px-3 py-2">
                    <div className="text-[11px] text-slate-500">Slot Plotting</div>
                    <div className="text-lg font-extrabold text-slate-900">
                      {summary.plottingCount}
                    </div>
                  </div>
                )}
                {typeof summary.feedbackCount === 'number' && (
                  <div className="bg-white rounded-lg border border-amber-200/80 px-3 py-2">
                    <div className="text-[11px] text-slate-500">Evaluasi Soal</div>
                    <div className="text-lg font-extrabold text-slate-900">
                      {summary.feedbackCount}
                    </div>
                  </div>
                )}
              </div>
            </div>
          )}

          {/* Optional Cascade Checkbox for Scores */}
          {showDeleteScoresOption && onToggleDeleteScores && (
            <label className="flex items-start gap-2.5 p-3 rounded-xl border border-slate-200 bg-slate-50 cursor-pointer hover:bg-slate-100/80 transition-colors">
              <input
                type="checkbox"
                checked={deleteScoresChecked}
                onChange={(e) => onToggleDeleteScores(e.target.checked)}
                disabled={busy}
                className="mt-0.5 h-4 w-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500"
              />
              <span className="text-xs text-slate-700 leading-relaxed">
                <strong className="text-slate-900">
                  Turut hapus seluruh rekaman nilai ujian (scores) & notifikasi terkait di PocketBase
                </strong>
                <span className="block text-slate-500 mt-0.5">
                  Direkomendasikan saat membersihkan sesi lampau agar penyimpanan PocketBase tetap bersih dan tidak meninggalkan nilai yatim.
                </span>
              </span>
            </label>
          )}

          {/* Two-Step Backup-First Safety Gate */}
          {requireBackup && (
            <div className="rounded-xl border-2 border-emerald-200 bg-emerald-50/60 p-4 space-y-3">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <span className="inline-block text-[10px] font-extrabold uppercase tracking-wider text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded-md mb-1">
                    Langkah 1 — Pengaman Arsip Wajib
                  </span>
                  <p className="text-xs text-emerald-950 leading-relaxed">
                    Unduh arsip Excel (<strong>.xlsx</strong>) berisi 3 lembar lengkap:{' '}
                    <strong>Matriks Rekap Nilai</strong>,{' '}
                    <strong>Detail Nilai Stase &amp; Global</strong>, dan{' '}
                    <strong>Evaluasi &amp; Catatan Penguji</strong> sebelum menghapus data secara permanen.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={handleDownloadClick}
                disabled={busy || !onDownloadBackup}
                className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold shadow-xs flex items-center justify-center gap-2 transition-colors disabled:opacity-50 cursor-pointer"
              >
                <FileSpreadsheet className="w-4 h-4 shrink-0" />
                <span>1. Unduh Backup Rekap Nilai (.xlsx) Terlebih Dahulu</span>
              </button>

              {backupDownloaded && (
                <div className="flex items-center gap-2 text-xs font-semibold text-emerald-800 bg-white border border-emerald-200 rounded-lg px-3 py-2">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
                  <span className="truncate">
                    Backup Excel terunduh: <span className="font-mono">{downloadedFilename}</span>
                  </span>
                </div>
              )}

              <label className="flex items-start gap-2.5 pt-1 cursor-pointer">
                <input
                  type="checkbox"
                  checked={acknowledged}
                  onChange={(e) => setAcknowledged(e.target.checked)}
                  disabled={busy}
                  className="mt-0.5 h-4 w-4 rounded border-emerald-400 text-emerald-600 focus:ring-emerald-500"
                />
                <span className="text-xs text-slate-700 leading-snug">
                  Saya sudah mengunduh arsip Excel dan memahami data di PocketBase akan dihapus permanen (tidak dapat dikembalikan).
                </span>
              </label>
            </div>
          )}

          {!requireBackup && (
            <div className="px-3.5 py-2.5 rounded-xl bg-rose-50/70 border border-rose-200 text-xs text-rose-800 flex items-start gap-2">
              <AlertTriangle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
              <span>
                Tindakan ini akan menghapus rekaman langsung dari PocketBase secara permanen dan tidak dapat dibatalkan.
              </span>
            </div>
          )}
        </div>

        {/* Footer Actions */}
        <div className="px-5 py-3.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-end gap-2.5">
          <button
            type="button"
            onClick={onCancel}
            disabled={busy}
            className="px-4 py-2 rounded-xl border border-slate-300 bg-white hover:bg-slate-100 text-slate-700 text-sm font-semibold transition-colors disabled:opacity-50 cursor-pointer"
          >
            Batal
          </button>
          <button
            type="button"
            onClick={() => onConfirm({ backupDownloaded })}
            disabled={!canExecuteDelete}
            className="px-4 py-2 rounded-xl bg-rose-600 hover:bg-rose-700 disabled:bg-slate-300 disabled:text-slate-500 text-white text-sm font-bold shadow-xs flex items-center gap-2 transition-colors cursor-pointer disabled:cursor-not-allowed"
          >
            {busy ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Menghapus dari PocketBase...</span>
              </>
            ) : (
              <>
                <Trash2 className="w-4 h-4" />
                <span>
                  {requireBackup
                    ? '2. Hapus Permanen dari PocketBase'
                    : 'Hapus Permanen dari PocketBase'}
                </span>
              </>
            )}
          </button>
        </div>
      </div>
    </div>
  );
};
