import React, { useMemo, useState } from 'react';
import { BarChart3 } from 'lucide-react';
import {
  GLOBAL_RATING_OPTIONS,
  GlobalRatingCode,
  NblMethod,
  ProdiConfig,
  ScoreRecord,
  StationNblInfo,
  Student,
} from '../../types/osce';
import {
  computeAllStationsNbl,
  formatNblSourceNote,
  getNblMethodShortLabel,
  getStandardChecklistScore,
  normalizeNblMethod,
} from '../../utils/osceHelpers';

interface ScoreSummaryDashboardProps {
  config: ProdiConfig;
  scores: ScoreRecord[];
  filteredStudents: Student[];
  selectedGroupLabel: string;
  stationNblMap?: Record<string, StationNblInfo>;
  nblMethod?: NblMethod;
}

type ChartMode = 'distribution' | 'average';

interface ScoreBandSummary {
  sangatBaik: number; // >= 85
  kompeten: number;   // cutoff .. 84.99
  borderline: number; // 60 .. < cutoff
  kurang: number;     // < 60
}

interface StationDistributionStat {
  stationId: string;
  order: number;
  name: string;
  count: number;
  passedCount: number;
  passRate: number;
  cutoffScore: number;
  nblNote: string;
  average: number;
  min: number;
  max: number;
  bands: ScoreBandSummary;
  globalCounts: Record<GlobalRatingCode, number>;
}

const BAND_META = [
  { key: 'sangatBaik' as const, label: '85 - 100 (Sangat Baik)', short: '≥ 85', color: '#059669', textClass: 'text-emerald-700' },
  { key: 'kompeten' as const, label: '≥ NBL – 84,9 (Lulus NBL)', short: '≥ NBL', color: '#0d9488', textClass: 'text-teal-700' },
  { key: 'borderline' as const, label: '60 – < NBL (Di Bawah NBL)', short: '60–<NBL', color: '#d97706', textClass: 'text-amber-700' },
  { key: 'kurang' as const, label: '< 60 (Perlu Pembinaan)', short: '< 60', color: '#dc2626', textClass: 'text-red-700' },
];

export const ScoreSummaryDashboard: React.FC<ScoreSummaryDashboardProps> = ({
  config,
  scores,
  filteredStudents,
  selectedGroupLabel,
  stationNblMap,
  nblMethod,
}) => {
  const [chartMode, setChartMode] = useState<ChartMode>('distribution');
  const [focusedStationId, setFocusedStationId] = useState<string | null>(null);
  const effectiveMethod = normalizeNblMethod(nblMethod ?? config.nblMethod);

  const filteredStudentIds = useMemo(
    () => new Set(filteredStudents.map((s) => s.id)),
    [filteredStudents]
  );

  // Strict validated scores only, matching active prodi & current filter scope
  const validatedScores = useMemo(() => {
    return scores.filter(
      (sc) =>
        sc.prodiId === config.prodiId &&
        sc.validated === true &&
        filteredStudentIds.has(sc.studentId)
    );
  }, [scores, config.prodiId, filteredStudentIds]);

  const effectiveNblMap = useMemo(
    () => stationNblMap ?? computeAllStationsNbl(config, validatedScores, effectiveMethod),
    [stationNblMap, config, validatedScores, effectiveMethod]
  );

  const stationStats = useMemo<StationDistributionStat[]>(() => {
    const defaultPg = config.passingGrade || 75;
    return config.stations.map((st) => {
      const stScores = validatedScores.filter((sc) => sc.stationId === st.id);
      const count = stScores.length;
      const nblInfo = effectiveNblMap[st.id];
      const cutoffScore = nblInfo?.cutoffScore ?? defaultPg;
      const nblNote = formatNblSourceNote(nblInfo);

      const bands: ScoreBandSummary = {
        sangatBaik: 0,
        kompeten: 0,
        borderline: 0,
        kurang: 0,
      };
      const globalCounts: Record<GlobalRatingCode, number> = {
        S: 0,
        L: 0,
        B: 0,
        TL: 0,
      };

      if (count === 0) {
        return {
          stationId: st.id,
          order: st.order,
          name: st.name,
          count: 0,
          passedCount: 0,
          passRate: 0,
          cutoffScore,
          nblNote,
          average: 0,
          min: 0,
          max: 0,
          bands,
          globalCounts,
        };
      }

      let sum = 0;
      let passedCount = 0;
      let min = Infinity;
      let max = -Infinity;

      for (const sc of stScores) {
        const val = getStandardChecklistScore(sc, st);
        sum += val;
        if (val < min) min = val;
        if (val > max) max = val;
        if (val >= cutoffScore) passedCount++;

        if (val >= 85 && val >= cutoffScore) {
          bands.sangatBaik++;
        } else if (val >= cutoffScore) {
          bands.kompeten++;
        } else if (val >= 60) {
          bands.borderline++;
        } else {
          bands.kurang++;
        }

        if (sc.globalRating && sc.globalRating in globalCounts) {
          globalCounts[sc.globalRating]++;
        }
      }

      return {
        stationId: st.id,
        order: st.order,
        name: st.name,
        count,
        passedCount,
        passRate: Math.round((passedCount / count) * 100),
        cutoffScore,
        nblNote,
        average: Math.round((sum / count) * 100) / 100,
        min: Math.round(min * 100) / 100,
        max: Math.round(max * 100) / 100,
        bands,
        globalCounts,
      };
    });
  }, [config.stations, config.passingGrade, validatedScores, effectiveNblMap]);

  const overallMetrics = useMemo(() => {
    const totalValidated = validatedScores.length;
    if (totalValidated === 0) {
      return {
        totalValidated: 0,
        overallAverage: 0,
        passRate: 0,
        highestStation: null as StationDistributionStat | null,
        lowestStation: null as StationDistributionStat | null,
      };
    }

    const totalSum = stationStats.reduce((acc, st) => acc + st.average * st.count, 0);
    const totalPassed = stationStats.reduce((acc, st) => acc + st.passedCount, 0);
    const populatedStations = stationStats.filter((st) => st.count > 0);
    const sortedByAvg = [...populatedStations].sort((a, b) => b.average - a.average);

    return {
      totalValidated,
      overallAverage: Math.round((totalSum / totalValidated) * 100) / 100,
      passRate: Math.round((totalPassed / totalValidated) * 100),
      highestStation: sortedByAvg[0] || null,
      lowestStation: sortedByAvg[sortedByAvg.length - 1] || null,
    };
  }, [validatedScores, stationStats]);

  const activeStation = useMemo(() => {
    if (focusedStationId) {
      const found = stationStats.find((s) => s.stationId === focusedStationId);
      if (found) return found;
    }
    return stationStats.find((s) => s.count > 0) || stationStats[0] || null;
  }, [focusedStationId, stationStats]);

  // SVG Chart Geometry
  const chartWidth = Math.max(640, config.stations.length * 104 + 90);
  const chartHeight = 250;
  const padLeft = 46;
  const padRight = 24;
  const padTop = 22;
  const padBottom = 46;
  const plotWidth = chartWidth - padLeft - padRight;
  const plotHeight = chartHeight - padTop - padBottom;
  const slotWidth = config.stations.length > 0 ? plotWidth / config.stations.length : plotWidth;
  const barWidth = Math.min(48, Math.max(26, slotWidth * 0.52));

  return (
    <section className="bg-white border border-slate-200 rounded-xl p-5 space-y-5">
      {/* Header Row */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2">
            <BarChart3 className="w-4 h-4 text-teal-700 shrink-0" />
            <h3 className="text-base font-bold text-slate-900">Dashboard Ringkasan Nilai</h3>
          </div>
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-500">
            <span>{config.shortName}</span>
            <span aria-hidden="true">·</span>
            <span>{selectedGroupLabel}</span>
            <span aria-hidden="true">·</span>
            <span className="font-mono-tabular font-medium text-slate-700">
              {overallMetrics.totalValidated} skor tervalidasi
            </span>
            <span aria-hidden="true">·</span>
            <span className="font-mono-tabular font-semibold text-teal-800">
              NBL: {getNblMethodShortLabel(effectiveMethod)}
            </span>
          </div>
        </div>

        {/* Chart Mode Segmented Control */}
        <div
          className="inline-flex items-center gap-1 p-1 bg-slate-100 border border-slate-200 rounded-lg self-start lg:self-auto shrink-0"
          role="tablist"
          aria-label="Mode Grafik Ringkasan Nilai"
        >
          <button
            type="button"
            role="tab"
            aria-selected={chartMode === 'distribution'}
            onClick={() => setChartMode('distribution')}
            className={`min-h-8 px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              chartMode === 'distribution'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Distribusi Rentang Nilai
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={chartMode === 'average'}
            onClick={() => setChartMode('average')}
            className={`min-h-8 px-3 py-1.5 rounded-md text-xs font-semibold whitespace-nowrap shrink-0 transition-colors cursor-pointer ${
              chartMode === 'average'
                ? 'bg-white text-slate-900 shadow-xs'
                : 'text-slate-600 hover:text-slate-900'
            }`}
          >
            Rata-Rata &amp; Sebaran
          </button>
        </div>
      </div>

      {/* High-level Validated Metrics Strip (Hairline-separated, unboxed metrics) */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4 py-3.5 border-y border-slate-100">
        <div>
          <div className="text-xs text-slate-500">Skor Tervalidasi</div>
          <div className="text-xl font-bold font-mono-tabular text-slate-900 mt-0.5">
            {overallMetrics.totalValidated}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-500">Rata-Rata Keseluruhan</div>
          <div className="text-xl font-bold font-mono-tabular text-teal-700 mt-0.5">
            {overallMetrics.totalValidated > 0 ? overallMetrics.overallAverage.toFixed(2) : '-'}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-500">Ketuntasan Per Stase</div>
          <div className="text-xl font-bold font-mono-tabular text-slate-900 mt-0.5">
            {overallMetrics.totalValidated > 0 ? `${overallMetrics.passRate}%` : '-'}
          </div>
        </div>
        <div>
          <div className="text-xs text-slate-500">Stase Tertinggi</div>
          <div className="text-sm font-semibold text-slate-900 mt-1 truncate">
            {overallMetrics.highestStation ? (
              <>
                <span className="font-mono-tabular text-emerald-700">
                  {overallMetrics.highestStation.average.toFixed(1)}
                </span>{' '}
                <span className="text-slate-600 font-normal">
                  · Stase {overallMetrics.highestStation.order}
                </span>
              </>
            ) : (
              '-'
            )}
          </div>
        </div>
      </div>

      {/* Chart Area or Empty State */}
      {overallMetrics.totalValidated === 0 ? (
        <div className="py-10 px-4 text-center bg-slate-50/70 rounded-xl space-y-1.5">
          <p className="text-sm font-semibold text-slate-700">
            Belum ada skor tervalidasi untuk ditampilkan pada grafik distribusi.
          </p>
          <p className="text-xs text-slate-500 max-w-xl mx-auto">
            Grafik distribusi nilai per stase akan terisi otomatis segera setelah dosen penguji
            memvalidasi penilaian peserta pada stase masing-masing.
          </p>
        </div>
      ) : (
        <div className="space-y-4">
          {/* Legend */}
          <div className="flex flex-wrap items-center justify-between gap-3 text-xs text-slate-600">
            {chartMode === 'distribution' ? (
              <div className="flex flex-wrap items-center gap-4">
                {BAND_META.map((band) => (
                  <div key={band.key} className="inline-flex items-center gap-1.5">
                    <span
                      className="w-3 h-3 rounded-xs shrink-0"
                      style={{ backgroundColor: band.color }}
                      aria-hidden="true"
                    />
                    <span>{band.label}</span>
                  </div>
                ))}
              </div>
            ) : (
              <div className="flex flex-wrap items-center gap-4">
                <div className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded-xs bg-teal-600 shrink-0" aria-hidden="true" />
                  <span>Rata-Rata ≥ NBL Stase</span>
                </div>
                <div className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-3 rounded-xs bg-red-600 shrink-0" aria-hidden="true" />
                  <span>Rata-Rata &lt; NBL Stase</span>
                </div>
                <div className="inline-flex items-center gap-1.5">
                  <span className="w-4 border-t-2 border-dashed border-amber-600 shrink-0" aria-hidden="true" />
                  <span>Garis Cut-off (NBL) Per Stase</span>
                </div>
                <div className="inline-flex items-center gap-1.5">
                  <span className="w-3 h-0.5 bg-slate-700 shrink-0" aria-hidden="true" />
                  <span>Rentang Min – Maks</span>
                </div>
              </div>
            )}
            <span className="text-slate-400">Klik batang stase untuk detail distribusi</span>
          </div>

          {/* Responsive SVG Chart */}
          <div className="overflow-x-auto pb-1">
            <svg
              viewBox={`0 0 ${chartWidth} ${chartHeight}`}
              className="w-full min-w-[600px] h-auto select-none"
              role="img"
              aria-label="Grafik distribusi nilai per stase dari skor tervalidasi"
            >
              {/* Horizontal Grid Lines (0%, 25%, 50%, 75%, 100%) */}
              {[0, 25, 50, 75, 100].map((tick) => {
                const y = padTop + plotHeight - (tick / 100) * plotHeight;
                return (
                  <g key={tick}>
                    <line
                      x1={padLeft}
                      y1={y}
                      x2={chartWidth - padRight}
                      y2={y}
                      stroke="#e2e8f0"
                      strokeWidth="1"
                    />
                    <text
                      x={padLeft - 8}
                      y={y + 4}
                      textAnchor="end"
                      fontSize="11"
                      fill="#64748b"
                      className="font-mono-tabular"
                    >
                      {chartMode === 'distribution' ? `${tick}%` : tick}
                    </text>
                  </g>
                );
              })}

              {/* Reference Baseline in Average Mode (individual station NBL markers drawn per bar) */}

              {/* Station Bars */}
              {stationStats.map((st, idx) => {
                const cx = padLeft + slotWidth * idx + slotWidth / 2;
                const x = cx - barWidth / 2;
                const isSelected = activeStation?.stationId === st.stationId;

                if (st.count === 0) {
                  return (
                    <g
                      key={st.stationId}
                      className="cursor-pointer"
                      onClick={() => setFocusedStationId(st.stationId)}
                    >
                      <rect
                        x={x}
                        y={padTop + plotHeight - 4}
                        width={barWidth}
                        height={4}
                        rx={2}
                        fill="#e2e8f0"
                      />
                      <text
                        x={cx}
                        y={padTop + plotHeight - 10}
                        textAnchor="middle"
                        fontSize="10"
                        fill="#94a3b8"
                        className="font-mono-tabular"
                      >
                        0 data
                      </text>
                      <text
                        x={cx}
                        y={padTop + plotHeight + 18}
                        textAnchor="middle"
                        fontSize="11"
                        fontWeight={isSelected ? '700' : '600'}
                        fill={isSelected ? '#0f766e' : '#334155'}
                      >
                        Stase {st.order}
                      </text>
                    </g>
                  );
                }

                if (chartMode === 'distribution') {
                  // Stack bottom -> top: kurang, borderline, kompeten, sangatBaik
                  const segments: Array<{ key: keyof ScoreBandSummary; count: number; color: string }> = [
                    { key: 'kurang', count: st.bands.kurang, color: '#dc2626' },
                    { key: 'borderline', count: st.bands.borderline, color: '#d97706' },
                    { key: 'kompeten', count: st.bands.kompeten, color: '#0d9488' },
                    { key: 'sangatBaik', count: st.bands.sangatBaik, color: '#059669' },
                  ];
                  let currentY = padTop + plotHeight;

                  return (
                    <g
                      key={st.stationId}
                      className="cursor-pointer"
                      onMouseEnter={() => setFocusedStationId(st.stationId)}
                      onClick={() => setFocusedStationId(st.stationId)}
                    >
                      {isSelected && (
                        <rect
                          x={x - 4}
                          y={padTop - 4}
                          width={barWidth + 8}
                          height={plotHeight + 8}
                          rx={6}
                          fill="#f0fdfa"
                          stroke="#99f6e4"
                          strokeWidth="1"
                        />
                      )}
                      {segments.map((seg) => {
                        if (seg.count === 0) return null;
                        const segHeight = (seg.count / st.count) * plotHeight;
                        const segY = currentY - segHeight;
                        currentY = segY;
                        return (
                          <g key={seg.key}>
                            <rect
                              x={x}
                              y={segY}
                              width={barWidth}
                              height={Math.max(2, segHeight)}
                              fill={seg.color}
                            />
                            {segHeight >= 16 && (
                              <text
                                x={cx}
                                y={segY + segHeight / 2 + 4}
                                textAnchor="middle"
                                fontSize="10"
                                fontWeight="700"
                                fill="#ffffff"
                                className="font-mono-tabular"
                              >
                                {seg.count}
                              </text>
                            )}
                          </g>
                        );
                      })}
                      <text
                        x={cx}
                        y={padTop - 6}
                        textAnchor="middle"
                        fontSize="10"
                        fontWeight="600"
                        fill="#0f172a"
                        className="font-mono-tabular"
                      >
                        Lulus {st.passRate}%
                      </text>
                      <text
                        x={cx}
                        y={padTop + plotHeight + 18}
                        textAnchor="middle"
                        fontSize="11"
                        fontWeight={isSelected ? '700' : '600'}
                        fill={isSelected ? '#0f766e' : '#334155'}
                      >
                        Stase {st.order}
                      </text>
                      <text
                        x={cx}
                        y={padTop + plotHeight + 32}
                        textAnchor="middle"
                        fontSize="10"
                        fill="#64748b"
                        className="font-mono-tabular"
                      >
                        n={st.count}
                      </text>
                    </g>
                  );
                }

                // Average + Min/Max Whisker Mode with per-station NBL line
                const avgHeight = (st.average / 100) * plotHeight;
                const avgY = padTop + plotHeight - avgHeight;
                const maxY = padTop + plotHeight - (st.max / 100) * plotHeight;
                const minY = padTop + plotHeight - (st.min / 100) * plotHeight;
                const nblY = padTop + plotHeight - (st.cutoffScore / 100) * plotHeight;
                const passesNbl = st.average >= st.cutoffScore;

                return (
                  <g
                    key={st.stationId}
                    className="cursor-pointer"
                    onMouseEnter={() => setFocusedStationId(st.stationId)}
                    onClick={() => setFocusedStationId(st.stationId)}
                  >
                    {isSelected && (
                      <rect
                        x={x - 4}
                        y={padTop - 4}
                        width={barWidth + 8}
                        height={plotHeight + 8}
                        rx={6}
                        fill="#f0fdfa"
                        stroke="#99f6e4"
                        strokeWidth="1"
                      />
                    )}
                    <rect
                      x={x}
                      y={avgY}
                      width={barWidth}
                      height={Math.max(2, avgHeight)}
                      rx={3}
                      fill={passesNbl ? '#0d9488' : '#dc2626'}
                      fillOpacity={0.85}
                    />
                    {/* Per-station Cut-off Score (NBL) dashed bar marker */}
                    <line
                      x1={x - 5}
                      y1={nblY}
                      x2={x + barWidth + 5}
                      y2={nblY}
                      stroke="#d97706"
                      strokeWidth="2"
                      strokeDasharray="4 2"
                    />
                    {/* Min-Max Range Whisker */}
                    <line
                      x1={cx}
                      y1={maxY}
                      x2={cx}
                      y2={minY}
                      stroke="#0f172a"
                      strokeWidth="1.5"
                    />
                    <line x1={cx - 6} y1={maxY} x2={cx + 6} y2={maxY} stroke="#0f172a" strokeWidth="1.5" />
                    <line x1={cx - 6} y1={minY} x2={cx + 6} y2={minY} stroke="#0f172a" strokeWidth="1.5" />
                    <text
                      x={cx}
                      y={Math.max(12, maxY - 6)}
                      textAnchor="middle"
                      fontSize="10"
                      fontWeight="700"
                      fill="#0f172a"
                      className="font-mono-tabular"
                    >
                      {st.average.toFixed(1)}
                    </text>
                    <text
                      x={cx}
                      y={padTop + plotHeight + 18}
                      textAnchor="middle"
                      fontSize="11"
                      fontWeight={isSelected ? '700' : '600'}
                      fill={isSelected ? '#0f766e' : '#334155'}
                    >
                      Stase {st.order}
                    </text>
                    <text
                      x={cx}
                      y={padTop + plotHeight + 32}
                      textAnchor="middle"
                      fontSize="9.5"
                      fill="#b45309"
                      fontWeight="700"
                      className="font-mono-tabular"
                    >
                      NBL {st.cutoffScore.toFixed(1)}
                    </text>
                  </g>
                );
              })}
            </svg>
          </div>

          {/* Focused Station Breakdown Strip */}
          {activeStation && (
            <div className="pt-4 border-t border-slate-100 grid grid-cols-1 lg:grid-cols-12 gap-4 items-center">
              <div className="lg:col-span-5 space-y-1">
                <div className="text-xs text-slate-500">
                  Detail Stase {activeStation.order} · {activeStation.count} skor tervalidasi
                </div>
                <div className="text-sm font-bold text-slate-900">{activeStation.name}</div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-slate-600 font-mono-tabular">
                  <span>
                    Rata-rata:{' '}
                    <strong className="text-slate-900">
                      {activeStation.count > 0 ? activeStation.average.toFixed(2) : '-'}
                    </strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Min/Maks:{' '}
                    <strong className="text-slate-900">
                      {activeStation.count > 0
                        ? `${activeStation.min} – ${activeStation.max}`
                        : '-'}
                    </strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span title={activeStation.nblNote}>
                    NBL Stase:{' '}
                    <strong className="text-amber-700">
                      {activeStation.cutoffScore.toFixed(2)}
                    </strong>
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>
                    Lulus NBL:{' '}
                    <strong className="text-emerald-700">
                      {activeStation.passedCount}/{activeStation.count} ({activeStation.passRate}%)
                    </strong>
                  </span>
                </div>
              </div>

              <div className="lg:col-span-4 grid grid-cols-4 gap-2 text-center">
                {BAND_META.map((band) => {
                  const val = activeStation.bands[band.key];
                  return (
                    <div key={band.key} className="bg-slate-50 rounded-lg px-2 py-2">
                      <div className="text-[11px] text-slate-500">{band.short}</div>
                      <div className={`text-sm font-bold font-mono-tabular ${band.textClass}`}>
                        {val}
                      </div>
                    </div>
                  );
                })}
              </div>

              <div className="lg:col-span-3 grid grid-cols-4 gap-1.5 text-center">
                {GLOBAL_RATING_OPTIONS.map((opt) => (
                  <div key={opt.code} className="bg-slate-50 rounded-lg px-2 py-2">
                    <div className="text-[11px] text-slate-500" title={opt.label}>
                      {opt.code}
                    </div>
                    <div className="text-sm font-bold font-mono-tabular text-slate-900">
                      {activeStation.globalCounts[opt.code]}
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
};
