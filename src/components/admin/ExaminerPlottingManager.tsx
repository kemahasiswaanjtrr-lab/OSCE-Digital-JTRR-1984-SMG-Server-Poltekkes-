import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Calendar,
  Check,
  CheckCircle2,
  ChevronDown,
  CloudUpload,
  Coffee,
  Download,
  FileSpreadsheet,
  KeyRound,
  Plus,
  Search,
  Trash2,
  Upload,
  UserCheck,
  X,
} from 'lucide-react';
import {
  ExaminerPlottingSchedule,
  ExaminerPublic,
  Group,
  PlottingAssignment,
  ProdiConfig,
  ProdiId,
  StationConfig,
} from '../../types/osce';
import {
  buildRotationSequence,
  getItemExamDate,
  getItemSessionNumber,
  isValidIsoDate,
  normalizeEnabledSessions,
  parseDelimitedExaminers,
  sortGroupsChronologically,
} from '../../utils/osceHelpers';
import {
  batchSaveExaminersAndPlottingToPocketBase,
  hardDeleteExaminerCascadeInPocketBase,
  hardDeleteExaminerPlottingInPocketBase,
  hardDeletePlottingSlotInPocketBase,
  saveExaminerPlottingToPocketBase,
  saveSinglePlottingSlotToPocketBase,
} from '../../services/pocketbaseSync';
import {
  ParsedPlottingPreview,
  exportExaminerPlottingTemplateExcel,
  parseAndValidatePlottingFile,
} from '../../utils/plottingExcel';
import { enqueueOfflineItem } from '../../services/offlineSyncQueue';
import { HardDeleteConfirmModal } from './HardDeleteConfirmModal';
import { LiveStationExaminerPanel } from './LiveStationExaminerPanel';

interface ScheduleOption {
  key: string; // `${examDate}|${sessionNumber}|${groupId}` or `${examDate}|${sessionNumber}` when no groups
  baseKey: string; // `${examDate}|${sessionNumber}`
  examDate: string;
  sessionNumber: number;
  groupId?: string;
  groupName?: string;
  label: string; // e.g. "07 Des 2026 · Sesi 1 · Kelompok 1"
  shortLabel: string; // e.g. "07 Des · S1 · Kelompok 1"
  circuitBadge: string; // e.g. "Sirkuit 1/2" or "1 Set Stase"
}

function formatShortIndonesianDate(isoDate: string): string {
  const clean = String(isoDate || '').trim();
  if (!isValidIsoDate(clean)) return clean || 'Tanpa Tanggal';
  const [yStr, mStr, dStr] = clean.split('-');
  const dt = new Date(Number(yStr), Number(mStr) - 1, Number(dStr));
  if (Number.isNaN(dt.getTime())) return clean;
  return dt.toLocaleDateString('id-ID', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
}

function formatScheduleKeyLabel(key: string): string {
  const [datePart, sessPart] = key.split('|');
  const sess = Number(sessPart) || 1;
  if (isValidIsoDate(datePart)) {
    return `${formatShortIndonesianDate(datePart)} · Sesi ${sess}`;
  }
  return `Sesi ${sess}`;
}

function formatCompactDateTab(isoDate: string): string {
  const clean = String(isoDate || '').trim();
  if (!isValidIsoDate(clean)) return clean || 'Jadwal';
  const [yStr, mStr, dStr] = clean.split('-');
  const dt = new Date(Number(yStr), Number(mStr) - 1, Number(dStr));
  if (Number.isNaN(dt.getTime())) return clean;
  return dt.toLocaleDateString('id-ID', { day: '2-digit', month: 'short' });
}

interface ParsedScheduleKey {
  baseKey: string; // `${examDate}|${sessionNumber}`
  examDate: string;
  sessionNumber: number;
  stationId: string;
}

function parseScheduleKey(rawKey: string, fallbackStationId = ''): ParsedScheduleKey {
  const parts = String(rawKey || '').trim().split('|');
  const examDate = isValidIsoDate(parts[0]) ? parts[0].trim() : '';
  const sessionNumber = Number(parts[1]) || 1;
  const stationId = (parts[2] || '').trim() || fallbackStationId;
  return {
    baseKey: `${examDate}|${sessionNumber}`,
    examDate,
    sessionNumber,
    stationId,
  };
}

function encodeScheduleKey(baseKey: string, stationId?: string): string {
  const cleanSt = String(stationId || '').trim();
  return cleanSt ? `${baseKey}|${cleanSt}`.slice(0, 40) : baseKey;
}

interface ScheduleMultiSelectDropdownProps {
  options: ScheduleOption[];
  selectedKeys: string[];
  disabled?: boolean;
  onChange: (nextKeys: string[]) => void;
}

const ScheduleMultiSelectDropdown: React.FC<ScheduleMultiSelectDropdownProps> = ({
  options,
  selectedKeys,
  disabled = false,
  onChange,
}) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [open]);

  const selectedSet = useMemo(() => new Set(selectedKeys), [selectedKeys]);
  const optionByKey = useMemo(() => new Map(options.map((o) => [o.key, o])), [options]);

  const toggleKey = (key: string) => {
    const targetOpt = optionByKey.get(key);
    if (selectedSet.has(key)) {
      onChange(selectedKeys.filter((k) => k !== key));
      return;
    }
    // Enforce 1 Kelompok = 1 Set Stase: an examiner can only guard 1 group circuit per (examDate, sessionNumber)
    const filtered = selectedKeys.filter((k) => {
      const existingOpt = optionByKey.get(k);
      if (!existingOpt || !targetOpt) return true;
      return existingOpt.baseKey !== targetOpt.baseKey;
    });
    onChange([...filtered, key]);
  };

  const selectAllNonConflicting = () => {
    const picked: string[] = [];
    const seenBase = new Set<string>();
    for (const opt of options) {
      if (seenBase.has(opt.baseKey)) continue;
      seenBase.add(opt.baseKey);
      picked.push(opt.key);
    }
    onChange(picked);
  };

  const summaryText = useMemo(() => {
    if (selectedKeys.length === 0) return 'Pilih Sirkuit Kelompok & Sesi...';
    const labels = selectedKeys.map((k) => {
      const opt = optionByKey.get(k);
      return opt ? opt.label : formatScheduleKeyLabel(k);
    });
    if (labels.length <= 2) return labels.join(', ');
    return `${labels[0]} (+${labels.length - 1} sirkuit)`;
  }, [selectedKeys, optionByKey]);

  return (
    <div ref={containerRef} className="relative w-full">
      <button
        type="button"
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        className={`w-full min-h-10 px-3 py-1.5 rounded-lg border text-left text-xs font-medium flex items-center justify-between gap-2 transition-colors cursor-pointer ${
          selectedKeys.length > 0
            ? 'border-teal-300 bg-teal-50/40 text-slate-900 hover:bg-teal-50'
            : 'border-slate-300 bg-white text-slate-500 hover:bg-slate-50'
        } disabled:opacity-50`}
      >
        <span className="inline-flex items-center gap-1.5 min-w-0">
          <Calendar className="w-3.5 h-3.5 text-teal-700 shrink-0" />
          <span className="truncate">{summaryText}</span>
        </span>
        <span className="inline-flex items-center gap-1 shrink-0">
          {selectedKeys.length > 0 && (
            <span className="px-1.5 py-0.5 rounded bg-teal-700 text-white text-[10px] font-bold font-mono-tabular">
              {selectedKeys.length}
            </span>
          )}
          <ChevronDown
            className={`w-3.5 h-3.5 text-slate-500 transition-transform ${open ? 'rotate-180' : ''}`}
          />
        </span>
      </button>

      {open && (
        <div className="absolute left-0 right-0 mt-1 z-40 rounded-xl border border-slate-200 bg-white shadow-lg p-2 space-y-1.5 min-w-[300px]">
          <div className="flex items-center justify-between gap-2 px-1.5 pb-1 border-b border-slate-100">
            <span className="text-[11px] font-bold text-slate-700">
              Pilih Sirkuit Kelompok &amp; Sesi
            </span>
            <div className="inline-flex items-center gap-2 text-[11px]">
              <button
                type="button"
                onClick={selectAllNonConflicting}
                className="text-teal-700 hover:text-teal-900 font-semibold cursor-pointer"
              >
                Pilih per Sesi
              </button>
              <span className="text-slate-300">|</span>
              <button
                type="button"
                onClick={() => onChange([])}
                className="text-slate-500 hover:text-red-700 font-semibold cursor-pointer"
              >
                Kosongkan
              </button>
            </div>
          </div>

          <div className="px-1.5 text-[10px] text-teal-800 bg-teal-50/70 border border-teal-100 rounded-md py-1">
            Aturan: <strong>1 Kelompok = 1 Sirkuit Stase</strong> (1 penguji maks. 1 kelompok per sesi).
          </div>

          <div className="max-h-56 overflow-y-auto space-y-0.5 pr-0.5">
            {options.length === 0 ? (
              <div className="px-2 py-3 text-center text-xs text-slate-400">
                Belum ada jadwal kelompok &amp; sesi tersedia.
              </div>
            ) : (
              options.map((opt) => {
                const checked = selectedSet.has(opt.key);
                return (
                  <label
                    key={opt.key}
                    className={`flex items-center justify-between gap-2 px-2 py-2 rounded-lg text-xs cursor-pointer transition-colors ${
                      checked ? 'bg-teal-50 text-teal-900 font-semibold' : 'hover:bg-slate-50 text-slate-700'
                    }`}
                  >
                    <span className="flex items-center gap-2 min-w-0">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => toggleKey(opt.key)}
                        className="w-4 h-4 rounded border-slate-300 text-teal-700 focus:ring-teal-600 cursor-pointer shrink-0"
                      />
                      <span className="truncate">{opt.label}</span>
                    </span>
                    <span className="text-[10px] font-semibold px-1.5 py-0.5 rounded bg-slate-100 text-slate-600 shrink-0">
                      {opt.circuitBadge}
                    </span>
                  </label>
                );
              })
            )}
          </div>
        </div>
      )}
    </div>
  );
};

interface StationChecklistDropdownProps {
  stations: StationConfig[];
  selectedSlotKeys: string[];
  optionByKey: Map<string, ScheduleOption>;
  stationBySlotKey: Record<string, string>;
  fallbackStationId: string;
  occupiedBySlotStation: Map<string, string>;
  disabled?: boolean;
  onSelectStationForSlot: (slotKey: string, stationId: string) => void;
  onApplyStationToAllSlots: (stationId: string) => void;
}

const StationChecklistDropdown: React.FC<StationChecklistDropdownProps> = ({
  stations,
  selectedSlotKeys,
  optionByKey,
  stationBySlotKey,
  fallbackStationId,
  occupiedBySlotStation,
  disabled = false,
  onSelectStationForSlot,
  onApplyStationToAllSlots,
}) => {
  const [open, setOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement | null>(null);

  const [activeSlotKey, setActiveSlotKey] = useState<string>(() => selectedSlotKeys[0] || '');

  useEffect(() => {
    if (selectedSlotKeys.length === 0) {
      setActiveSlotKey('');
    } else if (!selectedSlotKeys.includes(activeSlotKey)) {
      setActiveSlotKey(selectedSlotKeys[0]);
    }
  }, [selectedSlotKeys, activeSlotKey]);

  useEffect(() => {
    if (!open) return;
    const handleOutside = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [open]);

  const stationById = useMemo(() => new Map(stations.map((s) => [s.id, s])), [stations]);

  const activeStationId = useMemo(() => {
    if (selectedSlotKeys.length === 0) return fallbackStationId;
    return stationBySlotKey[activeSlotKey] || fallbackStationId;
  }, [selectedSlotKeys.length, stationBySlotKey, activeSlotKey, fallbackStationId]);

  const checkedCount = selectedSlotKeys.length;

  const summaryStationsLabel = useMemo(() => {
    if (checkedCount === 0) {
      const st = stationById.get(fallbackStationId);
      return st ? `Stase ${st.order}` : 'Pilih Stase...';
    }
    const orders: number[] = [];
    const seen = new Set<string>();
    for (const sk of selectedSlotKeys) {
      const stId = stationBySlotKey[sk] || fallbackStationId;
      if (!stId || seen.has(stId)) continue;
      seen.add(stId);
      const st = stationById.get(stId);
      if (st) orders.push(st.order);
    }
    if (orders.length === 0) return 'Pilih Stase...';
    orders.sort((a, b) => a - b);
    return orders.map((o) => `Stase ${o}`).join(', ');
  }, [checkedCount, selectedSlotKeys, stationBySlotKey, fallbackStationId, stationById]);

  const tooltipBreakdown = useMemo(() => {
    if (selectedSlotKeys.length === 0) return `Pilih stase (1–${stations.length}) bertugas`;
    return selectedSlotKeys
      .map((sk) => {
        const stId = stationBySlotKey[sk] || fallbackStationId;
        const st = stationById.get(stId);
        const opt = optionByKey.get(sk);
        const slotLabel = opt ? opt.shortLabel : formatScheduleKeyLabel(sk);
        return `${slotLabel}: ${st ? `Stase ${st.order}` : 'Belum dipilih'}`;
      })
      .join(' | ');
  }, [selectedSlotKeys, stationBySlotKey, fallbackStationId, stationById, optionByKey, stations.length]);

  return (
    <div ref={containerRef} className="relative w-full">
      <button
        type="button"
        disabled={disabled}
        title={tooltipBreakdown}
        onClick={() => setOpen((v) => !v)}
        className={`w-full min-h-10 px-3 py-1.5 rounded-lg border text-left text-xs font-medium flex items-center justify-between gap-2 transition-colors cursor-pointer ${
          checkedCount > 0
            ? 'border-teal-300 bg-teal-50/40 text-slate-900 hover:bg-teal-50'
            : 'border-slate-300 bg-white text-slate-500 hover:bg-slate-50'
        } disabled:opacity-50`}
      >
        <span className="inline-flex items-center gap-1.5 min-w-0">
          <span
            className={`px-1.5 py-0.5 rounded text-[10px] font-bold font-mono-tabular shrink-0 ${
              checkedCount > 0 ? 'bg-teal-700 text-white' : 'bg-slate-200 text-slate-600'
            }`}
          >
            {checkedCount}
          </span>
          <span className="truncate font-semibold">{summaryStationsLabel}</span>
        </span>
        <ChevronDown
          className={`w-3.5 h-3.5 text-slate-500 shrink-0 transition-transform ${open ? 'rotate-180' : ''}`}
        />
      </button>

      {open && (
        <div className="absolute right-0 mt-1 z-40 rounded-xl border border-slate-200 bg-white shadow-lg p-2.5 space-y-2 min-w-[300px] max-w-[360px]">
          <div className="flex items-center justify-between gap-2 pb-1.5 border-b border-slate-100">
            <span className="text-[11px] font-bold text-slate-700">
              Ceklis Stase (1–{stations.length})
            </span>
            {selectedSlotKeys.length > 1 && activeStationId && (
              <button
                type="button"
                onClick={() => onApplyStationToAllSlots(activeStationId)}
                className="text-[11px] font-semibold text-teal-700 hover:text-teal-900 cursor-pointer"
              >
                Samakan Semua Sirkuit
              </button>
            )}
          </div>

          {selectedSlotKeys.length > 0 ? (
            <div className="space-y-1.5">
              <div className="flex flex-wrap gap-1">
                {selectedSlotKeys.map((sk) => {
                  const isCurrent = sk === activeSlotKey;
                  const assignedId = stationBySlotKey[sk] || fallbackStationId;
                  const assignedSt = stationById.get(assignedId);
                  const opt = optionByKey.get(sk);
                  const shortText = opt
                    ? opt.shortLabel
                    : formatCompactDateTab(sk.split('|')[0] || '');
                  return (
                    <button
                      key={sk}
                      type="button"
                      onClick={() => setActiveSlotKey(sk)}
                      className={`px-2 py-1 rounded-md text-[11px] font-semibold transition-colors cursor-pointer border ${
                        isCurrent
                          ? 'bg-teal-700 text-white border-teal-700'
                          : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      <span>{shortText}</span>
                      {assignedSt && (
                        <span
                          className={`ml-1 font-mono-tabular ${
                            isCurrent ? 'text-teal-100' : 'text-teal-700'
                          }`}
                        >
                          · St.{assignedSt.order}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
              <p className="text-[10px] text-slate-500 leading-snug">
                {selectedSlotKeys.length > 1
                  ? 'Pilih tab sirkuit kelompok di atas untuk menyesuaikan nomor stase per jadwal/kelompok.'
                  : 'Ceklis 1 stase aktif untuk sirkuit kelompok ini.'}
              </p>
            </div>
          ) : (
            <p className="text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-lg px-2 py-1.5">
              Pilih sirkuit kelompok &amp; sesi di kolom kiri, atau langsung pilih stase di bawah
              (otomatis menggunakan sirkuit pertama).
            </p>
          )}

          <div className="max-h-56 overflow-y-auto space-y-0.5 pr-0.5">
            {stations.map((st) => {
              const isChecked = activeStationId === st.id;
              const occupiedBy =
                selectedSlotKeys.length > 0 && activeSlotKey
                  ? occupiedBySlotStation.get(`${activeSlotKey}|${st.id}`)
                  : undefined;

              return (
                <label
                  key={st.id}
                  className={`flex items-center justify-between gap-2 px-2 py-2 rounded-lg text-xs cursor-pointer transition-colors ${
                    isChecked
                      ? 'bg-teal-50 text-teal-900 font-semibold'
                      : 'hover:bg-slate-50 text-slate-700'
                  }`}
                >
                  <span className="flex items-center gap-2 min-w-0">
                    <input
                      type="checkbox"
                      checked={isChecked}
                      onChange={() => onSelectStationForSlot(activeSlotKey, st.id)}
                      className="w-4 h-4 rounded border-slate-300 text-teal-700 focus:ring-teal-600 cursor-pointer shrink-0"
                    />
                    <span className="truncate">
                      <span className="font-mono-tabular font-bold">Stase {st.order}</span>
                      <span className="text-slate-400 mx-1">—</span>
                      <span>{st.name}</span>
                    </span>
                  </span>
                  {occupiedBy && !isChecked && (
                    <span
                      className="text-[10px] px-1.5 py-0.5 rounded bg-amber-50 border border-amber-200 text-amber-800 shrink-0 max-w-[110px] truncate"
                      title={`Sirkuit & stase sama sudah diisi oleh ${occupiedBy}`}
                    >
                      {occupiedBy}
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
};

interface ExaminerPlottingManagerProps {
  configs: Record<ProdiId, ProdiConfig>;
  examiners: ExaminerPublic[];
  groups: Group[];
  plotting: PlottingAssignment[];
  examinerSchedules?: ExaminerPlottingSchedule[];
  activeGroupId?: string | null;
  activeQuestionIds?: Record<string, string>;
  prodiId: ProdiId;
  token: string;
  onRefreshState: () => Promise<void>;
}

export const ExaminerPlottingManager: React.FC<ExaminerPlottingManagerProps> = ({
  configs,
  examiners,
  groups,
  plotting,
  examinerSchedules = [],
  activeGroupId,
  activeQuestionIds = {},
  prodiId,
  token,
  onRefreshState,
}) => {
  const [name, setName] = useState('');
  const [username, setUsername] = useState('');
  const [pin, setPin] = useState('');
  const [batchText, setBatchText] = useState('');
  const [showBatch, setShowBatch] = useState(false);
  const [busy, setBusy] = useState(false);
  const [downloadingTemplate, setDownloadingTemplate] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [editingPinId, setEditingPinId] = useState<string | null>(null);
  const [newPinValue, setNewPinValue] = useState('');
  const [examinerSearch, setExaminerSearch] = useState('');
  const [savingRowId, setSavingRowId] = useState<string | null>(null);
  const [rowSyncStatus, setRowSyncStatus] = useState<
    Record<string, 'saved' | 'offline' | 'saving'>
  >({});
  const [showGroupMatrix, setShowGroupMatrix] = useState(true);
  const [plottingPreview, setPlottingPreview] = useState<ParsedPlottingPreview | null>(null);
  const [plottingImportBusy, setPlottingImportBusy] = useState(false);
  const [plottingImportFeedback, setPlottingImportFeedback] = useState<{
    type: 'ok' | 'err';
    text: string;
    credentials?: Array<{ name: string; username: string; pin: string; isNew: boolean }>;
  } | null>(null);

  useEffect(() => {
    setPlottingPreview(null);
    setPlottingImportFeedback(null);
  }, [prodiId]);

  const handleDownloadTemplate = async () => {
    setDownloadingTemplate(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/template/examiners', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) {
        setFeedback({ type: 'err', text: 'Gagal mengunduh template upload dosen penguji.' });
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'Template_Upload_Dosen_Penguji_OSCE.xlsx';
      a.click();
      URL.revokeObjectURL(url);
    } finally {
      setDownloadingTemplate(false);
    }
  };

  const handleAddExaminer = async (e: React.FormEvent) => {
    e.preventDefault();
    setFeedback(null);
    setBusy(true);
    try {
      const res = await fetch('/api/admin/examiners', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ name, username, pin }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ type: 'err', text: data.error || 'Gagal menambah penguji.' });
        return;
      }
      setName('');
      setUsername('');
      setPin('');
      setFeedback({ type: 'ok', text: `Dosen penguji "${data.name}" berhasil ditambahkan.` });
      await onRefreshState();
    } finally {
      setBusy(false);
    }
  };

  const handleExaminerFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setFeedback(null);
    const ext = file.name.split('.').pop()?.toLowerCase();
    if (ext === 'csv' || ext === 'txt') {
      const text = await file.text();
      setBatchText(text);
      const count = parseDelimitedExaminers(text).length;
      setFeedback({
        type: count > 0 ? 'ok' : 'err',
        text:
          count > 0
            ? `Berhasil membaca ${count} data dosen penguji dari "${file.name}". Klik "Impor Daftar Penguji" untuk menyimpan.`
            : `Tidak ada baris penguji valid pada "${file.name}". Gunakan format 3 kolom: Nama, Username, PIN.`,
      });
      e.target.value = '';
      return;
    }

    setBusy(true);
    try {
      const arrayBuf = await file.arrayBuffer();
      const bytes = new Uint8Array(arrayBuf);
      let binary = '';
      for (let i = 0; i < bytes.byteLength; i++) {
        binary += String.fromCharCode(bytes[i]);
      }
      const res = await fetch('/api/admin/parse-excel', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ base64: btoa(binary), type: 'examiners' }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ type: 'err', text: data.error || 'Gagal membaca file Excel dosen penguji.' });
        return;
      }
      if (Array.isArray(data.entries)) {
        setBatchText(
          data.entries
            .map((x: { name: string; username: string; pin: string }) => `${x.name}\t${x.username}\t${x.pin}`)
            .join('\n')
        );
        setFeedback({
          type: data.entries.length > 0 ? 'ok' : 'err',
          text:
            data.entries.length > 0
              ? `Berhasil membaca ${data.entries.length} data dosen penguji dari "${file.name}". Klik "Impor Daftar Penguji" untuk menyimpan.`
              : `Tidak ada baris penguji valid pada "${file.name}". Pastikan kolom berisi Nama, Username, dan PIN.`,
        });
      }
    } catch {
      setFeedback({ type: 'err', text: 'Gagal memproses file Excel.' });
    } finally {
      setBusy(false);
      e.target.value = '';
    }
  };

  const handleSaveBatchExaminers = async () => {
    const entries = parseDelimitedExaminers(batchText);
    if (entries.length === 0) {
      setFeedback({
        type: 'err',
        text: 'Format tidak terbaca. Gunakan 3 kolom: Nama, Username, PIN.',
      });
      return;
    }

    setBusy(true);
    setFeedback(null);
    try {
      const res = await fetch('/api/admin/examiners/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ entries }),
      });
      const data = await res.json();
      if (!res.ok) {
        setFeedback({ type: 'err', text: data.error || 'Gagal mengimpor penguji.' });
        return;
      }
      setBatchText('');
      setShowBatch(false);
      setFeedback({
        type: 'ok',
        text: `${data.added} penguji berhasil ditambahkan.${
          data.skipped?.length ? ` Dilewati: ${data.skipped.length}` : ''
        }`,
      });
      await onRefreshState();
    } finally {
      setBusy(false);
    }
  };

  const handleUpdatePin = async (examinerId: string) => {
    if (newPinValue.trim().length < 4) return;
    setBusy(true);
    try {
      const res = await fetch(`/api/admin/examiners/${examinerId}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ pin: newPinValue.trim() }),
      });
      if (res.ok) {
        setEditingPinId(null);
        setNewPinValue('');
        setFeedback({ type: 'ok', text: 'PIN penguji berhasil diperbarui.' });
      }
    } finally {
      setBusy(false);
    }
  };

  const [deleteDialog, setDeleteDialog] = useState<{
    kind: 'examiner' | 'plotting-schedule';
    examinerId: string;
    examinerName: string;
    plottingCount: number;
  } | null>(null);

  const handleDeleteExaminer = (examinerId: string) => {
    const ex = examiners.find((e) => e.id === examinerId);
    const affectedCount = plotting.filter((p) => p.examinerId === examinerId).length;
    setDeleteDialog({
      kind: 'examiner',
      examinerId,
      examinerName: ex ? `${ex.name} (@${ex.username})` : examinerId,
      plottingCount: affectedCount,
    });
  };

  const handleRequestClearExaminerSchedule = (ex: { id: string; name: string }) => {
    const affectedCount = plotting.filter(
      (p) => p.prodiId === prodiId && p.examinerId === ex.id
    ).length;
    setDeleteDialog({
      kind: 'plotting-schedule',
      examinerId: ex.id,
      examinerName: `${ex.name} (${activeConfig.shortName})`,
      plottingCount: affectedCount,
    });
  };

  const executeConfirmDeleteExaminerOrPlotting = async () => {
    if (!deleteDialog) return;
    setBusy(true);
    setFeedback(null);
    try {
      if (deleteDialog.kind === 'examiner') {
        const affectedPlotting = plotting.filter((p) => p.examinerId === deleteDialog.examinerId);
        const res = await fetch(`/api/admin/examiners/${deleteDialog.examinerId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Gagal menghapus akun penguji.');
        await hardDeleteExaminerCascadeInPocketBase({
          examinerId: deleteDialog.examinerId,
          plottingIds: data.deletedPlottingIds || [],
          plottingEntries: affectedPlotting,
          scheduleIds: data.deletedScheduleIds || [],
        });
      } else {
        const affectedPlotting = plotting.filter(
          (p) => p.prodiId === prodiId && p.examinerId === deleteDialog.examinerId
        );
        const res = await fetch('/api/admin/plotting/clear-examiner', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            prodiId,
            examinerId: deleteDialog.examinerId,
          }),
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Gagal menghapus jadwal plotting.');
        await hardDeleteExaminerPlottingInPocketBase({
          prodiId,
          examinerId: deleteDialog.examinerId,
          plottingIds: data.deletedPlottingIds || [],
          plottingEntries: affectedPlotting,
          scheduleIds: data.deletedScheduleIds || [],
        });
      }
      setDeleteDialog(null);
      setFeedback({
        type: 'ok',
        text: 'Data berhasil dihapus permanen dari PocketBase.',
      });
      await onRefreshState();
    } catch (err) {
      setFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menghapus data dari PocketBase.',
      });
    } finally {
      setBusy(false);
    }
  };

  const handlePlotChange = async (groupId: string, stationId: string, examinerId: string) => {
    setBusy(true);
    try {
      const existingIds = plotting
        .filter((p) => p.prodiId === prodiId && p.groupId === groupId && p.stationId === stationId)
        .map((p) => p.id);
      const res = await fetch('/api/admin/plotting', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ prodiId, groupId, stationId, examinerId }),
      });
      const data = await res.json().catch(() => ({}));
      const removedIds: string[] = Array.isArray(data.deletedPlottingIds)
        ? data.deletedPlottingIds
        : existingIds;

      await onRefreshState();
      if (!examinerId) {
        await hardDeletePlottingSlotInPocketBase({
          prodiId,
          groupId,
          stationId,
          plottingIds: removedIds,
        });
        setFeedback({
          type: 'ok',
          text: 'Data berhasil dihapus permanen dari PocketBase (slot plotting dikosongkan).',
        });
      } else {
        // Immediately persist permanently to PocketBase
        void saveSinglePlottingSlotToPocketBase(prodiId, groupId, stationId, examinerId).catch(
          () => {
            // Will be reconciled on next background sync
          }
        );
      }
    } finally {
      setBusy(false);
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

  const activeConfig = configs[prodiId];
  const prodiGroups = useMemo(() => {
    const fallbackDate = isValidIsoDate(activeConfig.examDate) ? activeConfig.examDate! : '';
    return sortGroupsChronologically(
      groups.filter((g) => g.prodiId === prodiId),
      fallbackDate
    );
  }, [groups, prodiId, activeConfig.examDate]);
  const rotationSlots = useMemo(() => buildRotationSequence(activeConfig), [activeConfig]);

  const handleDownloadPlottingTemplate = () => {
    setPlottingImportFeedback(null);
    exportExaminerPlottingTemplateExcel(activeConfig, prodiGroups, examiners);
  };

  const handlePlottingFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setPlottingImportFeedback(null);
    setPlottingImportBusy(true);
    try {
      const preview = await parseAndValidatePlottingFile(
        file,
        activeConfig,
        prodiGroups,
        examiners
      );
      setPlottingPreview(preview);
      if (preview.rows.length === 0) {
        setPlottingImportFeedback({
          type: 'err',
          text: `Tidak ada baris jadwal plotting yang terbaca dari "${file.name}".`,
        });
      }
    } catch (err) {
      setPlottingPreview(null);
      setPlottingImportFeedback({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal membaca file plotting penguji.',
      });
    } finally {
      setPlottingImportBusy(false);
      e.target.value = '';
    }
  };

  const handleConfirmBulkPlottingImport = async () => {
    if (!plottingPreview) return;
    const importableRows = plottingPreview.rows.filter((r) => r.status !== 'error');
    if (importableRows.length === 0) {
      setPlottingImportFeedback({
        type: 'err',
        text: 'Tidak ada baris valid yang dapat disimpan. Perbaiki baris bertanda merah terlebih dahulu.',
      });
      return;
    }

    setPlottingImportBusy(true);
    setPlottingImportFeedback(null);
    try {
      const res = await fetch('/api/admin/plotting/bulk-import', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          prodiId,
          rows: importableRows.map((r) => ({
            examDate: r.examDate,
            sessionNumber: r.sessionNumber,
            groupName: r.groupName,
            stationId: r.stationId,
            stationOrder: r.stationOrder,
            examinerName: r.examinerName,
            username: r.username,
            pin: r.pin,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setPlottingImportFeedback({
          type: 'err',
          text: data.error || 'Gagal menyimpan plotting penguji massal.',
        });
        return;
      }

      // Persist all affected examiners, schedules, and plotting slots to PocketBase
      const cloudRes = await batchSaveExaminersAndPlottingToPocketBase({
        createdExaminers: Array.isArray(data.createdExaminers) ? data.createdExaminers : [],
        updatedExaminers: Array.isArray(data.updatedExaminers) ? data.updatedExaminers : [],
        schedules: Array.isArray(data.affectedSchedules) ? data.affectedSchedules : [],
        plottingEntries: Array.isArray(data.affectedPlotting) ? data.affectedPlotting : [],
        deletedPlottingIds: Array.isArray(data.deletedPlottingIds) ? data.deletedPlottingIds : [],
      });

      const createdExCount = Array.isArray(data.createdExaminers)
        ? data.createdExaminers.length
        : 0;
      const schedCount = Array.isArray(data.affectedSchedules)
        ? data.affectedSchedules.length
        : 0;

      setPlottingPreview(null);
      setPlottingImportFeedback({
        type: 'ok',
        text: `Berhasil mengimpor plotting penguji: ${data.matchedSlotsCount || 0} slot kelompok terplot, ${schedCount} jadwal jaga penguji diperbarui${createdExCount > 0 ? `, ${createdExCount} akun penguji baru dibuat` : ''}, tersimpan permanen ke PocketBase (${cloudRes.batches} batch).`,
        credentials: Array.isArray(data.generatedCredentials)
          ? data.generatedCredentials
          : undefined,
      });
      await onRefreshState();
    } catch {
      setPlottingImportFeedback({
        type: 'err',
        text: 'Terjadi kesalahan saat menyimpan plotting penguji ke server & PocketBase.',
      });
    } finally {
      setPlottingImportBusy(false);
    }
  };

  // Build available ScheduleOption strictly per Group Circuit (1 Kelompok = 1 Sirkuit Stase)
  // (only fall back to activeConfig.examDate when 0 groups exist yet)
  const scheduleOptions: ScheduleOption[] = useMemo(() => {
    const defaultDate = isValidIsoDate(activeConfig.examDate) ? activeConfig.examDate! : '';

    if (prodiGroups.length > 0) {
      const groupsBySession = new Map<string, Group[]>();
      for (const grp of prodiGroups) {
        const gDate = getItemExamDate(grp, '');
        const gSess = getItemSessionNumber(grp, 1);
        const baseKey = `${gDate}|${gSess}`;
        const arr = groupsBySession.get(baseKey) || [];
        arr.push(grp);
        groupsBySession.set(baseKey, arr);
      }

      const list: ScheduleOption[] = [];
      for (const grp of prodiGroups) {
        const gDate = getItemExamDate(grp, '');
        const gSess = getItemSessionNumber(grp, 1);
        const baseKey = `${gDate}|${gSess}`;
        const sessionList = groupsBySession.get(baseKey) || [grp];
        const idxInSess = Math.max(
          1,
          sessionList.findIndex((item) => item.id === grp.id) + 1
        );
        const totalInSess = sessionList.length;
        const dateText = isValidIsoDate(gDate)
          ? formatShortIndonesianDate(gDate)
          : 'Tanpa Tanggal';
        const compactDate = isValidIsoDate(gDate) ? formatCompactDateTab(gDate) : 'Jadwal';

        list.push({
          key: `${baseKey}|${grp.id}`,
          baseKey,
          examDate: gDate,
          sessionNumber: gSess,
          groupId: grp.id,
          groupName: grp.name,
          label: `${dateText} · Sesi ${gSess} · ${grp.name}`,
          shortLabel: `${compactDate} · S${gSess} · ${grp.name}`,
          circuitBadge:
            totalInSess > 1
              ? `Sirkuit ${idxInSess}/${totalInSess} (1 Set Stase)`
              : `1 Set Stase`,
        });
      }

      return list.sort((a, b) => {
        if (a.examDate !== b.examDate) return a.examDate.localeCompare(b.examDate);
        if (a.sessionNumber !== b.sessionNumber) return a.sessionNumber - b.sessionNumber;
        return (a.groupName || '').localeCompare(b.groupName || '', 'id', { numeric: true });
      });
    }

    if (defaultDate) {
      return normalizeEnabledSessions(activeConfig.enabledSessions).map((sess) => {
        const baseKey = `${defaultDate}|${sess}`;
        return {
          key: baseKey,
          baseKey,
          examDate: defaultDate,
          sessionNumber: sess,
          label: `${formatShortIndonesianDate(defaultDate)} · Sesi ${sess}`,
          shortLabel: `${formatCompactDateTab(defaultDate)} · S${sess}`,
          circuitBadge: '1 Set Stase',
        };
      });
    }

    return [];
  }, [prodiGroups, activeConfig.examDate, activeConfig.enabledSessions]);

  const scheduleOptionByKey = useMemo(
    () => new Map(scheduleOptions.map((opt) => [opt.key, opt])),
    [scheduleOptions]
  );

  // Circuit summary grouped by (examDate, sessionNumber)
  const sessionCircuitsSummary = useMemo(() => {
    const map = new Map<
      string,
      {
        baseKey: string;
        examDate: string;
        sessionNumber: number;
        groups: Group[];
      }
    >();
    for (const grp of prodiGroups) {
      const gDate = getItemExamDate(grp, '');
      const gSess = getItemSessionNumber(grp, 1);
      const baseKey = `${gDate}|${gSess}`;
      const existing = map.get(baseKey);
      if (existing) {
        existing.groups.push(grp);
      } else {
        map.set(baseKey, {
          baseKey,
          examDate: gDate,
          sessionNumber: gSess,
          groups: [grp],
        });
      }
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.examDate !== b.examDate) return a.examDate.localeCompare(b.examDate);
      return a.sessionNumber - b.sessionNumber;
    });
  }, [prodiGroups]);

  // All selectable examiners for this plotting table (Shared account + all Master Examiners)
  const allExaminerRows = useMemo(() => {
    const shared: ExaminerPublic = {
      id: 'exm-shared-dosen',
      name: 'Dosen Penguji (Akun Bersama)',
      username: 'dosen',
      createdAt: '',
    };
    const list = [shared, ...examiners];
    const q = examinerSearch.trim().toLowerCase();
    if (!q) return list;
    return list.filter(
      (ex) => ex.name.toLowerCase().includes(q) || ex.username.toLowerCase().includes(q)
    );
  }, [examiners, examinerSearch]);

  // Derive current effective (stationId, slotKeys, stationBySlotKey) for each examiner
  // strictly honoring 1 Kelompok = 1 Sirkuit Stase
  const effectiveScheduleByExaminer = useMemo(() => {
    const map = new Map<
      string,
      {
        stationId: string;
        slotKeys: string[];
        stationBySlotKey: Record<string, string>;
      }
    >();
    const groupById = new Map(prodiGroups.map((g) => [g.id, g]));
    const validStationIds = new Set(activeConfig.stations.map((s) => s.id));
    const optionsByBaseKey = new Map<string, ScheduleOption[]>();
    for (const opt of scheduleOptions) {
      const arr = optionsByBaseKey.get(opt.baseKey) || [];
      arr.push(opt);
      optionsByBaseKey.set(opt.baseKey, arr);
    }

    // 1. Seed from explicit per-group plotting assignments (authoritative for 1 Kelompok = 1 Sirkuit Stase)
    for (const p of plotting) {
      if (p.prodiId !== prodiId) continue;
      const grp = groupById.get(p.groupId);
      if (!grp) continue;
      const gDate = getItemExamDate(grp, '');
      const gSess = getItemSessionNumber(grp, 1);
      const slotKey = `${gDate}|${gSess}|${grp.id}`;
      if (!scheduleOptionByKey.has(slotKey)) continue;

      const entry = map.get(p.examinerId) || {
        stationId: validStationIds.has(p.stationId) ? p.stationId : '',
        slotKeys: [],
        stationBySlotKey: {},
      };
      if (!entry.stationId && validStationIds.has(p.stationId)) {
        entry.stationId = p.stationId;
      }
      if (!entry.slotKeys.includes(slotKey)) {
        entry.slotKeys.push(slotKey);
      }
      if (validStationIds.has(p.stationId)) {
        entry.stationBySlotKey[slotKey] = p.stationId;
      }
      map.set(p.examinerId, entry);
    }

    // 2. Fallback from examinerSchedules only when no groups exist OR for single-group sessions without plotting conflicts
    for (const sch of examinerSchedules) {
      if (sch.prodiId !== prodiId) continue;
      const baseStationId = validStationIds.has(sch.stationId)
        ? sch.stationId
        : activeConfig.stations[0]?.id || '';
      const existing = map.get(sch.examinerId) || {
        stationId: baseStationId,
        slotKeys: [],
        stationBySlotKey: {},
      };
      if (!existing.stationId) existing.stationId = baseStationId;

      const existingBaseKeys = new Set(
        existing.slotKeys.map((sk) => scheduleOptionByKey.get(sk)?.baseKey || sk)
      );

      for (const rawKey of Array.isArray(sch.scheduleKeys) ? sch.scheduleKeys : []) {
        const parsed = parseScheduleKey(rawKey, '');
        if (existingBaseKeys.has(parsed.baseKey)) continue;

        const matchingOpts = optionsByBaseKey.get(parsed.baseKey) || [];
        if (matchingOpts.length === 0) continue;

        // If >1 parallel group exists in this session and no explicit per-group plotting was saved,
        // do NOT blindly attach the examiner to multiple groups simultaneously.
        const targetOpt = matchingOpts.length === 1 ? matchingOpts[0] : null;
        if (!targetOpt) continue;

        const resolvedSt =
          parsed.stationId && validStationIds.has(parsed.stationId)
            ? parsed.stationId
            : baseStationId;

        // Also skip if that single group+station is already plotted to a different examiner
        const alreadyTaken =
          targetOpt.groupId &&
          plotting.some(
            (p) =>
              p.prodiId === prodiId &&
              p.groupId === targetOpt.groupId &&
              p.stationId === resolvedSt &&
              p.examinerId !== sch.examinerId
          );
        if (alreadyTaken) continue;

        if (!existing.slotKeys.includes(targetOpt.key)) {
          existing.slotKeys.push(targetOpt.key);
        }
        if (resolvedSt) {
          existing.stationBySlotKey[targetOpt.key] = resolvedSt;
        }
      }

      map.set(sch.examinerId, existing);
    }

    return map;
  }, [examinerSchedules, plotting, prodiGroups, prodiId, scheduleOptions, scheduleOptionByKey, activeConfig.stations]);

  const handleSaveExaminerSchedule = async (
    examiner: ExaminerPublic,
    nextPrimaryStationId: string,
    nextSlotKeys: string[],
    nextStationBySlotKey: Record<string, string>
  ) => {
    const fallbackStation = activeConfig.stations[0];
    const resolvedStation =
      activeConfig.stations.find((s) => s.id === nextPrimaryStationId) || fallbackStation;
    if (!resolvedStation) return;

    const validStationIds = new Set(activeConfig.stations.map((s) => s.id));
    const slotAssignments: Array<{ groupId: string; stationId: string }> = [];
    const encodedScheduleKeys: string[] = [];
    const seenBaseKey = new Set<string>();

    for (const sk of nextSlotKeys) {
      const opt = scheduleOptionByKey.get(sk);
      const baseKey = opt ? opt.baseKey : sk.split('|').slice(0, 2).join('|');
      const slotSt = nextStationBySlotKey[sk];
      const finalSt = slotSt && validStationIds.has(slotSt) ? slotSt : resolvedStation.id;

      if (!seenBaseKey.has(baseKey)) {
        seenBaseKey.add(baseKey);
        encodedScheduleKeys.push(encodeScheduleKey(baseKey, finalSt));
      }

      if (opt?.groupId) {
        slotAssignments.push({
          groupId: opt.groupId,
          stationId: finalSt,
        });
      }
    }

    const scheduleObj: ExaminerPlottingSchedule = {
      id: `${prodiId}__${examiner.id}`,
      prodiId,
      examinerId: examiner.id,
      examinerName: examiner.name,
      stationId: resolvedStation.id,
      stationOrder: resolvedStation.order,
      stationName: resolvedStation.name,
      scheduleKeys: encodedScheduleKeys,
      updatedAt: new Date().toISOString(),
    };

    const matchedGroupIds = slotAssignments.map((a) => a.groupId);

    setSavingRowId(examiner.id);
    setRowSyncStatus((prev) => ({ ...prev, [examiner.id]: 'saving' }));

    try {
      const res = await fetch('/api/admin/plotting/examiner-schedule', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          prodiId,
          examinerId: examiner.id,
          stationId: resolvedStation.id,
          scheduleKeys: encodedScheduleKeys,
          assignments: slotAssignments,
        }),
      });
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        setFeedback({
          type: 'err',
          text: errData.error || 'Gagal menyimpan plotting penguji.',
        });
        return;
      }

      await onRefreshState();

      // Immediately persist permanently to PocketBase (with offline fallback queue)
      try {
        await saveExaminerPlottingToPocketBase(
          prodiId,
          scheduleObj,
          matchedGroupIds,
          undefined,
          slotAssignments
        );
        setRowSyncStatus((prev) => ({ ...prev, [examiner.id]: 'saved' }));
      } catch {
        enqueueOfflineItem({
          type: 'examiner_plotting',
          key: `examiner_plotting:${prodiId}:${examiner.id}`,
          payload: {
            prodiId,
            schedule: scheduleObj,
            groupIds: matchedGroupIds,
            assignments: slotAssignments,
          },
        });
        setRowSyncStatus((prev) => ({ ...prev, [examiner.id]: 'offline' }));
      }
    } catch {
      enqueueOfflineItem({
        type: 'examiner_plotting',
        key: `examiner_plotting:${prodiId}:${examiner.id}`,
        payload: {
          prodiId,
          schedule: scheduleObj,
          groupIds: matchedGroupIds,
          assignments: slotAssignments,
        },
      });
      setRowSyncStatus((prev) => ({ ...prev, [examiner.id]: 'offline' }));
    } finally {
      setSavingRowId((curr) => (curr === examiner.id ? null : curr));
    }
  };

  return (
    <div className="space-y-6">
      <LiveStationExaminerPanel
        config={activeConfig}
        examiners={examiners}
        groups={groups}
        plotting={plotting}
        activeGroupId={activeGroupId}
        activeQuestionIds={activeQuestionIds}
        token={token}
        onRefreshState={onRefreshState}
      />

      {/* Master Dosen Penguji */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-900">
              Master Dosen Penguji ({examiners.length})
            </h2>
            <p className="text-sm text-slate-500">
              Tambahkan akun penguji beserta Username dan PIN akses untuk login tablet di bilik
              stase.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={downloadingTemplate}
              onClick={handleDownloadTemplate}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 text-xs font-semibold text-teal-800 inline-flex items-center gap-2 cursor-pointer"
            >
              <Download className="w-4 h-4" />
              <span>{downloadingTemplate ? 'Mengunduh...' : 'Unduh Template (.xlsx)'}</span>
            </button>
            <button
              type="button"
              onClick={() => setShowBatch((v) => !v)}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-2 cursor-pointer"
            >
              <Upload className="w-4 h-4" />
              <span>{showBatch ? 'Tutup Upload Massal' : 'Upload Massal Penguji'}</span>
            </button>
          </div>
        </div>

        <form onSubmit={handleAddExaminer} className="grid grid-cols-1 sm:grid-cols-4 gap-3 items-end">
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">
              Nama Lengkap &amp; Gelar
            </label>
            <input
              type="text"
              required
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="dr. Siti Aminah, Sp.Rad"
              className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">Username</label>
            <input
              type="text"
              required
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              placeholder="siti_rad"
              className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 text-sm"
            />
          </div>
          <div>
            <label className="block text-xs font-semibold text-slate-600 mb-1">
              PIN (min. 4 digit)
            </label>
            <input
              type="text"
              required
              value={pin}
              onChange={(e) => setPin(e.target.value)}
              placeholder="1234"
              className="w-full min-h-11 px-3 py-2 rounded-lg border border-slate-300 text-sm font-mono-tabular"
            />
          </div>
          <button
            type="submit"
            disabled={busy}
            className="min-h-11 px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 cursor-pointer"
          >
            <Plus className="w-4 h-4" />
            <span>Tambah Penguji</span>
          </button>
        </form>

        {showBatch && (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700">
                Tempel atau unggah .xlsx / .xls / .csv (Kolom: Nama Dosen Penguji, Username, PIN)
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={downloadingTemplate}
                  onClick={handleDownloadTemplate}
                  className="px-3 py-1.5 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 text-xs font-semibold text-teal-800 cursor-pointer inline-flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Unduh Template (.xlsx)</span>
                </button>
                <label className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-semibold cursor-pointer inline-flex items-center gap-1.5">
                  <Upload className="w-3.5 h-3.5" />
                  <span>Pilih File</span>
                  <input
                    type="file"
                    accept=".xlsx,.xls,.csv,.txt"
                    onChange={handleExaminerFile}
                    className="hidden"
                  />
                </label>
              </div>
            </div>
            <textarea
              rows={4}
              value={batchText}
              onChange={(e) => setBatchText(e.target.value)}
              placeholder={'dr. Andi Wijaya, Sp.Rad\tandi_rad\t4321\nAhmad Fauzi, S.Tr.Rad\tahmad_trp\t5678'}
              className="w-full p-3 rounded-lg border border-slate-300 bg-white text-xs font-mono-tabular"
            />
            <div className="flex justify-end">
              <button
                type="button"
                disabled={busy}
                onClick={handleSaveBatchExaminers}
                className="min-h-10 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold cursor-pointer"
              >
                Impor Daftar Penguji
              </button>
            </div>
          </div>
        )}

        {feedback && (
          <div
            className={`p-3 rounded-xl border text-sm ${
              feedback.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-red-50 border-red-200 text-red-800'
            }`}
          >
            {feedback.text}
          </div>
        )}

        {examiners.length === 0 ? (
          <div className="py-8 text-center border border-dashed border-slate-200 rounded-xl text-sm text-slate-500">
            Belum ada dosen penguji terdaftar. Tambahkan dosen penguji di atas sebelum melakukan
            plotting.
          </div>
        ) : (
          <div className="overflow-x-auto border border-slate-200 rounded-xl">
            <table className="w-full text-sm text-left">
              <thead className="bg-slate-50 text-xs font-semibold text-slate-600 border-b border-slate-200">
                <tr>
                  <th className="px-4 py-3">Nama Dosen Penguji</th>
                  <th className="px-4 py-3">Username Login</th>
                  <th className="px-4 py-3 text-right">Aksi</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {examiners.map((ex) => (
                  <tr key={ex.id} className="hover:bg-slate-50/70">
                    <td className="px-4 py-2.5 font-medium text-slate-900">{ex.name}</td>
                    <td className="px-4 py-2.5 font-mono-tabular text-slate-600">{ex.username}</td>
                    <td className="px-4 py-2.5 text-right">
                      <div className="inline-flex items-center gap-2">
                        {editingPinId === ex.id ? (
                          <div className="inline-flex items-center gap-1.5">
                            <input
                              type="text"
                              value={newPinValue}
                              onChange={(e) => setNewPinValue(e.target.value)}
                              placeholder="PIN baru"
                              className="w-24 px-2 py-1 rounded border border-slate-300 text-xs font-mono-tabular"
                            />
                            <button
                              type="button"
                              onClick={() => handleUpdatePin(ex.id)}
                              className="px-2.5 py-1 rounded bg-teal-700 text-white text-xs font-semibold"
                            >
                              Simpan
                            </button>
                            <button
                              type="button"
                              onClick={() => setEditingPinId(null)}
                              className="px-2 py-1 text-xs text-slate-500"
                            >
                              Batal
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingPinId(ex.id);
                              setNewPinValue('');
                            }}
                            className="px-2.5 py-1.5 rounded-lg border border-slate-200 text-xs font-medium text-slate-700 hover:bg-slate-100 inline-flex items-center gap-1"
                          >
                            <KeyRound className="w-3.5 h-3.5" />
                            <span>Reset PIN</span>
                          </button>
                        )}
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => handleDeleteExaminer(ex.id)}
                          className="p-1.5 rounded-lg text-slate-400 hover:text-red-600 hover:bg-red-50"
                          title="Hapus penguji"
                        >
                          <Trash2 className="w-4 h-4" />
                        </button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* Plotting Penguji ke Kelompok & Stase Aktif */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-lg font-bold text-slate-900">
                Plotting Penguji ke Kelompok &amp; Stase Aktif
              </h2>
              <span className="px-2.5 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-xs font-bold text-teal-800">
                {activeConfig.name} ({activeConfig.stations.length} Stase)
              </span>
              <span className="px-2.5 py-0.5 rounded-md bg-emerald-50 border border-emerald-200 text-xs font-semibold text-emerald-800 inline-flex items-center gap-1">
                <CloudUpload className="w-3 h-3" />
                <span>Auto-Sync Permanen PocketBase</span>
              </span>
            </div>
            <p className="text-sm text-slate-500 mt-0.5">
              Aturan <strong>1 Kelompok = 1 Sirkuit Stase (1–{activeConfig.stations.length})</strong>.
              Setiap kelompok memiliki set penguji Stase 1–{activeConfig.stations.length} masing-masing
              (1 penguji hanya dapat bertugas pada 1 kelompok di Tanggal &amp; Sesi yang sama).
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
              <span>Unduh Pengumuman (.xlsx)</span>
            </button>
          </div>
        </div>

        {/* Unggah Jadwal Jaga & Plotting Penguji (.xlsx / .xls / .csv) */}
        <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3.5">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex flex-wrap items-center gap-2">
                <FileSpreadsheet className="w-4 h-4 text-teal-700" />
                <h3 className="text-sm font-bold text-slate-900">
                  Unggah Jadwal Jaga &amp; Plotting Penguji (.xlsx / .xls / .csv)
                </h3>
              </div>
              <p className="text-xs text-slate-600 leading-relaxed">
                Kolom template:{' '}
                <span className="font-mono-tabular font-semibold text-teal-900">
                  Tanggal | Sesi | Kelompok | Stase | Nama Penguji | Username | PIN
                </span>{' '}
                (hanya Stase Aktif 1–{activeConfig.stations.length}, tanpa Stase Istirahat). Akun
                penguji baru didaftarkan otomatis tanpa duplikasi username.
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={handleDownloadPlottingTemplate}
                className="min-h-10 px-3.5 py-2 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 text-xs font-semibold text-teal-900 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Download className="w-3.5 h-3.5" />
                <span>Unduh Template Plotting Penguji (.xlsx)</span>
              </button>

              <label className="min-h-10 px-3.5 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer">
                <Upload className="w-3.5 h-3.5" />
                <span>
                  {plottingImportBusy ? 'Memproses...' : 'Unggah Plotting Penguji (.xlsx / .xls / .csv)'}
                </span>
                <input
                  type="file"
                  accept=".xlsx,.xls,.csv,.txt"
                  disabled={plottingImportBusy}
                  onChange={handlePlottingFileUpload}
                  className="hidden"
                />
              </label>
            </div>
          </div>

          {plottingImportFeedback && (
            <div
              className={`p-3 rounded-xl border text-xs space-y-2 ${
                plottingImportFeedback.type === 'ok'
                  ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                  : 'bg-red-50 border-red-200 text-red-900'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <span className="font-medium">{plottingImportFeedback.text}</span>
                <button
                  type="button"
                  onClick={() => setPlottingImportFeedback(null)}
                  className="text-current opacity-60 hover:opacity-100 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
              {plottingImportFeedback.credentials &&
                plottingImportFeedback.credentials.length > 0 && (
                  <div className="pt-1.5 border-t border-emerald-200/80">
                    <div className="font-bold text-[11px] mb-1">
                      Kredensial Login Penguji Baru / PIN Diperbarui:
                    </div>
                    <div className="max-h-32 overflow-y-auto bg-white rounded-lg border border-emerald-200">
                      <table className="w-full text-[11px] text-left">
                        <thead className="bg-emerald-50/70 text-emerald-900 border-b border-emerald-100">
                          <tr>
                            <th className="px-2.5 py-1">Nama Penguji</th>
                            <th className="px-2.5 py-1">Username</th>
                            <th className="px-2.5 py-1">PIN</th>
                            <th className="px-2.5 py-1">Keterangan</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-emerald-50">
                          {plottingImportFeedback.credentials.map((cred, i) => (
                            <tr key={`${cred.username}-${i}`}>
                              <td className="px-2.5 py-1 font-medium text-slate-900">{cred.name}</td>
                              <td className="px-2.5 py-1 font-mono-tabular font-semibold text-teal-800">
                                {cred.username}
                              </td>
                              <td className="px-2.5 py-1 font-mono-tabular font-bold text-slate-900">
                                {cred.pin}
                              </td>
                              <td className="px-2.5 py-1 text-slate-600">
                                {cred.isNew ? 'Akun Baru' : 'PIN Diperbarui'}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}
            </div>
          )}

          {/* Tabel Pratinjau Validasi Plotting */}
          {plottingPreview && plottingPreview.rows.length > 0 && (
            <div className="border border-slate-200 rounded-xl bg-white overflow-hidden">
              <div className="px-3.5 py-2.5 bg-slate-100/80 border-b border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-bold text-slate-900">
                    Pratinjau Validasi: {plottingPreview.fileName}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-emerald-100 text-emerald-900 font-semibold font-mono-tabular">
                    {plottingPreview.summary.validCount} Valid
                  </span>
                  {plottingPreview.summary.warningCount > 0 && (
                    <span className="px-2 py-0.5 rounded bg-amber-100 text-amber-900 font-semibold font-mono-tabular">
                      {plottingPreview.summary.warningCount} Peringatan
                    </span>
                  )}
                  {plottingPreview.summary.errorCount > 0 && (
                    <span className="px-2 py-0.5 rounded bg-red-100 text-red-900 font-semibold font-mono-tabular">
                      {plottingPreview.summary.errorCount} Tidak Valid
                    </span>
                  )}
                  <span className="text-slate-600">
                    · {plottingPreview.summary.newExaminersCount} akun baru,{' '}
                    {plottingPreview.summary.existingExaminersCount} akun lama
                  </span>
                </div>

                <button
                  type="button"
                  onClick={() => setPlottingPreview(null)}
                  className="text-xs font-semibold text-slate-500 hover:text-slate-800 inline-flex items-center gap-1 cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Tutup</span>
                </button>
              </div>

              <div className="max-h-72 overflow-auto">
                <table className="w-full text-xs text-left border-collapse">
                  <thead className="bg-slate-50 text-slate-600 border-b border-slate-200 sticky top-0">
                    <tr>
                      <th className="px-2.5 py-2 w-10 text-center">Brs</th>
                      <th className="px-2.5 py-2">Tanggal &amp; Sesi</th>
                      <th className="px-2.5 py-2">Kelompok</th>
                      <th className="px-2.5 py-2">Stase</th>
                      <th className="px-2.5 py-2">Penguji &amp; Akun</th>
                      <th className="px-2.5 py-2">Validasi</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {plottingPreview.rows.map((row) => {
                      const rowBg =
                        row.status === 'error'
                          ? 'bg-red-50/70'
                          : row.status === 'warning'
                            ? 'bg-amber-50/50'
                            : 'bg-white';
                      return (
                        <tr key={`plt-prev-${row.rowNumber}`} className={rowBg}>
                          <td className="px-2.5 py-2 text-center font-mono-tabular text-slate-400">
                            {row.rowNumber}
                          </td>
                          <td className="px-2.5 py-2 whitespace-nowrap">
                            <div className="font-mono-tabular font-semibold text-slate-800">
                              {row.examDate || row.rawDate || '-'}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {row.sessionNumber ? `Sesi ${row.sessionNumber}` : row.rawSession || '-'}
                            </div>
                          </td>
                          <td className="px-2.5 py-2 whitespace-nowrap">
                            <div className="font-semibold text-slate-800">
                              {row.matchedGroupName || row.groupName || '(Semua Sesi)'}
                            </div>
                            {row.matchedGroupId ? (
                              <span className="text-[10px] font-semibold text-emerald-700">
                                Cocok dengan kelompok
                              </span>
                            ) : (
                              <span className="text-[10px] font-semibold text-amber-700">
                                Belum ada kelompok
                              </span>
                            )}
                          </td>
                          <td className="px-2.5 py-2 whitespace-nowrap">
                            {row.stationOrder ? (
                              <div>
                                <span className="font-bold text-teal-800">
                                  Stase {row.stationOrder}
                                </span>
                                <div className="text-[10px] text-slate-500 truncate max-w-[140px]">
                                  {row.stationName}
                                </div>
                              </div>
                            ) : (
                              <span className="font-semibold text-red-700">
                                {row.rawStation || '-'}
                              </span>
                            )}
                          </td>
                          <td className="px-2.5 py-2">
                            <div className="font-semibold text-slate-900">
                              {row.examinerName || '-'}
                            </div>
                            <div className="flex flex-wrap items-center gap-1.5 text-[11px] mt-0.5">
                              <span className="font-mono-tabular text-slate-600">
                                @{row.username || 'otomatis'}
                              </span>
                              <span
                                className={`px-1.5 py-0.2 rounded text-[10px] font-semibold ${
                                  row.accountAction === 'existing'
                                    ? 'bg-slate-100 text-slate-700'
                                    : 'bg-teal-100 text-teal-900'
                                }`}
                              >
                                {row.accountAction === 'existing' ? 'Akun Terdaftar' : 'Akun Baru'}
                              </span>
                            </div>
                          </td>
                          <td className="px-2.5 py-2 max-w-[260px]">
                            <div className="flex items-start gap-1.5">
                              {row.status === 'valid' ? (
                                <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 shrink-0 mt-0.5" />
                              ) : (
                                <AlertCircle
                                  className={`w-3.5 h-3.5 shrink-0 mt-0.5 ${
                                    row.status === 'error' ? 'text-red-600' : 'text-amber-600'
                                  }`}
                                />
                              )}
                              <div
                                className={`text-[11px] leading-snug ${
                                  row.status === 'error'
                                    ? 'text-red-800 font-medium'
                                    : row.status === 'warning'
                                      ? 'text-amber-900'
                                      : 'text-emerald-800'
                                }`}
                              >
                                {row.messages.join(' ')}
                              </div>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="px-3.5 py-2.5 bg-slate-50 border-t border-slate-200 flex flex-wrap items-center justify-between gap-2">
                <span className="text-[11px] text-slate-600">
                  {plottingPreview.summary.errorCount > 0
                    ? `Baris tidak valid (${plottingPreview.summary.errorCount}) otomatis dilewati saat simpan.`
                    : 'Seluruh baris siap disimpan & diterapkan otomatis ke plotting.'}
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setPlottingPreview(null)}
                    className="min-h-9 px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-100 text-xs font-semibold text-slate-700 cursor-pointer"
                  >
                    Batal
                  </button>
                  <button
                    type="button"
                    disabled={plottingImportBusy || plottingPreview.summary.importableCount === 0}
                    onClick={handleConfirmBulkPlottingImport}
                    className="min-h-9 px-4 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-40 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <CloudUpload className="w-3.5 h-3.5" />
                    <span>
                      {plottingImportBusy
                        ? 'Menyimpan...'
                        : `Simpan & Terapkan ${plottingPreview.summary.importableCount} Baris ke PocketBase`}
                    </span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Ringkasan Sirkuit Kelompok per Jadwal (1 Kelompok = 1 Sirkuit Stase) */}
        {sessionCircuitsSummary.length > 0 && (
          <div className="p-3.5 rounded-xl bg-teal-50/50 border border-teal-200 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-bold text-teal-950">
                Ringkasan Sirkuit Stase per Jadwal (1 Kelompok = 1 Set Stase 1–
                {activeConfig.stations.length})
              </span>
              <span className="text-[11px] font-medium text-teal-800">
                {prodiGroups.length} Sirkuit Kelompok Aktif
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              {sessionCircuitsSummary.map((item) => (
                <div
                  key={item.baseKey}
                  className="px-2.5 py-1.5 rounded-lg bg-white border border-teal-200/80 text-xs flex flex-wrap items-center gap-1.5"
                >
                  <span className="font-bold text-slate-900">
                    {isValidIsoDate(item.examDate)
                      ? formatShortIndonesianDate(item.examDate)
                      : 'Jadwal'}{' '}
                    · Sesi {item.sessionNumber}:
                  </span>
                  {item.groups.map((g, gIdx) => {
                    const plottedCount = plotting.filter(
                      (p) => p.prodiId === prodiId && p.groupId === g.id
                    ).length;
                    const isComplete = plottedCount >= activeConfig.stations.length;
                    return (
                      <span
                        key={g.id}
                        className={`px-1.5 py-0.5 rounded text-[11px] font-semibold font-mono-tabular ${
                          isComplete
                            ? 'bg-emerald-100 text-emerald-900'
                            : 'bg-slate-100 text-slate-700'
                        }`}
                      >
                        {item.groups.length > 1 ? `Sirkuit ${gIdx + 1}: ` : ''}
                        {g.name} ({plottedCount}/{activeConfig.stations.length})
                      </span>
                    );
                  })}
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Enhanced Examiner Plotting Table: Nama Penguji | Multi-Select Sirkuit Kelompok & Sesi | Jumlah & Ceklis Stase */}
        <div className="space-y-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="relative flex-1 max-w-sm">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={examinerSearch}
                onChange={(e) => setExaminerSearch(e.target.value)}
                placeholder="Cari nama dosen penguji..."
                className="w-full min-h-10 pl-9 pr-3 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
              />
            </div>
            <div className="text-xs text-slate-500">
              Menampilkan <strong className="font-mono-tabular text-slate-800">{allExaminerRows.length}</strong>{' '}
              penguji · <strong className="font-mono-tabular text-teal-700">{scheduleOptions.length}</strong>{' '}
              sirkuit kelompok &amp; sesi tersedia
            </div>
          </div>

          <div className="border border-slate-200 rounded-xl overflow-visible">
            <div className="overflow-x-auto overflow-y-visible">
              <table className="w-full text-sm text-left border-collapse">
                <thead className="bg-slate-50 text-xs font-semibold text-slate-600 border-b border-slate-200">
                  <tr>
                    <th className="px-4 py-3 min-w-[220px]">Nama Penguji</th>
                    <th className="px-4 py-3 min-w-[290px]">
                      Sirkuit Kelompok &amp; Sesi Jaga (1 Klp = 1 Set Stase)
                    </th>
                    <th className="px-4 py-3 min-w-[210px]">
                      Jumlah &amp; Stase (1–{activeConfig.stations.length})
                    </th>
                    <th className="px-4 py-3 text-right min-w-[130px]">Status Sync</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {allExaminerRows.map((ex, rowIndex) => {
                    const current = effectiveScheduleByExaminer.get(ex.id);
                    const selectedSlotKeys = current?.slotKeys || [];
                    const selectedStationId = current?.stationId || '';
                    const stationBySlotKey = current?.stationBySlotKey || {};
                    const rowStatus = rowSyncStatus[ex.id];
                    const isRowSaving = savingRowId === ex.id;
                    const checkedStaseCount = selectedSlotKeys.length;
                    const isActivePlotted = checkedStaseCount > 0;

                    // Map occupied `${slotKey}|${stationId}` -> other examiner's name on the EXACT same group circuit & station
                    const occupiedBySlotStation = new Map<string, string>();
                    const mySlotKeySet = new Set(selectedSlotKeys);
                    for (const otherEx of allExaminerRows) {
                      if (otherEx.id === ex.id) continue;
                      const otherInfo = effectiveScheduleByExaminer.get(otherEx.id);
                      if (!otherInfo) continue;
                      for (const otherSlotKey of otherInfo.slotKeys) {
                        if (!mySlotKeySet.has(otherSlotKey)) continue;
                        const otherSt =
                          otherInfo.stationBySlotKey[otherSlotKey] || otherInfo.stationId;
                        if (otherSt) {
                          const occKey = `${otherSlotKey}|${otherSt}`;
                          if (!occupiedBySlotStation.has(occKey)) {
                            occupiedBySlotStation.set(occKey, otherEx.name);
                          }
                        }
                      }
                    }

                    const resolveFallbackStationForSlot = (slotKey: string): string => {
                      if (stationBySlotKey[slotKey]) return stationBySlotKey[slotKey];
                      if (
                        selectedStationId &&
                        activeConfig.stations.some((s) => s.id === selectedStationId)
                      ) {
                        return selectedStationId;
                      }
                      const occupiedOnSlot = new Set<string>();
                      for (const [otherId, info] of effectiveScheduleByExaminer.entries()) {
                        if (otherId === ex.id) continue;
                        if (info.slotKeys.includes(slotKey)) {
                          const st = info.stationBySlotKey[slotKey] || info.stationId;
                          if (st) occupiedOnSlot.add(st);
                        }
                      }
                      const freeStation = activeConfig.stations.find(
                        (s) => !occupiedOnSlot.has(s.id)
                      );
                      if (freeStation) return freeStation.id;
                      const fallbackIdx =
                        activeConfig.stations.length > 0
                          ? rowIndex % activeConfig.stations.length
                          : 0;
                      return activeConfig.stations[fallbackIdx]?.id || '';
                    };

                    return (
                      <tr
                        key={ex.id}
                        className={`transition-colors ${
                          isActivePlotted ? 'bg-teal-50/20 hover:bg-teal-50/40' : 'hover:bg-slate-50/70'
                        }`}
                      >
                        {/* 1. Nama Penguji */}
                        <td className="px-4 py-3 align-middle">
                          <div className="font-semibold text-slate-900">{ex.name}</div>
                          <div className="text-[11px] font-mono-tabular text-slate-500 flex items-center gap-1.5 mt-0.5">
                            <span>@{ex.username}</span>
                            {isActivePlotted && (
                              <span className="px-1.5 py-0.2 rounded bg-teal-50 border border-teal-200 text-teal-800 font-sans font-semibold text-[10px]">
                                Aktif Jaga
                              </span>
                            )}
                          </div>
                        </td>

                        {/* 2. Dropdown Ceklis Sirkuit Kelompok & Sesi Jaga (1 Kelompok = 1 Set Stase) */}
                        <td className="px-4 py-3 align-middle">
                          <ScheduleMultiSelectDropdown
                            options={scheduleOptions}
                            selectedKeys={selectedSlotKeys}
                            disabled={isRowSaving}
                            onChange={(nextKeys) => {
                              const nextMap: Record<string, string> = {};
                              for (const k of nextKeys) {
                                nextMap[k] = resolveFallbackStationForSlot(k);
                              }
                              const primarySt =
                                (nextKeys[0] ? nextMap[nextKeys[0]] : '') ||
                                selectedStationId ||
                                activeConfig.stations[0]?.id ||
                                '';
                              void handleSaveExaminerSchedule(ex, primarySt, nextKeys, nextMap);
                            }}
                          />
                        </td>

                        {/* 3. Dropdown Ceklis Jumlah & Stase */}
                        <td className="px-4 py-3 align-middle">
                          <StationChecklistDropdown
                            stations={activeConfig.stations}
                            selectedSlotKeys={selectedSlotKeys}
                            optionByKey={scheduleOptionByKey}
                            stationBySlotKey={stationBySlotKey}
                            fallbackStationId={selectedStationId}
                            occupiedBySlotStation={occupiedBySlotStation}
                            disabled={isRowSaving}
                            onSelectStationForSlot={(targetSlotKey, nextStId) => {
                              const keysToUse =
                                selectedSlotKeys.length > 0
                                  ? selectedSlotKeys
                                  : scheduleOptions[0]
                                    ? [scheduleOptions[0].key]
                                    : [];
                              const effectiveTargetSlot =
                                selectedSlotKeys.length > 0
                                  ? targetSlotKey
                                  : keysToUse[0] || '';
                              const nextMap: Record<string, string> = {};
                              for (const k of keysToUse) {
                                if (k === effectiveTargetSlot) {
                                  nextMap[k] = nextStId;
                                } else {
                                  nextMap[k] = resolveFallbackStationForSlot(k);
                                }
                              }
                              const primarySt =
                                (keysToUse[0] ? nextMap[keysToUse[0]] : '') || nextStId;
                              void handleSaveExaminerSchedule(ex, primarySt, keysToUse, nextMap);
                            }}
                            onApplyStationToAllSlots={(nextStId) => {
                              const keysToUse =
                                selectedSlotKeys.length > 0
                                  ? selectedSlotKeys
                                  : scheduleOptions[0]
                                    ? [scheduleOptions[0].key]
                                    : [];
                              const nextMap: Record<string, string> = {};
                              for (const k of keysToUse) {
                                nextMap[k] = nextStId;
                              }
                              void handleSaveExaminerSchedule(ex, nextStId, keysToUse, nextMap);
                            }}
                          />
                        </td>

                        {/* 4. Status Auto-Sync & Hapus Plotting */}
                        <td className="px-4 py-3 align-middle text-right whitespace-nowrap">
                          <div className="inline-flex items-center justify-end gap-2">
                            {rowStatus === 'saving' || isRowSaving ? (
                              <span className="text-xs font-semibold text-teal-700">
                                Menyimpan...
                              </span>
                            ) : rowStatus === 'offline' ? (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-amber-50 border border-amber-200 text-[11px] font-semibold text-amber-800">
                                Antrean Offline
                              </span>
                            ) : rowStatus === 'saved' ? (
                              <span className="inline-flex items-center gap-1 text-xs font-semibold text-emerald-700">
                                <CheckCircle2 className="w-3.5 h-3.5" />
                                <span>Tersimpan</span>
                              </span>
                            ) : isActivePlotted ? (
                              <span className="inline-flex items-center gap-1 text-xs font-medium text-slate-600">
                                <Check className="w-3.5 h-3.5 text-teal-700" />
                                <span>{checkedStaseCount} sirkuit</span>
                              </span>
                            ) : (
                              <span className="text-xs text-slate-400">Belum dijadwalkan</span>
                            )}
                            {isActivePlotted && (
                              <button
                                type="button"
                                disabled={busy || isRowSaving}
                                onClick={() => handleRequestClearExaminerSchedule(ex)}
                                className="p-1.5 rounded-lg text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                                title="Hapus jadwal plotting penguji ini dari PocketBase"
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
          </div>
        </div>

        {/* Toggleable Detail Per-Group Matrix (1 Kelompok = 1 Sirkuit Stase) */}
        <div className="pt-3 border-t border-slate-200 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-slate-800">
                Matriks Detail Plotting per Kelompok ({prodiGroups.length} Sirkuit Kelompok)
              </h3>
              <p className="text-xs text-slate-500">
                Setiap kelompok memiliki 1 sirkuit Stase 1–{activeConfig.stations.length} terpisah.
                Otomatis tersinkron dari tabel di atas dan ke Menu Stase Prodi.
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowGroupMatrix((v) => !v)}
              className="px-3 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
            >
              {showGroupMatrix ? 'Sembunyikan Detail Kelompok' : 'Tampilkan Detail Kelompok'}
            </button>
          </div>

        {showGroupMatrix && (prodiGroups.length === 0 ? (
          <div className="py-10 text-center border border-dashed border-slate-200 rounded-xl text-sm text-slate-500">
            Belum ada kelompok mahasiswa pada {activeConfig.name}. Buat kelompok di tab Peserta &amp;
            Kelompok terlebih dahulu.
          </div>
        ) : (
          <div className="space-y-4">
            {prodiGroups.map((grp) => {
              const groupAssignments = plotting.filter(
                (p) => p.prodiId === prodiId && p.groupId === grp.id
              );
              const assignedIds = groupAssignments.map((a) => a.examinerId);
              const hasDuplicate = new Set(assignedIds).size !== assignedIds.length;
              const grpDate = getItemExamDate(grp, '');
              const grpSess = getItemSessionNumber(grp, 1);
              const parallelGroups = prodiGroups.filter(
                (other) =>
                  other.id !== grp.id &&
                  getItemExamDate(other, '') === grpDate &&
                  getItemSessionNumber(other, 1) === grpSess
              );
              const parallelExaminerConflict =
                parallelGroups.length > 0 &&
                groupAssignments.some((a) =>
                  plotting.some(
                    (p) =>
                      p.prodiId === prodiId &&
                      p.examinerId === a.examinerId &&
                      parallelGroups.some((pg) => pg.id === p.groupId)
                  )
                );

              return (
                <div key={grp.id} className="border border-slate-200 rounded-xl p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-2 border-b border-slate-100">
                    <div className="flex flex-wrap items-center gap-2">
                      <UserCheck className="w-4 h-4 text-teal-700" />
                      <span className="font-bold text-slate-900">{grp.name}</span>
                      <span className="px-2 py-0.5 rounded bg-teal-50 border border-teal-200 text-[11px] font-semibold text-teal-800">
                        1 Sirkuit Stase 1–{activeConfig.stations.length}
                      </span>
                      <span className="text-xs text-slate-500">· {grp.daySession}</span>
                    </div>

                    <div className="flex items-center gap-3 text-xs">
                      {hasDuplicate && (
                        <span className="text-amber-700 font-semibold inline-flex items-center gap-1">
                          <AlertCircle className="w-3.5 h-3.5" />
                          <span>Ada penguji ganda di kelompok ini</span>
                        </span>
                      )}
                      {parallelExaminerConflict && (
                        <span className="text-rose-700 font-semibold inline-flex items-center gap-1">
                          <AlertCircle className="w-3.5 h-3.5" />
                          <span>Penguji bentrok dengan kelompok lain di sesi sama</span>
                        </span>
                      )}
                      <span className="font-mono-tabular text-slate-600">
                        Terplot: {groupAssignments.length}/{activeConfig.stations.length} stase
                      </span>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3">
                    {rotationSlots.map((slot) => {
                      if (slot.type === 'REST') {
                        return (
                          <div
                            key={`rest-${slot.rotationNumber}`}
                            className="p-3 rounded-lg border border-amber-200 bg-amber-50/70 flex items-center gap-2.5"
                          >
                            <Coffee className="w-4 h-4 text-amber-700 shrink-0" />
                            <div>
                              <div className="text-xs font-mono-tabular font-bold text-amber-900">
                                Rotasi {slot.rotationNumber}
                              </div>
                              <div className="text-xs font-medium text-amber-800">
                                Stase Istirahat (Tanpa Penguji)
                              </div>
                            </div>
                          </div>
                        );
                      }

                      const st = slot.station!;
                      const currentAssign = groupAssignments.find((a) => a.stationId === st.id);

                      return (
                        <div key={st.id} className="p-3 rounded-lg border border-slate-200 bg-slate-50/50">
                          <div className="text-xs font-semibold text-slate-500 mb-1 truncate" title={st.name}>
                            R{slot.rotationNumber} · Stase {st.order}: {st.name}
                          </div>
                          <select
                            disabled={busy}
                            value={currentAssign?.examinerId || ''}
                            onChange={(e) => handlePlotChange(grp.id, st.id, e.target.value)}
                            className="w-full min-h-10 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
                          >
                            <option value="">-- Pilih Penguji --</option>
                            <option value="exm-shared-dosen">
                              Dosen Penguji (Akun Bersama: dosen)
                            </option>
                            {examiners.map((ex) => (
                              <option key={ex.id} value={ex.id}>
                                {ex.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      );
                    })}
                  </div>
                </div>
              );
            })}
          </div>
        ))}
        </div>
      </div>

      <HardDeleteConfirmModal
        open={Boolean(deleteDialog)}
        title={
          deleteDialog?.kind === 'examiner'
            ? 'Hapus Akun Dosen Penguji Permanen'
            : 'Hapus Jadwal Plotting Penguji Permanen'
        }
        description={
          deleteDialog?.kind === 'examiner'
            ? 'Akun dosen penguji beserta seluruh jadwal plotting dan penugasan biliknya akan dihapus permanen dari PocketBase.'
            : 'Seluruh jadwal jaga dan penugasan kelompok milik penguji ini pada prodi aktif akan dihapus permanen dari PocketBase.'
        }
        itemLabel={deleteDialog?.examinerName}
        summary={
          deleteDialog
            ? {
                plottingCount: deleteDialog.plottingCount,
                scopeLabel: activeConfig.shortName,
              }
            : undefined
        }
        busy={busy}
        onCancel={() => !busy && setDeleteDialog(null)}
        onConfirm={executeConfirmDeleteExaminerOrPlotting}
      />
    </div>
  );
};
