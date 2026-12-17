import React from 'react';
import { AlertTriangle, RefreshCw } from 'lucide-react';
import { parseFriendlyDatabaseError } from '../pocketbase';

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('Application ErrorBoundary caught error:', error, info);
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (!this.state.hasError || !this.state.error) {
      return this.props.children;
    }

    const friendly = parseFriendlyDatabaseError(this.state.error);

    return (
      <div className="road-jtrr-backdrop min-h-screen w-full bg-cover bg-center bg-no-repeat bg-fixed flex items-center justify-center p-6">
        <div className="max-w-lg w-full bg-white/85 dark:bg-slate-900/85 backdrop-blur-sm border border-red-200 rounded-2xl shadow-sm p-6 space-y-4">
          <div className="flex items-start gap-3">
            <div className="w-10 h-10 rounded-xl bg-red-100 text-red-700 flex items-center justify-center shrink-0">
              <AlertTriangle className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-base font-bold text-slate-900">{friendly.title}</h2>
              <p className="text-sm text-slate-600 mt-1">{friendly.detail}</p>
            </div>
          </div>

          <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 text-xs text-amber-900">
            <span className="font-semibold">Saran Perbaikan: </span>
            {friendly.suggestion}
          </div>

          <div className="flex items-center justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={this.handleReset}
              className="min-h-10 px-4 py-2 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700 cursor-pointer"
            >
              Coba Lanjutkan
            </button>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="min-h-10 px-4 py-2 rounded-lg bg-teal-700 hover:bg-teal-800 text-xs font-semibold text-white inline-flex items-center gap-1.5 cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Muat Ulang Halaman</span>
            </button>
          </div>
        </div>
      </div>
    );
  }
}
