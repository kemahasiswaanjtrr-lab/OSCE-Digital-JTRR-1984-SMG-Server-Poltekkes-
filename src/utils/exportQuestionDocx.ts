import {
  AlignmentType,
  BorderStyle,
  Document,
  Packer,
  Paragraph,
  ShadingType,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import {
  ASSESSMENT_ASPECTS,
  ProdiConfig,
  QuestionItem,
  StationConfig,
} from '../types/osce';
import {
  detectActiveAspectsFromQuestion,
  extractExamTitleFromQuestion,
  getEffectiveStationDivisor,
  normalizeActiveAspects,
} from './osceHelpers';

const ASPECT_MAP = new Map(ASSESSMENT_ASPECTS.map((a) => [a.id, a]));

type DocxChild = Paragraph | Table;

function buildSectionTitle(title: string): Paragraph {
  return new Paragraph({
    spacing: { before: 200, after: 90 },
    shading: {
      type: ShadingType.CLEAR,
      color: 'auto',
      fill: 'F0FDFA',
    },
    border: {
      left: {
        color: '0F766E',
        space: 6,
        style: BorderStyle.SINGLE,
        size: 18,
      },
      bottom: {
        color: 'CCFBF1',
        space: 4,
        style: BorderStyle.SINGLE,
        size: 6,
      },
    },
    children: [
      new TextRun({
        text: title,
        bold: true,
        size: 22,
        color: '0F766E',
        font: 'Calibri',
      }),
    ],
  });
}

function buildMetadataLine(label: string, value: string): Paragraph {
  return new Paragraph({
    spacing: { after: 40 },
    children: [
      new TextRun({
        text: `${label}: `,
        bold: true,
        size: 20,
        color: '334155',
        font: 'Calibri',
      }),
      new TextRun({
        text: value,
        size: 20,
        color: '0F172A',
        font: 'Calibri',
      }),
    ],
  });
}

function buildDocumentHeader(title: string, subtitle: string, metaLine?: string): Paragraph[] {
  const out: Paragraph[] = [
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 40 },
      children: [
        new TextRun({
          text: title,
          bold: true,
          size: 26,
          color: '0F172A',
          font: 'Calibri',
        }),
      ],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: metaLine ? 40 : 160 },
      border: metaLine
        ? undefined
        : {
            bottom: {
              color: '0F766E',
              space: 6,
              style: BorderStyle.SINGLE,
              size: 16,
            },
          },
      children: [
        new TextRun({
          text: subtitle,
          bold: true,
          size: 22,
          color: '0F766E',
          font: 'Calibri',
        }),
      ],
    }),
  ];

  if (metaLine) {
    out.push(
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { after: 160 },
        border: {
          bottom: {
            color: '0F766E',
            space: 6,
            style: BorderStyle.SINGLE,
            size: 16,
          },
        },
        children: [
          new TextRun({
            text: metaLine,
            size: 19,
            color: '475569',
            font: 'Calibri',
          }),
        ],
      })
    );
  }

  return out;
}

function buildQuestionDocxBlocks({
  question,
  station,
  prodiConfig,
  pageBreakBefore = false,
}: {
  question: Pick<QuestionItem, 'stationOrder' | 'variantLabel' | 'scenario' | 'tasks' | 'activeAspects'>;
  station?: StationConfig;
  prodiConfig: ProdiConfig;
  pageBreakBefore?: boolean;
}): DocxChild[] {
  const stationOrder = station?.order ?? question.stationOrder;
  const stationName = station?.name || `Stase ${stationOrder}`;
  const examTitle = extractExamTitleFromQuestion(question, stationName);
  const activeAspects =
    Array.isArray(question.activeAspects) && question.activeAspects.length > 0
      ? normalizeActiveAspects(question.activeAspects)
      : detectActiveAspectsFromQuestion(question);
  const divisor = getEffectiveStationDivisor(activeAspects, prodiConfig.divisor);

  const scenarioParagraphs = (question.scenario || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const taskParagraphs = (Array.isArray(question.tasks) ? question.tasks : [])
    .map((t) => t.replace(/^\d+[.)]\s*/, '').trim())
    .filter(Boolean);

  const examinerInstructions = [
    'Lakukan verifikasi identitas mahasiswa (NIM dan Nama) yang masuk ke bilik sesuai daftar kelompok pada jadwal ujian aktif.',
    `Berikan penilaian objektif pada ${activeAspects.length} Aspek Penilaian Aktif (skala skor 0 s.d. 3 per aspek; pembagi stase ${divisor}; passing grade ${prodiConfig.passingGrade}).`,
    'Wajib memilih salah satu kategori Global Rating Scale (S = Superior, L = Lulus, B = Borderline, TL = Tidak Lulus) sebelum menekan tombol Validasi Nilai.',
    'Selama ujian berlangsung, penguji tidak diperkenankan memberikan petunjuk teknis atau intervensi jawaban kepada peserta.',
  ];

  return [
    // Parser-compatible STASE & Paket header
    new Paragraph({
      pageBreakBefore,
      spacing: { before: 140, after: 100 },
      children: [
        new TextRun({
          text: `STASE ${stationOrder} - ${question.variantLabel}`,
          bold: true,
          size: 24,
          color: '0F172A',
          font: 'Calibri',
        }),
      ],
    }),

    // Single-column shaded metadata box (every line keeps explicit "Label: Value" for clean re-import)
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: 100, type: WidthType.PERCENTAGE },
              shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F8FAFC' },
              margins: { top: 90, bottom: 90, left: 140, right: 140 },
              children: [
                buildMetadataLine('Program Studi', prodiConfig.name),
                buildMetadataLine('Nama Stase', `Stase ${stationOrder} — ${stationName}`),
                buildMetadataLine('Paket / Varian Soal', question.variantLabel),
                buildMetadataLine('Judul Pemeriksaan', examTitle),
              ],
            }),
          ],
        }),
      ],
    }),

    // SKENARIO
    buildSectionTitle('SKENARIO'),
    ...(scenarioParagraphs.length > 0
      ? scenarioParagraphs.map(
          (line) =>
            new Paragraph({
              spacing: { after: 90, line: 276 },
              children: [
                new TextRun({
                  text: line,
                  size: 22,
                  color: '1E293B',
                  font: 'Calibri',
                }),
              ],
            })
        )
      : [
          new Paragraph({
            spacing: { after: 90 },
            children: [
              new TextRun({
                text: '(Belum ada narasi skenario)',
                italics: true,
                size: 22,
                color: '64748B',
                font: 'Calibri',
              }),
            ],
          }),
        ]),

    // TUGAS PESERTA (Exact parser keyword: "Tugas:")
    buildSectionTitle('Tugas:'),
    ...(taskParagraphs.length > 0
      ? taskParagraphs.map(
          (task, idx) =>
            new Paragraph({
              spacing: { after: 75, line: 276 },
              indent: { left: 260 },
              children: [
                new TextRun({
                  text: `${idx + 1}. ${task}`,
                  size: 22,
                  color: '0F172A',
                  font: 'Calibri',
                }),
              ],
            })
        )
      : [
          new Paragraph({
            spacing: { after: 75 },
            children: [
              new TextRun({
                text: '(Belum ada daftar tugas peserta)',
                italics: true,
                size: 22,
                color: '64748B',
                font: 'Calibri',
              }),
            ],
          }),
        ]),

    // INSTRUKSI PENGUJI
    buildSectionTitle('INSTRUKSI PENGUJI'),
    ...examinerInstructions.map(
      (instr, idx) =>
        new Paragraph({
          spacing: { after: 65, line: 264 },
          indent: { left: 260 },
          children: [
            new TextRun({
              text: `${idx + 1}. ${instr}`,
              size: 20,
              color: '334155',
              font: 'Calibri',
            }),
          ],
        })
    ),

    // ASPEK PENILAIAN AKTIF
    buildSectionTitle('ASPEK PENILAIAN AKTIF'),
    new Paragraph({
      spacing: { after: 75 },
      children: [
        new TextRun({
          text: `Rubrik Stase (${activeAspects.length} Aspek Aktif • Pembagi: ${divisor} • Aspek 6 Wajib)`,
          bold: true,
          size: 20,
          color: '475569',
          font: 'Calibri',
        }),
      ],
    }),
    ...activeAspects.map((aid, idx) => {
      const meta = ASPECT_MAP.get(aid);
      const title = meta?.title || `Aspek ${aid}`;
      const suffix = aid === 6 ? ' (Wajib · Skor 0–3)' : ' (Skor 0–3)';
      return new Paragraph({
        spacing: { after: 55 },
        indent: { left: 260 },
        children: [
          new TextRun({
            text: `${idx + 1}. [Aspek ${aid}] ${title}${suffix}`,
            size: 20,
            color: '0F172A',
            font: 'Calibri',
          }),
        ],
      });
    }),
  ];
}

async function triggerDocxDownload(doc: Document, fileName: string): Promise<string> {
  const blob = await Packer.toBlob(doc);
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = fileName;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  return fileName;
}

export async function exportQuestionToDocx({
  question,
  station,
  prodiConfig,
}: {
  question: QuestionItem;
  station?: StationConfig;
  prodiConfig: ProdiConfig;
}): Promise<string> {
  const stationOrder = station?.order ?? question.stationOrder;
  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: {
              top: 900,
              bottom: 900,
              left: 1000,
              right: 1000,
            },
          },
        },
        children: [
          ...buildDocumentHeader(
            'DOKUMEN SOAL BILIK — ROAD (RADIOLOGY OSCE ASSESSMENT DASHBOARD)',
            `PROGRAM STUDI: ${prodiConfig.name.toUpperCase()}`
          ),
          ...buildQuestionDocxBlocks({
            question,
            station,
            prodiConfig,
            pageBreakBefore: false,
          }),
        ],
      },
    ],
  });

  const safeProdi = prodiConfig.shortName.replace(/[^a-zA-Z0-9_-]+/g, '_');
  const safeVariant = question.variantLabel.replace(/[^a-zA-Z0-9_-]+/g, '_');
  return triggerDocxDownload(
    doc,
    `Soal_OSCE_${safeProdi}_Stase_${stationOrder}_${safeVariant}.docx`
  );
}

export async function exportQuestionBankToDocx({
  questions,
  prodiConfig,
  filterLabel,
}: {
  questions: QuestionItem[];
  prodiConfig: ProdiConfig;
  filterLabel?: string;
}): Promise<string> {
  const sorted = [...questions].sort((a, b) => {
    if (a.stationOrder !== b.stationOrder) return a.stationOrder - b.stationOrder;
    return a.variantLabel.localeCompare(b.variantLabel, 'id');
  });

  const stationById = new Map(prodiConfig.stations.map((s) => [s.id, s]));
  const stationByOrder = new Map(prodiConfig.stations.map((s) => [s.order, s]));

  const children: DocxChild[] = [
    ...buildDocumentHeader(
      'DOKUMEN BANK SOAL — ROAD (RADIOLOGY OSCE ASSESSMENT DASHBOARD)',
      `PROGRAM STUDI: ${prodiConfig.name.toUpperCase()}`,
      `${filterLabel ? `${filterLabel} • ` : ''}Total ${sorted.length} Paket Soal • Format Standar Import/Export`
    ),
  ];

  sorted.forEach((q, idx) => {
    const station = stationById.get(q.stationId) || stationByOrder.get(q.stationOrder);
    children.push(
      ...buildQuestionDocxBlocks({
        question: q,
        station,
        prodiConfig,
        pageBreakBefore: idx > 0,
      })
    );
  });

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: {
              top: 900,
              bottom: 900,
              left: 1000,
              right: 1000,
            },
          },
        },
        children,
      },
    ],
  });

  const safeProdi = prodiConfig.shortName.replace(/[^a-zA-Z0-9_-]+/g, '_');
  return triggerDocxDownload(doc, `Bank_Soal_OSCE_${safeProdi}.docx`);
}

export async function exportQuestionTemplateDocx(prodiConfig: ProdiConfig): Promise<string> {
  const station1 = prodiConfig.stations[0];
  const station2 = prodiConfig.stations[1] || prodiConfig.stations[0];

  const guideItems = [
    'Setiap blok soal wajib diawali baris "STASE [Nomor] - Paket [Huruf]" (mis. STASE 1 - Paket A).',
    'Pertahankan judul bagian "SKENARIO" dan "Tugas:" (diikuti daftar bernomor 1, 2, 3, dst.) agar terbaca otomatis saat diunggah.',
    'Bagian "ASPEK PENILAIAN AKTIF" dengan kode "[Aspek 1]" s.d. "[Aspek 6]" akan otomatis terdeteksi sebagai aspek aktif pada rubrik.',
    'Anda dapat menggandakan blok STASE di bawah ini sesuai jumlah stase & varian paket yang dibutuhkan, lalu unggah kembali file .docx ini di menu Bank Soal OSCE.',
  ];

  const sampleQuestions: Array<{
    question: Pick<QuestionItem, 'stationOrder' | 'variantLabel' | 'scenario' | 'tasks' | 'activeAspects'>;
    station?: StationConfig;
  }> = [
    {
      station: station1,
      question: {
        stationOrder: station1?.order ?? 1,
        variantLabel: 'Paket A',
        scenario:
          'Seorang pasien laki-laki berusia 45 tahun datang ke instalasi radiologi dengan keluhan batuk berdahak lebih dari 3 minggu dan nyeri dada kanan. Dokter pengirim meminta pemeriksaan foto Thorax proyeksi PA.',
        tasks: [
          'Lakukan prosedur sebelum pemeriksaan, anamnesa singkat, dan verifikasi identitas pasien sesuai SPO.',
          'Siapkan peralatan radiografi dan kaset/detektor yang sesuai.',
          'Lakukan positioning pasien untuk proyeksi Thorax PA serta berikan instruksi pernapasan yang tepat.',
          'Terapkan prinsip proteksi radiasi bagi pasien dan lingkungan serta evaluasi kelayakan citra.',
        ],
        activeAspects: [1, 2, 3, 4, 5, 6],
      },
    },
    {
      station: station1,
      question: {
        stationOrder: station1?.order ?? 1,
        variantLabel: 'Paket B',
        scenario:
          'Seorang pasien perempuan berusia 29 tahun datang membawa surat permintaan pemeriksaan Thorax proyeksi PA untuk keperluan skrining pra-tindakan bedah elektif.',
        tasks: [
          'Lakukan anamnesa sebelum pemeriksaan termasuk konfirmasi kemungkinan kehamilan.',
          'Lakukan persiapan pasien dan atur faktor eksposi serta jarak fokus-detektor (FFD) yang standar.',
          'Lakukan penatalaksanaan pemeriksaan Thorax PA dan evaluasi kriteria citra layak baca.',
        ],
        activeAspects: [1, 3, 4, 5, 6],
      },
    },
    {
      station: station2,
      question: {
        stationOrder: station2?.order ?? 2,
        variantLabel: 'Paket A',
        scenario:
          'Pasien anak usia 8 tahun jatuh saat bersepeda dengan keluhan nyeri dan bengkak pada pergelangan tangan kanan. Dokter meminta pemeriksaan radiografi Antebrachii proyeksi AP dan Lateral.',
        tasks: [
          'Lakukan prosedur sebelum pemeriksaan dan komunikasi terapeutik kepada pasien dan orang tua.',
          'Lakukan persiapan pasien dan penatalaksanaan pemeriksaan radiografi Antebrachii AP dan Lateral dengan proteksi radiasi gonad.',
        ],
        activeAspects: [1, 3, 4, 6],
      },
    },
  ];

  const children: DocxChild[] = [
    ...buildDocumentHeader(
      'TEMPLATE BANK SOAL — ROAD (RADIOLOGY OSCE ASSESSMENT DASHBOARD)',
      `PROGRAM STUDI: ${prodiConfig.name.toUpperCase()}`,
      'Panduan & Contoh Format Standar Dokumen Soal (.docx)'
    ),
    new Table({
      width: { size: 100, type: WidthType.PERCENTAGE },
      rows: [
        new TableRow({
          children: [
            new TableCell({
              width: { size: 100, type: WidthType.PERCENTAGE },
              shading: { type: ShadingType.CLEAR, color: 'auto', fill: 'F0FDFA' },
              margins: { top: 100, bottom: 100, left: 150, right: 150 },
              children: [
                new Paragraph({
                  spacing: { after: 60 },
                  children: [
                    new TextRun({
                      text: 'PETUNJUK PENGISIAN TEMPLATE (Otomatis dilewati saat impor):',
                      bold: true,
                      size: 20,
                      color: '0F766E',
                      font: 'Calibri',
                    }),
                  ],
                }),
                ...guideItems.map(
                  (tip, idx) =>
                    new Paragraph({
                      spacing: { after: 45 },
                      children: [
                        new TextRun({
                          text: `${idx + 1}. ${tip}`,
                          size: 19,
                          color: '1E293B',
                          font: 'Calibri',
                        }),
                      ],
                    })
                ),
              ],
            }),
          ],
        }),
      ],
    }),
  ];

  sampleQuestions.forEach((sample, idx) => {
    children.push(
      ...buildQuestionDocxBlocks({
        question: sample.question,
        station: sample.station,
        prodiConfig,
        pageBreakBefore: idx > 0,
      })
    );
  });

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: {
              top: 900,
              bottom: 900,
              left: 1000,
              right: 1000,
            },
          },
        },
        children,
      },
    ],
  });

  const safeProdi = prodiConfig.shortName.replace(/[^a-zA-Z0-9_-]+/g, '_');
  return triggerDocxDownload(doc, `Template_Bank_Soal_OSCE_${safeProdi}.docx`);
}
