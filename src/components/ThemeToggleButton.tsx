import React from 'react';
import { Moon, Sun } from 'lucide-react';
import { ThemeMode } from '../utils/theme';

interface ThemeToggleButtonProps {
  theme: ThemeMode;
  onToggle: () => void;
  compact?: boolean;
}

export const ThemeToggleButton: React.FC<ThemeToggleButtonProps> = ({
  theme,
  onToggle,
  compact = false,
}) => {
  const isDark = theme === 'dark';

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={isDark ? 'Aktifkan mode terang' : 'Aktifkan mode gelap untuk ruangan minim cahaya'}
      title={
        isDark
          ? 'Mode Gelap aktif (klik untuk beralih ke Mode Terang)'
          : 'Mode Terang aktif (klik untuk Mode Gelap di ruangan minim cahaya)'
      }
      className="min-h-10 px-3 py-2 rounded-lg border border-slate-200 bg-white hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:hover:bg-slate-700 text-xs font-semibold text-slate-700 dark:text-slate-100 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer transition-colors"
    >
      {isDark ? (
        <Sun className="w-4 h-4 text-amber-400 shrink-0" />
      ) : (
        <Moon className="w-4 h-4 text-teal-700 shrink-0" />
      )}
      {!compact && <span>{isDark ? 'Terang' : 'Gelap'}</span>}
    </button>
  );
};
