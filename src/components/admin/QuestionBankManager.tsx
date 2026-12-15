import React, { useEffect, useMemo, useState } from 'react';
import mammoth from 'mammoth/mammoth.browser';
import {
  AlertTriangle,
  BookOpen,
  Check,
  CheckCircle2,
  Circle,
  Edit3,
  Eye,
  FileDown,
  FileText,
  FileUp,
  LayoutGrid,
  List,
  Lock,
  Plus,
  Save,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import { ASSESSMENT_ASPECTS, ProdiConfig, ProdiId, QuestionItem } from '../../types/osce';
import {
  exportQuestionBankToDocx,
  exportQuestionTemplateDocx,
  exportQuestionToDocx,
} from '../../utils/exportQuestionDocx';
import {
  ParsedDocxQuestion,
  detectActiveAspectsFromQuestion,
  extractExamTitleFromQuestion,
  getEffectiveStationDivisor,
  normalizeActiveAspects,
  parseOsceDocxText,
} from '../../utils/osceHelpers';
import {
  batchHardDeleteQuestionsInPocketBase,
  hardDeleteQuestionInPocketBase,
} from '../../services/pocketbaseSync';
import { HardDeleteConfirmModal } from './HardDeleteConfirmModal';

interface QuestionBankManagerProps {
  configs: Record<ProdiId, ProdiConfig>;
  questionBank: QuestionItem[];
  activeQuestionIds: Record<ProdiId, Record<string, string>>;
  prodiId: ProdiId;
  token: string;
  onRefreshState: () => Promise<void>;
}

type ViewMode = 'list' | 'card';

const SAMPLE_DOCX_TEMPLATE = `STASE 1 - Paket A
SKENARIO
Seorang pasien laki-laki berusia 45 tahun datang ke instalasi radiologi dengan keluhan batuk berdahak lebih dari 3 minggu dan nyeri dada kanan. Dokter pengirim meminta pemeriksaan foto Thorax proyeksi PA.
Tugas:
1. Lakukan anamnesa singkat dan verifikasi identitas pasien sesuai SPO.
2. Siapkan peralatan radiografi dan kaset/detektor yang sesuai.
3. Lakukan positioning pasien untuk proyeksi Thorax PA serta berikan instruksi pernapasan yang tepat.
4. Terapkan prinsip proteksi radiasi bagi pasien dan lingkungan.

STASE 1 - Paket B
SKENARIO
Seorang pasien perempuan berusia 29 tahun datang membawa surat permintaan pemeriksaan Thorax proyeksi PA/AP untuk keperluan skrining pra-tindakan bedah elektif.
Tugas:
1. Verifikasi identitas dan kemungkinan kehamilan sebelum pemeriksaan.
2. Atur faktor eksposi dan jarak fokus-detektor (FFD) yang standar.
3. Posisikan pasien dengan tepat serta lakukan evaluasi kriteria citra Thorax yang layak baca.

STASE 2 - Paket A
SKENARIO
Pasien anak usia 8 tahun jatuh saat bersepeda dengan keluhan nyeri dan bengkak pada pergelangan tangan kanan. Dokter meminta pemeriksaan radiografi Antebrachii proyeksi AP dan Lateral.
Tugas:
1. Lakukan prosedur sebelum pemeriksaan dan komunikasi terapeutik kepada pasien dan orang tua.
2. Lakukan persiapan pasien dan positioning pemeriksaan radiografi Antebrachii AP dan Lateral dengan sikap profesional serta proteksi radiasi gonad.`;

const ASPECT_MAP = new Map(ASSESSMENT_ASPECTS.map((a) => [a.id, a]));

function getQuestionAspects(q: QuestionItem): number[] {
  if (Array.isArray(q.activeAspects) && q.activeAspects.length >= 1) {
    return normalizeActiveAspects(q.activeAspects);
  }
  return detectActiveAspectsFromQuestion(q);
}

function toggleAspectSelection(current: number[], aspectId: number): number[] {
  if (aspectId === 6) {
    return normalizeActiveAspects(current);
  }
  const next = current.includes(aspectId)
    ? current.filter((id) => id !== aspectId)
    : [...current, aspectId];
  return normalizeActiveAspects(next);
}

function parseTaskLines(rawText: string): string[] {
  return rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
}

interface QuestionAspectSelectorProps {
  selectedAspects: number[];
  prodiDivisor?: 12 | 14;
  onToggle: (aspectId: number) => void;
  onAutoDetect: () => void;
}

const QuestionAspectSelector: React.FC<QuestionAspectSelectorProps> = ({
  selectedAspects,
  prodiDivisor = 12,
  onToggle,
  onAutoDetect,
}) => {
  const normalized = normalizeActiveAspects(selectedAspects);
  const effectiveDivisor = getEffectiveStationDivisor(normalized, prodiDivisor);

  return (
    <div className="space-y-2.5 pt-2 border-t border-slate-200">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <div className="text-xs font-bold text-slate-900">
            Pilih Aspek Penilaian Aktif untuk Soal Ini
          </div>
          <div className="text-[11px] text-slate-500">
            Otomatis sinkron dari Daftar Tugas. Aspek 6 wajib aktif; aspek yang tidak dicentang
            terkunci di bilik penguji (Pembagi maks: /{effectiveDivisor}).
          </div>
        </div>

        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={onAutoDetect}
            className="px-2.5 py-1 rounded-md border border-teal-300 bg-teal-50 hover:bg-teal-100 text-[11px] font-semibold text-teal-900 inline-flex items-center gap-1 cursor-pointer"
          >
            <Sparkles className="w-3 h-3" />
            <span>Deteksi Otomatis</span>
          </button>
          <span className="px-2 py-0.5 rounded text-xs font-mono-tabular font-bold bg-emerald-100 text-emerald-800">
            Terpilih: {normalized.length} Aspek Aktif
          </span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-1.5">
        {ASSESSMENT_ASPECTS.map((aspect) => {
          const isMandatory = aspect.id === 6;
          const checked = isMandatory || normalized.includes(aspect.id);

          return (
            <button
              key={aspect.id}
              type="button"
              disabled={isMandatory}
              onClick={() => {
                if (!isMandatory) onToggle(aspect.id);
              }}
              className={`px-3 py-2 rounded-lg border text-left flex items-center justify-between gap-2 transition-colors ${
                isMandatory
                  ? 'border-teal-700 bg-teal-50/90 text-teal-950 cursor-default'
                  : checked
                  ? 'border-teal-700 bg-teal-50 text-teal-950 cursor-pointer'
                  : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 cursor-pointer'
              }`}
            >
              <div className="flex items-center gap-2.5 min-w-0">
                <span
                  className={`w-5 h-5 rounded border flex items-center justify-center shrink-0 text-[11px] font-mono-tabular font-bold ${
                    checked
                      ? 'bg-teal-700 border-teal-700 text-white'
                      : 'bg-white border-slate-300 text-slate-600'
                  }`}
                >
                  {checked ? <Check className="w-3.5 h-3.5" /> : aspect.id}
                </span>
                <span className="text-xs font-medium truncate">
                  {aspect.id}. {aspect.title}
                </span>
              </div>

              {isMandatory ? (
                <span className="px-2 py-0.5 rounded bg-teal-700 text-white text-[10px] font-bold inline-flex items-center gap-1 shrink-0">
                  <Lock className="w-2.5 h-2.5" />
                  <span>Wajib / Selalu Aktif</span>
                </span>
              ) : (
                <span
                  className={`text-[11px] font-semibold shrink-0 ${
                    checked ? 'text-teal-800' : 'text-slate-400'
                  }`}
                >
                  {checked ? 'Aktif' : 'Pilih'}
                </span>
              )}
            </button>
          );
        })}
      </div>
    </div>
  );
};

export const QuestionBankManager: React.FC<QuestionBankManagerProps> = ({
  configs,
  questionBank,
  activeQuestionIds,
  prodiId,
  token,
  onRefreshState,
}) => {
  const config = configs[prodiId];

  // View Mode: List (default) or Card
  const [viewMode, setViewMode] = useState<ViewMode>('list');
  const [stationFilter, setStationFilter] = useState<string>('ALL');

  // Upload & parse state
  const [parsingFile, setParsingFile] = useState(false);
  const [uploadedFileName, setUploadedFileName] = useState<string>('');
  const [parsedPreview, setParsedPreview] = useState<ParsedDocxQuestion[]>([]);
  const [replaceExisting, setReplaceExisting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [manualTextMode, setManualTextMode] = useState(false);
  const [rawPasteText, setRawPasteText] = useState('');

  // Manual create state (stationId or modal selector)
  const [addingStationId, setAddingStationId] = useState<string | null>(null);
  const [addTargetStationId, setAddTargetStationId] = useState<string>(
    config.stations[0]?.id || ''
  );
  const [newVariantLabel, setNewVariantLabel] = useState('Paket A');
  const [newScenario, setNewScenario] = useState('');
  const [newTasksText, setNewTasksText] = useState('');
  const [newActiveAspects, setNewActiveAspects] = useState<number[]>([6]);

  // Edit state
  const [editingQuestionId, setEditingQuestionId] = useState<string | null>(null);
  const [editVariantLabel, setEditVariantLabel] = useState('');
  const [editScenario, setEditScenario] = useState('');
  const [editTasksText, setEditTasksText] = useState('');
  const [editActiveAspects, setEditActiveAspects] = useState<number[]>([6]);

  // Detail modal state (Mode List)
  const [detailQuestion, setDetailQuestion] = useState<QuestionItem | null>(null);

  const [savingId, setSavingId] = useState<string | null>(null);
  const [exportingDocxId, setExportingDocxId] = useState<string | null>(null);
  const [downloadingTemplate, setDownloadingTemplate] = useState(false);
  const [exportingBankDocx, setExportingBankDocx] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [selectedQuestionIds, setSelectedQuestionIds] = useState<string[]>([]);
  const [deleteDialog, setDeleteDialog] = useState<{
    mode: 'single' | 'bulk';
    ids: string[];
    title: string;
    description: string;
    itemLabel: string;
  } | null>(null);
  const [deletingQuestions, setDeletingQuestions] = useState(false);

  // Reset transient view states strictly when Prodi workspace changes
  useEffect(() => {
    setStationFilter('ALL');
    setParsedPreview([]);
    setUploadedFileName('');
    setRawPasteText('');
    setAddingStationId(null);
    setAddTargetStationId(configs[prodiId].stations[0]?.id || '');
    setEditingQuestionId(null);
    setDetailQuestion(null);
    setSelectedQuestionIds([]);
    setDeleteDialog(null);
    setMessage(null);
  }, [prodiId, configs]);

  const prodiQuestions = useMemo(
    () =>
      questionBank
        .filter((q) => q.prodiId === prodiId)
        .sort((a, b) => {
          if (a.stationOrder !== b.stationOrder) return a.stationOrder - b.stationOrder;
          return a.variantLabel.localeCompare(b.variantLabel, 'id');
        }),
    [questionBank, prodiId]
  );

  const filteredListQuestions = useMemo(() => {
    if (stationFilter === 'ALL') return prodiQuestions;
    return prodiQuestions.filter((q) => q.stationId === stationFilter);
  }, [prodiQuestions, stationFilter]);

  const activeMap = activeQuestionIds[prodiId] || {};

  const handleDocxUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    setMessage(null);
    setParsingFile(true);
    setUploadedFileName(file.name);

    try {
      const arrayBuffer = await file.arrayBuffer();
      const result = await mammoth.extractRawText({ arrayBuffer });
      const parsed = parseOsceDocxText(result.value);

      if (parsed.length === 0) {
        setParsedPreview([]);
        setMessage({
          type: 'err',
          text: 'Tidak ditemukan blok soal berformat "STASE [Nomor]" dengan SKENARIO / Tugas pada dokumen Word tersebut.',
        });
        return;
      }

      setParsedPreview(parsed);
      setMessage({
        type: 'ok',
        text: `Berhasil membaca ${parsed.length} blok soal dari "${file.name}". Periksa pratinjau lalu klik Simpan ke Bank Soal.`,
      });
    } catch {
      setParsedPreview([]);
      setMessage({
        type: 'err',
        text: 'Gagal memproses file .docx. Pastikan file Microsoft Word (.docx) valid dan tidak terproteksi password.',
      });
    } finally {
      setParsingFile(false);
    }
  };

  const handleParseRawText = (textToParse: string) => {
    setMessage(null);
    const parsed = parseOsceDocxText(textToParse);
    if (parsed.length === 0) {
      setParsedPreview([]);
      setMessage({
        type: 'err',
        text: 'Format teks belum mengenali blok "STASE [Nomor]". Pastikan setiap blok diawali baris STASE 1, STASE 2, dst.',
      });
      return;
    }
    setUploadedFileName('Input Teks Standar');
    setParsedPreview(parsed);
  };

  const handleCommitBatch = async () => {
    if (parsedPreview.length === 0) return;
    setImporting(true);
    setMessage(null);

    try {
      const res = await fetch('/api/admin/questions/batch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          prodiId,
          replaceExisting,
          entries: parsedPreview,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: 'err', text: data.error || 'Gagal menyimpan bank soal.' });
        return;
      }

      const skippedInfo =
        Array.isArray(data.skipped) && data.skipped.length > 0
          ? ` (${data.skipped.length} blok dilewati: ${data.skipped.join(', ')})`
          : '';

      setMessage({
        type: 'ok',
        text: `${data.added} paket soal berhasil disimpan ke Bank Soal ${config.shortName}${skippedInfo}. Paket aktif otomatis menyinkronkan Nama Stase & Aspek Penilaian.`,
      });
      setParsedPreview([]);
      setUploadedFileName('');
      setRawPasteText('');
      await onRefreshState();
    } finally {
      setImporting(false);
    }
  };

  const handleActivateVariant = async (stationId: string, questionId: string) => {
    setSavingId(questionId);
    setMessage(null);
    try {
      const res = await fetch('/api/admin/questions/activate', {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ prodiId, stationId, questionId }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: 'err', text: data.error || 'Gagal mengaktifkan paket soal.' });
        return;
      }
      const st = config.stations.find((s) => s.id === stationId);
      const q = prodiQuestions.find((item) => item.id === questionId);
      const syncedStation = data.prodiConfig?.stations?.find(
        (s: { id: string; name: string; activeAspects?: number[] }) => s.id === stationId
      );
      const syncedStationName = syncedStation?.name || st?.name;
      const syncedAspectCount = Array.isArray(syncedStation?.activeAspects)
        ? syncedStation.activeAspects.length
        : q
        ? getQuestionAspects(q).length
        : 1;
      setMessage({
        type: 'ok',
        text: `Soal ${q?.variantLabel || ''} (Stase ${st?.order || ''}) diaktifkan. Pengaturan Stase otomatis tersinkronisasi: "${syncedStationName}" (${syncedAspectCount} aspek aktif).`,
      });
      await onRefreshState();
    } finally {
      setSavingId(null);
    }
  };

  const handleCreateManual = async (stationId: string) => {
    const tasks = parseTaskLines(newTasksText);

    if (!newScenario.trim() && tasks.length === 0) {
      setMessage({ type: 'err', text: 'Skenario atau daftar tugas wajib diisi.' });
      return;
    }

    const normalizedAspects = normalizeActiveAspects(newActiveAspects);

    setSavingId(`create-${stationId}`);
    setMessage(null);
    try {
      const res = await fetch('/api/admin/questions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          prodiId,
          stationId,
          variantLabel: newVariantLabel.trim() || 'Paket A',
          scenario: newScenario.trim(),
          tasks,
          activeAspects: normalizedAspects,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: 'err', text: data.error || 'Gagal menambah soal.' });
        return;
      }

      setAddingStationId(null);
      setNewScenario('');
      setNewTasksText('');
      setNewActiveAspects([6]);
      setMessage({ type: 'ok', text: 'Paket soal baru berhasil ditambahkan.' });
      await onRefreshState();
    } finally {
      setSavingId(null);
    }
  };

  const startEdit = (q: QuestionItem) => {
    setAddingStationId(null);
    setDetailQuestion(null);
    setEditingQuestionId(q.id);
    setEditVariantLabel(q.variantLabel);
    setEditScenario(q.scenario);
    setEditTasksText(q.tasks.join('\n'));
    setEditActiveAspects(getQuestionAspects(q));
  };

  const handleSaveEdit = async (questionId: string) => {
    const tasks = parseTaskLines(editTasksText);
    const normalizedAspects = normalizeActiveAspects(editActiveAspects);

    setSavingId(questionId);
    setMessage(null);
    try {
      const res = await fetch(`/api/admin/questions/${questionId}`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          variantLabel: editVariantLabel.trim() || 'Paket A',
          scenario: editScenario.trim(),
          tasks,
          activeAspects: normalizedAspects,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setMessage({ type: 'err', text: data.error || 'Gagal memperbarui soal.' });
        return;
      }
      const isEditedActive = activeMap[data.stationId] === questionId;
      setEditingQuestionId(null);
      setMessage({
        type: 'ok',
        text: isEditedActive
          ? `Perubahan soal & ${normalizedAspects.length} aspek penilaian tersimpan serta otomatis memperbarui Pengaturan Stase dan Bilik Penguji.`
          : `Perubahan paket soal dan ${normalizedAspects.length} aspek penilaian tersimpan.`,
      });
      await onRefreshState();
    } finally {
      setSavingId(null);
    }
  };

  const toggleSelectQuestion = (questionId: string) => {
    setSelectedQuestionIds((prev) =>
      prev.includes(questionId) ? prev.filter((id) => id !== questionId) : [...prev, questionId]
    );
  };

  const toggleSelectAllFiltered = () => {
    const visibleIds = filteredListQuestions.map((q) => q.id);
    const allSelected =
      visibleIds.length > 0 && visibleIds.every((id) => selectedQuestionIds.includes(id));
    if (allSelected) {
      setSelectedQuestionIds((prev) => prev.filter((id) => !visibleIds.includes(id)));
    } else {
      setSelectedQuestionIds((prev) => Array.from(new Set([...prev, ...visibleIds])));
    }
  };

  const handleDeleteQuestion = (questionId: string) => {
    const target = prodiQuestions.find((q) => q.id === questionId);
    const label = target
      ? `Stase ${target.stationOrder} — ${target.variantLabel}`
      : questionId;
    setDeleteDialog({
      mode: 'single',
      ids: [questionId],
      title: 'Hapus Paket Soal Permanen',
      description:
        'Soal ini akan dihapus permanen dari server dan PocketBase. Jika sedang aktif di bilik, sistem akan mengalihkan ke varian cadangan jika tersedia.',
      itemLabel: label,
    });
  };

  const handleRequestBulkDeleteQuestions = (targetQuestions: QuestionItem[], scopeLabel: string) => {
    if (targetQuestions.length === 0) return;
    setDeleteDialog({
      mode: 'bulk',
      ids: targetQuestions.map((q) => q.id),
      title: 'Kosongkan / Hapus Massal Bank Soal',
      description:
        'Seluruh paket soal yang dipilih akan dihapus permanen dari server dan PocketBase.',
      itemLabel: `${targetQuestions.length} Paket Soal — ${scopeLabel}`,
    });
  };

  const executeConfirmDeleteQuestions = async () => {
    if (!deleteDialog || deleteDialog.ids.length === 0) return;
    setDeletingQuestions(true);
    setMessage(null);
    try {
      if (deleteDialog.mode === 'single') {
        const questionId = deleteDialog.ids[0];
        setSavingId(questionId);
        const res = await fetch(`/api/admin/questions/${questionId}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok) {
          throw new Error('Gagal menghapus soal di server.');
        }
        await hardDeleteQuestionInPocketBase(questionId);
        if (detailQuestion?.id === questionId) setDetailQuestion(null);
        if (editingQuestionId === questionId) setEditingQuestionId(null);
        setSelectedQuestionIds((prev) => prev.filter((id) => id !== questionId));
        setMessage({
          type: 'ok',
          text: 'Data berhasil dihapus permanen dari PocketBase.',
        });
      } else {
        const res = await fetch('/api/admin/questions/bulk-delete', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ ids: deleteDialog.ids }),
        });
        const data = await res.json();
        if (!res.ok) {
          throw new Error(data.error || 'Gagal menghapus massal paket soal.');
        }
        const idsToDelete: string[] = Array.isArray(data.deletedQuestionIds)
          ? data.deletedQuestionIds
          : deleteDialog.ids;
        await batchHardDeleteQuestionsInPocketBase(idsToDelete);
        if (detailQuestion && idsToDelete.includes(detailQuestion.id)) setDetailQuestion(null);
        if (editingQuestionId && idsToDelete.includes(editingQuestionId)) setEditingQuestionId(null);
        setSelectedQuestionIds((prev) => prev.filter((id) => !idsToDelete.includes(id)));
        setMessage({
          type: 'ok',
          text: `Data berhasil dihapus permanen dari PocketBase (${idsToDelete.length} paket soal).`,
        });
      }
      setDeleteDialog(null);
      await onRefreshState();
    } catch (err) {
      setMessage({
        type: 'err',
        text: err instanceof Error ? err.message : 'Gagal menghapus soal dari PocketBase.',
      });
    } finally {
      setSavingId(null);
      setDeletingQuestions(false);
    }
  };

  const handleDownloadDocx = async (q: QuestionItem) => {
    setExportingDocxId(q.id);
    setMessage(null);
    try {
      const station = config.stations.find((s) => s.id === q.stationId);
      const fileName = await exportQuestionToDocx({
        question: q,
        station,
        prodiConfig: config,
      });
      setMessage({
        type: 'ok',
        text: `File Word (.docx) berhasil diunduh: ${fileName}`,
      });
    } catch {
      setMessage({
        type: 'err',
        text: 'Gagal membuat file Word (.docx) untuk soal ini.',
      });
    } finally {
      setExportingDocxId(null);
    }
  };

  const handleDownloadTemplateDocx = async () => {
    setDownloadingTemplate(true);
    setMessage(null);
    try {
      const fileName = await exportQuestionTemplateDocx(config);
      setMessage({
        type: 'ok',
        text: `Template soal Word (.docx) berhasil diunduh: ${fileName}`,
      });
    } catch {
      setMessage({
        type: 'err',
        text: 'Gagal membuat file template Word (.docx).',
      });
    } finally {
      setDownloadingTemplate(false);
    }
  };

  const handleExportBankDocx = async (questionsToExport: QuestionItem[], filterLabel?: string) => {
    if (questionsToExport.length === 0) return;
    setExportingBankDocx(true);
    setMessage(null);
    try {
      const fileName = await exportQuestionBankToDocx({
        questions: questionsToExport,
        prodiConfig: config,
        filterLabel,
      });
      setMessage({
        type: 'ok',
        text: `${questionsToExport.length} soal berhasil diekspor ke Word (.docx) sesuai template: ${fileName}`,
      });
    } catch {
      setMessage({
        type: 'err',
        text: 'Gagal mengekspor bank soal ke file Word (.docx).',
      });
    } finally {
      setExportingBankDocx(false);
    }
  };

  const openAddManualForList = () => {
    const targetSt =
      stationFilter !== 'ALL'
        ? config.stations.find((s) => s.id === stationFilter) || config.stations[0]
        : config.stations[0];
    if (!targetSt) return;
    const count = prodiQuestions.filter((q) => q.stationId === targetSt.id).length;
    const nextLetter = String.fromCharCode(65 + (count % 26));
    setEditingQuestionId(null);
    setAddTargetStationId(targetSt.id);
    setAddingStationId('LIST_MODAL');
    setNewVariantLabel(`Paket ${nextLetter}`);
    setNewScenario('');
    setNewTasksText('');
    setNewActiveAspects([6]);
  };

  const editingQuestionObj = editingQuestionId
    ? prodiQuestions.find((q) => q.id === editingQuestionId) || null
    : null;

  return (
    <div className="space-y-6">
      {/* Header Workspace */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-lg font-bold text-slate-900">Bank Soal OSCE</h2>
            <span className="px-2.5 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-xs font-bold text-teal-800">
              {config.name} ({config.stations.length} Stase)
            </span>
          </div>
          <p className="text-sm text-slate-500 mt-0.5">
            Unggah file Word (.docx) atau kelola varian soal tiap stase. Mengaktifkan sebuah soal
            otomatis mengisi Nama Stase &amp; Aspek Penilaian aktif pada Pengaturan Stase.
          </p>
        </div>

        {/* View Switcher: Mode List (Utama) | Mode Kartu */}
        <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-lg self-start lg:self-auto shrink-0">
          <button
            type="button"
            onClick={() => setViewMode('list')}
            className={`min-h-10 px-3.5 py-1.5 text-sm font-semibold rounded-md inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
              viewMode === 'list' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            <List className="w-4 h-4" />
            <span>Mode List</span>
          </button>
          <button
            type="button"
            onClick={() => setViewMode('card')}
            className={`min-h-10 px-3.5 py-1.5 text-sm font-semibold rounded-md inline-flex items-center gap-1.5 cursor-pointer transition-colors ${
              viewMode === 'card' ? 'bg-white text-slate-900 shadow-sm' : 'text-slate-600'
            }`}
          >
            <LayoutGrid className="w-4 h-4" />
            <span>Mode Kartu</span>
          </button>
        </div>
      </div>

      {message && (
        <div
          className={`p-3.5 rounded-xl border text-sm ${
            message.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-red-50 border-red-200 text-red-800'
          }`}
        >
          {message.text}
        </div>
      )}

      {/* Word (.docx) Upload & Auto-Parser Card */}
      <div className="bg-white border border-slate-200 rounded-xl p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-teal-50 border border-teal-200 text-teal-800 flex items-center justify-center shrink-0">
              <FileUp className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900">
                Upload Dokumen Soal Word (.docx) — {config.name}
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Format standar dokumen: setiap blok diawali baris{' '}
                <span className="font-mono-tabular font-semibold text-slate-700">
                  STASE [Nomor]
                </span>
                , diikuti bagian{' '}
                <span className="font-semibold text-slate-700">SKENARIO</span> dan bagian{' '}
                <span className="font-semibold text-slate-700">Tugas:</span>. Beberapa varian untuk
                stase yang sama otomatis disimpan sebagai Paket A, Paket B, dst.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={downloadingTemplate}
              onClick={handleDownloadTemplateDocx}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 disabled:opacity-50 text-xs font-semibold text-teal-800 inline-flex items-center gap-1.5 cursor-pointer"
            >
              <FileDown className="w-4 h-4" />
              <span>{downloadingTemplate ? 'Menyiapkan Template...' : 'Download Template (.docx)'}</span>
            </button>

            <button
              type="button"
              onClick={() => setManualTextMode((v) => !v)}
              className="min-h-10 px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
            >
              {manualTextMode ? 'Tutup Input Teks' : 'Tempel Teks Soal'}
            </button>

            <label className="min-h-10 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-sm font-semibold inline-flex items-center gap-2 cursor-pointer">
              <FileText className="w-4 h-4" />
              <span>{parsingFile ? 'Membaca .docx...' : 'Pilih File Word (.docx)'}</span>
              <input
                type="file"
                accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
                onChange={handleDocxUpload}
                className="hidden"
              />
            </label>
          </div>
        </div>

        {manualTextMode && (
          <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-semibold text-slate-700">
                Tempel teks soal berformat STASE [Nomor] / SKENARIO / Tugas:
              </span>
              <button
                type="button"
                onClick={() => {
                  setRawPasteText(SAMPLE_DOCX_TEMPLATE);
                  handleParseRawText(SAMPLE_DOCX_TEMPLATE);
                }}
                className="text-xs font-semibold text-teal-700 hover:underline cursor-pointer"
              >
                Muat Contoh Format Standar (Multi-Paket)
              </button>
            </div>
            <textarea
              rows={6}
              value={rawPasteText}
              onChange={(e) => setRawPasteText(e.target.value)}
              placeholder={`STASE 1 - Paket A\nSKENARIO\n...\nTugas:\n1. ...`}
              className="w-full p-3 rounded-lg border border-slate-300 bg-white text-sm font-mono-tabular"
            />
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => handleParseRawText(rawPasteText)}
                className="min-h-10 px-4 py-2 rounded-lg bg-slate-900 hover:bg-slate-800 text-white text-xs font-semibold cursor-pointer"
              >
                Deteksi &amp; Pratinjau Soal
              </button>
            </div>
          </div>
        )}

        {/* Parsed Preview Section */}
        {parsedPreview.length > 0 && (
          <div className="border-t border-slate-200 pt-4 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <div className="text-sm font-bold text-slate-900">
                  Pratinjau Hasil Ekstraksi ({parsedPreview.length} Blok Soal ·{' '}
                  {uploadedFileName})
                </div>
                <div className="text-xs text-slate-500">
                  Sistem mendeteksi judul pemeriksaan &amp; aspek penilaian otomatis dari Daftar
                  Tugas (Aspek 6 selalu aktif) untuk {config.shortName}.
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={replaceExisting}
                  onChange={(e) => setReplaceExisting(e.target.checked)}
                  className="w-4 h-4 accent-teal-700"
                />
                <span>Ganti seluruh bank soal {config.shortName} yang ada</span>
              </label>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 max-h-96 overflow-y-auto pr-1">
              {parsedPreview.map((item, idx) => {
                const matchedStation = config.stations.find((s) => s.order === item.stationOrder);
                const detectedTitle = extractExamTitleFromQuestion(item, matchedStation?.name);
                const detectedAspects = detectActiveAspectsFromQuestion(item);
                return (
                  <div
                    key={`${item.stationOrder}-${item.variantLabel}-${idx}`}
                    className={`p-3.5 rounded-xl border space-y-2 ${
                      matchedStation
                        ? 'border-slate-200 bg-slate-50'
                        : 'border-amber-300 bg-amber-50'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <div className="text-xs font-bold text-slate-900">
                        STASE {item.stationOrder} · {item.variantLabel}
                      </div>
                      {matchedStation ? (
                        <span className="text-xs font-semibold text-teal-800 truncate max-w-52">
                          {detectedTitle}
                        </span>
                      ) : (
                        <span className="text-xs font-semibold text-amber-800 inline-flex items-center gap-1">
                          <AlertTriangle className="w-3.5 h-3.5" />
                          <span>Melebihi {config.stations.length} stase</span>
                        </span>
                      )}
                    </div>
                    <p className="text-xs text-slate-700 line-clamp-2 whitespace-pre-line">
                      {item.scenario || '(Tanpa narasi skenario)'}
                    </p>
                    <div className="flex flex-wrap items-center gap-1">
                      {detectedAspects.map((aid) => (
                        <span
                          key={aid}
                          className="px-1.5 py-0.5 rounded bg-white border border-slate-200 text-[11px] font-medium text-slate-700"
                        >
                          {aid}. {ASPECT_MAP.get(aid)?.shortLabel}
                        </span>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>

            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => {
                  setParsedPreview([]);
                  setUploadedFileName('');
                }}
                className="min-h-10 px-4 py-2 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 cursor-pointer"
              >
                Batal Pratinjau
              </button>
              <button
                type="button"
                disabled={importing}
                onClick={handleCommitBatch}
                className="min-h-10 px-5 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-sm font-semibold inline-flex items-center gap-2 cursor-pointer"
              >
                <Save className="w-4 h-4" />
                <span>
                  {importing
                    ? 'Menyimpan...'
                    : `Simpan ${parsedPreview.length} Soal ke Bank Soal`}
                </span>
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Main Questions Directory */}
      {viewMode === 'list' ? (
        /* MODE LIST (Tabel Ringkas - Utama) */
        <div className="bg-white border border-slate-200 rounded-xl overflow-hidden">
          <div className="p-4 sm:p-5 border-b border-slate-200 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Daftar Soal OSCE ({filteredListQuestions.length}) — {config.shortName}
                </h3>
                <p className="text-xs text-slate-500">
                  Maksimal 1 soal aktif per stase. Mengaktifkan soal otomatis menyinkronkan Nama
                  Stase &amp; Aspek Rubrik aktif pada bilik penguji.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto shrink-0">
                <button
                  type="button"
                  disabled={exportingBankDocx || filteredListQuestions.length === 0}
                  onClick={() => {
                    const activeStation = config.stations.find((s) => s.id === stationFilter);
                    const filterDesc =
                      stationFilter === 'ALL'
                        ? 'Semua Stase'
                        : activeStation
                        ? `Stase ${activeStation.order} (${activeStation.name})`
                        : undefined;
                    void handleExportBankDocx(filteredListQuestions, filterDesc);
                  }}
                  className="min-h-10 px-3.5 py-2 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 disabled:opacity-50 text-xs font-semibold text-teal-800 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <FileDown className="w-4 h-4" />
                  <span>
                    {exportingBankDocx
                      ? 'Mengekspor...'
                      : `Export Word (${filteredListQuestions.length} Soal)`}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={openAddManualForList}
                  className="min-h-10 px-3.5 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Plus className="w-4 h-4" />
                  <span>Tambah Soal Manual</span>
                </button>

                {selectedQuestionIds.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      handleRequestBulkDeleteQuestions(
                        prodiQuestions.filter((q) => selectedQuestionIds.includes(q.id)),
                        `Pilihan KOC (${config.shortName})`
                      )
                    }
                    className="min-h-10 px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Trash2 className="w-4 h-4" />
                    <span>Kosongkan Data Terpilih ({selectedQuestionIds.length})</span>
                  </button>
                )}

                {filteredListQuestions.length > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      handleRequestBulkDeleteQuestions(
                        filteredListQuestions,
                        stationFilter === 'ALL'
                          ? `Semua Stase ${config.shortName}`
                          : `Stase ${
                              config.stations.find((s) => s.id === stationFilter)?.order ?? ''
                            } ${config.shortName}`
                      )
                    }
                    className="min-h-10 px-3 py-2 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 text-rose-700 text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                    <span>
                      Hapus Semua ({filteredListQuestions.length})
                    </span>
                  </button>
                )}
              </div>
            </div>

            {/* Horizontal Station Navigation Tab Bar */}
            <div
              role="tablist"
              aria-label="Filter Stase Bank Soal"
              className="flex items-center gap-1.5 overflow-x-auto pb-1"
            >
              <button
                type="button"
                role="tab"
                aria-selected={stationFilter === 'ALL'}
                onClick={() => setStationFilter('ALL')}
                className={`min-h-9 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 border transition-colors cursor-pointer ${
                  stationFilter === 'ALL'
                    ? 'bg-slate-900 border-slate-900 text-white shadow-xs'
                    : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                }`}
              >
                Semua Stase ({prodiQuestions.length})
              </button>

              {config.stations.map((st) => {
                const count = prodiQuestions.filter((q) => q.stationId === st.id).length;
                const active = stationFilter === st.id;
                return (
                  <button
                    key={st.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setStationFilter(st.id)}
                    title={st.name}
                    className={`min-h-9 px-3 py-1.5 rounded-lg text-xs font-semibold whitespace-nowrap shrink-0 border transition-colors cursor-pointer ${
                      active
                        ? 'bg-teal-700 border-teal-700 text-white shadow-xs'
                        : 'bg-slate-50 border-slate-200 text-slate-700 hover:bg-slate-100'
                    }`}
                  >
                    Stase {st.order} ({count})
                  </button>
                );
              })}
            </div>
          </div>

          {filteredListQuestions.length === 0 ? (
            <div className="py-12 px-4 text-center text-sm text-slate-500">
              Belum ada paket soal tersimpan untuk filter ini di {config.name}. Unggah file Word
              (.docx) di atas atau klik &quot;Tambah Soal Manual&quot;.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead className="bg-slate-50 border-b border-slate-200 text-xs font-bold text-slate-600 uppercase tracking-wide">
                  <tr>
                    <th className="px-3 py-3 w-10 text-center">
                      <input
                        type="checkbox"
                        aria-label="Pilih semua soal"
                        checked={
                          filteredListQuestions.length > 0 &&
                          filteredListQuestions.every((q) => selectedQuestionIds.includes(q.id))
                        }
                        onChange={toggleSelectAllFiltered}
                        className="h-4 w-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500 cursor-pointer"
                      />
                    </th>
                    <th className="px-4 py-3 whitespace-nowrap">Stase</th>
                    <th className="px-4 py-3 whitespace-nowrap">Paket / Varian</th>
                    <th className="px-4 py-3 min-w-[260px]">
                      Judul Pemeriksaan &amp; Ringkasan Skenario
                    </th>
                    <th className="px-4 py-3 min-w-[250px]">
                      Daftar Tugas &amp; Aspek Penilaian Aktif
                    </th>
                    <th className="px-4 py-3 whitespace-nowrap">Status Aktif</th>
                    <th className="px-4 py-3 text-right whitespace-nowrap">Aksi</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-200 text-sm">
                  {filteredListQuestions.map((q) => {
                    const station = config.stations.find((s) => s.id === q.stationId);
                    const isActive = activeMap[q.stationId] === q.id;
                    const detectedTitle = extractExamTitleFromQuestion(q, station?.name);
                    const detectedAspects = getQuestionAspects(q);
                    const isSelected = selectedQuestionIds.includes(q.id);

                    return (
                      <tr
                        key={q.id}
                        className={`align-top transition-colors ${
                          isSelected
                            ? 'bg-rose-50/50'
                            : isActive
                              ? 'bg-teal-50/40'
                              : 'hover:bg-slate-50/80'
                        }`}
                      >
                        <td className="px-3 py-3.5 text-center">
                          <input
                            type="checkbox"
                            aria-label={`Pilih soal Stase ${q.stationOrder} ${q.variantLabel}`}
                            checked={isSelected}
                            onChange={() => toggleSelectQuestion(q.id)}
                            className="h-4 w-4 rounded border-slate-300 text-rose-600 focus:ring-rose-500 cursor-pointer"
                          />
                        </td>
                        <td className="px-4 py-3.5 whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-slate-900 text-white text-xs font-mono-tabular font-bold">
                            Stase {q.stationOrder}
                          </div>
                          {station && (
                            <div
                              className="text-xs text-slate-500 mt-1 max-w-[140px] truncate"
                              title={station.name}
                            >
                              {station.name}
                            </div>
                          )}
                        </td>

                        <td className="px-4 py-3.5 whitespace-nowrap">
                          <span className="inline-block px-2.5 py-1 rounded-md bg-slate-100 border border-slate-200 text-xs font-bold text-slate-800">
                            {q.variantLabel}
                          </span>
                        </td>

                        <td className="px-4 py-3.5 max-w-sm">
                          <div className="text-sm font-bold text-slate-900">{detectedTitle}</div>
                          <p className="text-xs text-slate-600 mt-1 line-clamp-2 leading-relaxed">
                            {q.scenario || '(Tanpa narasi skenario)'}
                          </p>
                        </td>

                        <td className="px-4 py-3.5 max-w-sm space-y-2">
                          {q.tasks.length === 0 ? (
                            <div className="text-xs text-slate-400">Belum ada tugas</div>
                          ) : (
                            <ul className="text-xs text-slate-700 space-y-0.5 list-decimal pl-4">
                              {q.tasks.slice(0, 2).map((t, idx) => (
                                <li key={idx} className="line-clamp-1">
                                  {t.replace(/^\d+[.)]\s*/, '')}
                                </li>
                              ))}
                              {q.tasks.length > 2 && (
                                <li className="list-none -ml-4 text-[11px] font-semibold text-slate-500">
                                  +{q.tasks.length - 2} tugas lainnya
                                </li>
                              )}
                            </ul>
                          )}

                          <div className="flex flex-wrap gap-1">
                            {detectedAspects.map((aid) => (
                              <span
                                key={aid}
                                className="px-1.5 py-0.5 rounded bg-teal-50 border border-teal-200 text-[11px] font-semibold text-teal-900"
                              >
                                {aid}. {ASPECT_MAP.get(aid)?.shortLabel}
                              </span>
                            ))}
                          </div>
                        </td>

                        <td className="px-4 py-3.5 whitespace-nowrap">
                          {isActive ? (
                            <div className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-emerald-100 border border-emerald-300 text-emerald-900 text-xs font-bold">
                              <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
                              <span>Aktif di Bilik</span>
                            </div>
                          ) : (
                            <button
                              type="button"
                              disabled={savingId === q.id}
                              onClick={() => handleActivateVariant(q.stationId, q.id)}
                              className="min-h-9 px-3 py-1.5 rounded-lg border border-teal-700 bg-white hover:bg-teal-700 hover:text-white text-teal-800 text-xs font-semibold inline-flex items-center gap-1.5 transition-colors cursor-pointer"
                            >
                              <Circle className="w-3.5 h-3.5" />
                              <span>
                                {savingId === q.id ? 'Mengaktifkan...' : 'Aktifkan Soal'}
                              </span>
                            </button>
                          )}
                        </td>

                        <td className="px-4 py-3.5 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => setDetailQuestion(q)}
                              className="min-h-9 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 cursor-pointer"
                              title="Lihat Detail Soal"
                            >
                              <Eye className="w-3.5 h-3.5" />
                              <span>Detail</span>
                            </button>
                            <button
                              type="button"
                              disabled={exportingDocxId === q.id}
                              onClick={() => handleDownloadDocx(q)}
                              className="min-h-9 px-2.5 py-1.5 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 disabled:opacity-50 text-xs font-semibold text-teal-800 inline-flex items-center gap-1 cursor-pointer"
                              title="Unduh Soal Format Word (.docx)"
                            >
                              <FileDown className="w-3.5 h-3.5" />
                              <span>{exportingDocxId === q.id ? '...' : 'Word (.docx)'}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => startEdit(q)}
                              className="min-h-9 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Edit3 className="w-3.5 h-3.5" />
                              <span>Edit</span>
                            </button>
                            <button
                              type="button"
                              disabled={savingId === q.id}
                              onClick={() => handleDeleteQuestion(q.id)}
                              className="min-h-9 px-2.5 py-1.5 rounded-lg border border-red-200 bg-white hover:bg-red-50 text-xs font-semibold text-red-700 inline-flex items-center gap-1 cursor-pointer"
                              title="Hapus soal"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        /* MODE KARTU (Per-Station View) */
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-base font-bold text-slate-900">
              Daftar Stase &amp; Paket Soal Aktif — {config.name}
            </h3>
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-xs text-slate-500 font-mono-tabular">
                Total {prodiQuestions.length} paket soal tersimpan
              </span>
              <button
                type="button"
                disabled={exportingBankDocx || prodiQuestions.length === 0}
                onClick={() => void handleExportBankDocx(prodiQuestions, 'Semua Stase')}
                className="min-h-9 px-3 py-1.5 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 disabled:opacity-50 text-xs font-semibold text-teal-800 inline-flex items-center gap-1.5 cursor-pointer"
              >
                <FileDown className="w-3.5 h-3.5" />
                <span>
                  {exportingBankDocx
                    ? 'Mengekspor...'
                    : `Export Bank Soal (${prodiQuestions.length} .docx)`}
                </span>
              </button>
              {prodiQuestions.length > 0 && (
                <button
                  type="button"
                  onClick={() =>
                    handleRequestBulkDeleteQuestions(
                      prodiQuestions,
                      `Seluruh Bank Soal ${config.shortName}`
                    )
                  }
                  className="min-h-9 px-3 py-1.5 rounded-lg border border-rose-300 bg-rose-50 hover:bg-rose-100 text-xs font-semibold text-rose-700 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Kosongkan Bank Soal ({prodiQuestions.length})</span>
                </button>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4">
            {config.stations.map((station) => {
              const variants = prodiQuestions.filter((q) => q.stationId === station.id);
              const activeQId = activeMap[station.id];
              const activeVariant = variants.find((v) => v.id === activeQId) || null;
              const isAddingHere = addingStationId === station.id;

              return (
                <div
                  key={station.id}
                  className="bg-white border border-slate-200 rounded-xl p-5 space-y-4"
                >
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
                    <div>
                      <div className="flex items-center gap-2 text-xs font-semibold text-slate-500">
                        <BookOpen className="w-3.5 h-3.5 text-teal-700" />
                        <span className="font-mono-tabular">Stase {station.order}</span>
                        <span aria-hidden="true">·</span>
                        <span>{variants.length} varian soal</span>
                        {activeVariant && (
                          <>
                            <span aria-hidden="true">·</span>
                            <span className="text-teal-800 font-bold">
                              Aktif: {activeVariant.variantLabel}
                            </span>
                          </>
                        )}
                      </div>
                      <h4 className="text-base font-bold text-slate-900 mt-0.5">{station.name}</h4>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setEditingQuestionId(null);
                        setAddingStationId(isAddingHere ? null : station.id);
                        const nextLetter = String.fromCharCode(65 + (variants.length % 26));
                        setNewVariantLabel(`Paket ${nextLetter}`);
                        setNewScenario('');
                        setNewTasksText('');
                        setNewActiveAspects([6]);
                      }}
                      className="min-h-10 px-3.5 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-800 inline-flex items-center gap-1.5 self-start sm:self-auto cursor-pointer"
                    >
                      {isAddingHere ? (
                        <>
                          <X className="w-3.5 h-3.5" />
                          <span>Tutup Form</span>
                        </>
                      ) : (
                        <>
                          <Plus className="w-3.5 h-3.5" />
                          <span>Tambah Varian Manual</span>
                        </>
                      )}
                    </button>
                  </div>

                  {/* Manual Add Form */}
                  {isAddingHere && (
                    <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-3">
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                        <div>
                          <label className="block text-xs font-semibold text-slate-600 mb-1">
                            Nama Paket / Varian
                          </label>
                          <input
                            type="text"
                            value={newVariantLabel}
                            onChange={(e) => setNewVariantLabel(e.target.value)}
                            placeholder="Paket A"
                            className="w-full min-h-10 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
                          />
                        </div>
                        <div className="sm:col-span-2 flex items-end text-xs text-slate-500 pb-2">
                          Setiap baris pada kolom Tugas otomatis dijadikan poin daftar tugas
                          peserta.
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">
                          Skenario Kasus
                        </label>
                        <textarea
                          rows={3}
                          value={newScenario}
                          onChange={(e) => setNewScenario(e.target.value)}
                          placeholder="Tuliskan narasi skenario klinis untuk stase ini..."
                          className="w-full p-3 rounded-lg border border-slate-300 bg-white text-sm"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-semibold text-slate-600 mb-1">
                          Daftar Tugas Pemeriksaan (1 tugas per baris)
                        </label>
                        <textarea
                          rows={3}
                          value={newTasksText}
                          onChange={(e) => {
                            const val = e.target.value;
                            setNewTasksText(val);
                            setNewActiveAspects(
                              detectActiveAspectsFromQuestion({
                                scenario: newScenario,
                                tasks: parseTaskLines(val),
                              })
                            );
                          }}
                          placeholder={`1. Lakukan prosedur sebelum pemeriksaan / anamnesa\n2. Lakukan penatalaksanaan pemeriksaan\n3. Lakukan evaluasi citra`}
                          className="w-full p-3 rounded-lg border border-slate-300 bg-white text-sm"
                        />
                      </div>

                      <QuestionAspectSelector
                        selectedAspects={newActiveAspects}
                        prodiDivisor={config.divisor}
                        onToggle={(aid) =>
                          setNewActiveAspects((prev) => toggleAspectSelection(prev, aid))
                        }
                        onAutoDetect={() =>
                          setNewActiveAspects(
                            detectActiveAspectsFromQuestion({
                              scenario: newScenario,
                              tasks: parseTaskLines(newTasksText),
                            })
                          )
                        }
                      />

                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setAddingStationId(null)}
                          className="min-h-10 px-4 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 cursor-pointer"
                        >
                          Batal
                        </button>
                        <button
                          type="button"
                          disabled={savingId === `create-${station.id}`}
                          onClick={() => handleCreateManual(station.id)}
                          className="min-h-10 px-4 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                        >
                          <Save className="w-3.5 h-3.5" />
                          <span>Simpan Paket Soal</span>
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Existing Variants Grid */}
                  {variants.length === 0 ? (
                    <p className="text-sm text-slate-500">
                      Belum ada soal tersimpan untuk stase ini. Unggah file .docx atau tambah
                      varian secara manual.
                    </p>
                  ) : (
                    <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                      {variants.map((q) => {
                        const isActive = q.id === activeQId;
                        const detectedTitle = extractExamTitleFromQuestion(q, station.name);
                        const detectedAspects = getQuestionAspects(q);

                        return (
                          <div
                            key={q.id}
                            className={`p-4 rounded-xl border flex flex-col justify-between gap-3 ${
                              isActive
                                ? 'border-teal-700 bg-teal-50/50'
                                : 'border-slate-200 bg-slate-50/50'
                            }`}
                          >
                            <div className="space-y-2.5">
                              <div className="flex items-center justify-between gap-2">
                                <span className="text-sm font-bold text-slate-900">
                                  {q.variantLabel} · {detectedTitle}
                                </span>
                                {isActive ? (
                                  <span className="text-xs font-bold text-emerald-700 inline-flex items-center gap-1">
                                    <CheckCircle2 className="w-4 h-4" />
                                    <span>Paket Aktif di Bilik</span>
                                  </span>
                                ) : (
                                  <span className="text-xs text-slate-400">Cadangan</span>
                                )}
                              </div>

                              <div className="space-y-1">
                                <div className="text-xs font-semibold text-slate-500">SKENARIO</div>
                                <p className="text-xs text-slate-800 leading-relaxed whitespace-pre-line">
                                  {q.scenario || '(Kosong)'}
                                </p>
                              </div>

                              <div className="space-y-1">
                                <div className="text-xs font-semibold text-slate-500">TUGAS</div>
                                {q.tasks.length === 0 ? (
                                  <p className="text-xs text-slate-400">Belum ada tugas.</p>
                                ) : (
                                  <ul className="space-y-1 text-xs text-slate-700 list-disc pl-4">
                                    {q.tasks.map((task, idx) => (
                                      <li key={idx}>{task}</li>
                                    ))}
                                  </ul>
                                )}
                              </div>

                              <div className="flex flex-wrap gap-1 pt-1">
                                {detectedAspects.map((aid) => (
                                  <span
                                    key={aid}
                                    className="px-2 py-0.5 rounded bg-white border border-slate-200 text-[11px] font-medium text-slate-700"
                                  >
                                    {aid}. {ASPECT_MAP.get(aid)?.shortLabel}
                                  </span>
                                ))}
                              </div>
                            </div>

                            <div className="pt-2 border-t border-slate-200/80 flex flex-wrap items-center justify-between gap-2">
                              <button
                                type="button"
                                disabled={isActive || savingId === q.id}
                                onClick={() => handleActivateVariant(station.id, q.id)}
                                className={`min-h-9 px-3 py-1.5 rounded-lg text-xs font-semibold cursor-pointer ${
                                  isActive
                                    ? 'bg-emerald-700 text-white cursor-default'
                                    : 'bg-teal-700 hover:bg-teal-800 text-white'
                                }`}
                              >
                                {isActive ? 'Sedang Aktif' : 'Aktifkan Paket'}
                              </button>

                              <div className="flex flex-wrap items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={exportingDocxId === q.id}
                                  onClick={() => handleDownloadDocx(q)}
                                  className="min-h-9 px-2.5 py-1.5 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 disabled:opacity-50 text-xs font-semibold text-teal-800 inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <FileDown className="w-3.5 h-3.5" />
                                  <span>{exportingDocxId === q.id ? 'Menyiapkan...' : 'Unduh Word (.docx)'}</span>
                                </button>
                                <button
                                  type="button"
                                  onClick={() => startEdit(q)}
                                  className="min-h-9 px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Edit3 className="w-3.5 h-3.5" />
                                  <span>Edit</span>
                                </button>
                                <button
                                  type="button"
                                  disabled={savingId === q.id}
                                  onClick={() => handleDeleteQuestion(q.id)}
                                  className="min-h-9 px-2.5 py-1.5 rounded-lg border border-red-200 bg-white hover:bg-red-50 text-xs font-semibold text-red-700 inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                  <span>Hapus</span>
                                </button>
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Modal: Detail Soal (Mode List) */}
      {detailQuestion && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setDetailQuestion(null)}
        >
          <div
            className="bg-white border border-slate-200 rounded-2xl max-w-2xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3 pb-3 border-b border-slate-200">
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <span className="px-2.5 py-0.5 rounded-md bg-slate-900 text-white text-xs font-mono-tabular font-bold">
                    STASE {detailQuestion.stationOrder}
                  </span>
                  <span className="px-2.5 py-0.5 rounded-md bg-teal-50 border border-teal-200 text-teal-800 text-xs font-bold">
                    {detailQuestion.variantLabel}
                  </span>
                  {activeMap[detailQuestion.stationId] === detailQuestion.id && (
                    <span className="px-2.5 py-0.5 rounded-md bg-emerald-100 text-emerald-900 text-xs font-bold inline-flex items-center gap-1">
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      <span>Aktif di Bilik</span>
                    </span>
                  )}
                </div>
                <h3 className="text-lg font-bold text-slate-900 mt-2">
                  {extractExamTitleFromQuestion(
                    detailQuestion,
                    config.stations.find((s) => s.id === detailQuestion.stationId)?.name
                  )}
                </h3>
              </div>

              <button
                type="button"
                onClick={() => setDetailQuestion(null)}
                className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-bold text-slate-500 uppercase tracking-wide">
                Skenario Klinis
              </div>
              <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 text-sm text-slate-800 leading-relaxed whitespace-pre-line">
                {detailQuestion.scenario || '(Tidak ada narasi skenario)'}
              </div>
            </div>

            <div className="space-y-1.5">
              <div className="text-xs font-bold text-slate-500 uppercase tracking-wide">
                Daftar Tugas Peserta
              </div>
              {detailQuestion.tasks.length === 0 ? (
                <p className="text-sm text-slate-400">Belum ada tugas.</p>
              ) : (
                <ol className="space-y-2 list-decimal pl-5 text-sm text-slate-800 leading-relaxed">
                  {detailQuestion.tasks.map((t, idx) => (
                    <li key={idx}>{t.replace(/^\d+[.)]\s*/, '')}</li>
                  ))}
                </ol>
              )}
            </div>

            <div className="space-y-2 pt-2 border-t border-slate-200">
              <div className="text-xs font-bold text-teal-800 inline-flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5" />
                <span>{getQuestionAspects(detailQuestion).length} Aspek Penilaian Aktif</span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {getQuestionAspects(detailQuestion).map((aid) => {
                  const asp = ASPECT_MAP.get(aid);
                  return (
                    <div
                      key={aid}
                      className="px-3 py-2 rounded-lg bg-teal-50/70 border border-teal-200 text-xs font-semibold text-teal-950 flex items-center gap-2"
                    >
                      <span className="w-5 h-5 rounded bg-white border border-teal-300 font-mono-tabular font-bold flex items-center justify-center shrink-0">
                        {aid}
                      </span>
                      <span>{asp?.title}</span>
                    </div>
                  );
                })}
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-200">
              {activeMap[detailQuestion.stationId] !== detailQuestion.id ? (
                <button
                  type="button"
                  disabled={savingId === detailQuestion.id}
                  onClick={async () => {
                    await handleActivateVariant(detailQuestion.stationId, detailQuestion.id);
                    setDetailQuestion(null);
                  }}
                  className="min-h-10 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-white text-xs font-semibold cursor-pointer"
                >
                  Aktifkan Soal &amp; Sinkronkan Stase
                </button>
              ) : (
                <span className="text-xs font-semibold text-emerald-700">
                  Soal ini sedang aktif pada bilik penguji.
                </span>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={exportingDocxId === detailQuestion.id}
                  onClick={() => handleDownloadDocx(detailQuestion)}
                  className="min-h-10 px-4 py-2 rounded-lg border border-teal-300 bg-teal-50 hover:bg-teal-100 disabled:opacity-50 text-xs font-semibold text-teal-800 inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <FileDown className="w-3.5 h-3.5" />
                  <span>
                    {exportingDocxId === detailQuestion.id
                      ? 'Menyiapkan .docx...'
                      : 'Unduh Word (.docx)'}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => startEdit(detailQuestion)}
                  className="min-h-10 px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
                >
                  Edit Soal
                </button>
                <button
                  type="button"
                  onClick={() => setDetailQuestion(null)}
                  className="min-h-10 px-4 py-2 rounded-lg bg-slate-900 text-white text-xs font-semibold cursor-pointer"
                >
                  Tutup
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Add Soal Manual from Mode List */}
      {addingStationId === 'LIST_MODAL' && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setAddingStationId(null)}
        >
          <div
            className="bg-white border border-slate-200 rounded-2xl max-w-xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <h3 className="text-base font-bold text-slate-900">
                Tambah Paket Soal Manual — {config.shortName}
              </h3>
              <button
                type="button"
                onClick={() => setAddingStationId(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Pilih Stase
                </label>
                <select
                  value={addTargetStationId}
                  onChange={(e) => setAddTargetStationId(e.target.value)}
                  className="w-full min-h-10 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
                >
                  {config.stations.map((st) => (
                    <option key={st.id} value={st.id}>
                      Stase {st.order} · {st.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-semibold text-slate-600 mb-1">
                  Nama Paket / Varian
                </label>
                <input
                  type="text"
                  value={newVariantLabel}
                  onChange={(e) => setNewVariantLabel(e.target.value)}
                  placeholder="Paket A"
                  className="w-full min-h-10 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Skenario Kasus
              </label>
              <textarea
                rows={4}
                value={newScenario}
                onChange={(e) => setNewScenario(e.target.value)}
                placeholder="Tuliskan narasi skenario klinis untuk stase ini..."
                className="w-full p-3 rounded-lg border border-slate-300 bg-white text-sm"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Daftar Tugas Pemeriksaan (1 tugas per baris)
              </label>
              <textarea
                rows={4}
                value={newTasksText}
                onChange={(e) => {
                  const val = e.target.value;
                  setNewTasksText(val);
                  setNewActiveAspects(
                    detectActiveAspectsFromQuestion({
                      scenario: newScenario,
                      tasks: parseTaskLines(val),
                    })
                  );
                }}
                placeholder={`1. Lakukan prosedur sebelum pemeriksaan / anamnesa\n2. Lakukan persiapan pasien\n3. Lakukan penatalaksanaan pemeriksaan\n4. Lakukan prosedur setelah pemeriksaan / evaluasi citra`}
                className="w-full p-3 rounded-lg border border-slate-300 bg-white text-sm"
              />
            </div>

            <QuestionAspectSelector
              selectedAspects={newActiveAspects}
              prodiDivisor={config.divisor}
              onToggle={(aid) => setNewActiveAspects((prev) => toggleAspectSelection(prev, aid))}
              onAutoDetect={() =>
                setNewActiveAspects(
                  detectActiveAspectsFromQuestion({
                    scenario: newScenario,
                    tasks: parseTaskLines(newTasksText),
                  })
                )
              }
            />

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setAddingStationId(null)}
                className="min-h-10 px-4 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={savingId === `create-${addTargetStationId}`}
                onClick={() => handleCreateManual(addTargetStationId)}
                className="min-h-10 px-4 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>Simpan Paket Soal</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal: Edit Soal (Shared for Mode List & Mode Kartu) */}
      {editingQuestionObj && (
        <div
          className="fixed inset-0 z-50 bg-slate-900/50 backdrop-blur-xs flex items-center justify-center p-4"
          onClick={() => setEditingQuestionId(null)}
        >
          <div
            className="bg-white border border-slate-200 rounded-2xl max-w-2xl w-full max-h-[90vh] overflow-y-auto p-6 space-y-4 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between pb-3 border-b border-slate-200">
              <div>
                <h3 className="text-base font-bold text-slate-900">
                  Edit Soal Stase {editingQuestionObj.stationOrder} ·{' '}
                  {editingQuestionObj.variantLabel}
                </h3>
                {activeMap[editingQuestionObj.stationId] === editingQuestionObj.id && (
                  <p className="text-xs font-semibold text-emerald-700 mt-0.5">
                    Soal ini sedang Aktif di Bilik — perubahan langsung memperbarui Pengaturan Stase
                    &amp; Bilik Penguji.
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={() => setEditingQuestionId(null)}
                className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Nama Paket / Varian
              </label>
              <input
                type="text"
                value={editVariantLabel}
                onChange={(e) => setEditVariantLabel(e.target.value)}
                className="w-full sm:w-64 min-h-10 px-3 py-1.5 rounded-lg border border-slate-300 bg-white text-sm"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Skenario Kasus
              </label>
              <textarea
                rows={4}
                value={editScenario}
                onChange={(e) => setEditScenario(e.target.value)}
                className="w-full p-3 rounded-lg border border-slate-300 bg-white text-sm"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-slate-600 mb-1">
                Daftar Tugas (1 tugas per baris)
              </label>
              <textarea
                rows={4}
                value={editTasksText}
                onChange={(e) => {
                  const val = e.target.value;
                  setEditTasksText(val);
                  setEditActiveAspects(
                    detectActiveAspectsFromQuestion({
                      scenario: editScenario,
                      tasks: parseTaskLines(val),
                    })
                  );
                }}
                className="w-full p-3 rounded-lg border border-slate-300 bg-white text-sm"
              />
            </div>

            <QuestionAspectSelector
              selectedAspects={editActiveAspects}
              prodiDivisor={config.divisor}
              onToggle={(aid) => setEditActiveAspects((prev) => toggleAspectSelection(prev, aid))}
              onAutoDetect={() =>
                setEditActiveAspects(
                  detectActiveAspectsFromQuestion({
                    scenario: editScenario,
                    tasks: parseTaskLines(editTasksText),
                  })
                )
              }
            />

            <div className="flex justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setEditingQuestionId(null)}
                className="min-h-10 px-4 py-1.5 rounded-lg border border-slate-300 bg-white text-xs font-semibold text-slate-700 cursor-pointer"
              >
                Batal
              </button>
              <button
                type="button"
                disabled={savingId === editingQuestionObj.id}
                onClick={() => handleSaveEdit(editingQuestionObj.id)}
                className="min-h-10 px-4 py-1.5 rounded-lg bg-teal-700 hover:bg-teal-800 disabled:opacity-50 text-white text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Save className="w-3.5 h-3.5" />
                <span>Simpan Perubahan</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <HardDeleteConfirmModal
        open={Boolean(deleteDialog)}
        title={deleteDialog?.title || 'Hapus Paket Soal Permanen'}
        description={deleteDialog?.description || ''}
        itemLabel={deleteDialog?.itemLabel}
        summary={
          deleteDialog
            ? {
                questionsCount: deleteDialog.ids.length,
                scopeLabel: config.shortName,
              }
            : undefined
        }
        busy={deletingQuestions}
        onCancel={() => !deletingQuestions && setDeleteDialog(null)}
        onConfirm={executeConfirmDeleteQuestions}
      />
    </div>
  );
};
