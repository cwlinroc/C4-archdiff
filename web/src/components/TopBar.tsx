import type { WorkspaceStatus } from '../../../src/schemas/index';
import { useI18n } from '../lib/i18n/context';
import { LOCALES } from '../lib/i18n/messages';
import type { NormalizedView } from '../lib/likec4';
import './TopBar.css';

interface TopBarProps {
  status: WorkspaceStatus;
  views: NormalizedView[];
  activeViewId: string;
  highlightChangesOnly: boolean;
  pendingIntentCount: number;
  onSelectView: (viewId: string) => void;
  onToggleHighlight: () => void;
}

export function TopBar({
  status,
  views,
  activeViewId,
  highlightChangesOnly,
  pendingIntentCount,
  onSelectView,
  onToggleHighlight
}: TopBarProps) {
  const { locale, messages: m, setLocale } = useI18n();

  return (
    <header className="topbar">
      <div className="brand">
        <div className="logo">C4</div>
        <div className="brand-text">
          <div className="title-row">
            <span className="app-title">{status.config.projectName}</span>
            <span className="repo-pill">{m.topbar.reposCount(status.repos.length)}</span>
            {status.repos.slice(0, 3).map((r) => (
              <span key={r.alias} className="branch-pill" title={r.localPath ?? 'unlinked'}>
                {r.alias}:{r.targetSha ? r.targetSha.slice(0, 7) : r.state}
              </span>
            ))}
          </div>
          <div className="sync-row">
            {status.hasPendingChanges ? (
              <span className="delta-badge">{m.topbar.pendingChangesBadge}</span>
            ) : (
              <span className="synced-badge">{m.topbar.inSyncBadge}</span>
            )}
            {status.activeRun && (
              <span className="snapshot-badge">
                {status.activeRun.plan.runId}: {status.activeRun.state.status}
              </span>
            )}
            {pendingIntentCount > 0 && (
              <span className="pending-badge">{m.topbar.pendingIntent(pendingIntentCount)}</span>
            )}
          </div>
        </div>
      </div>

      <nav className="view-tabs" aria-label={m.topbar.viewsNavLabel}>
        {views.map((view) => (
          <button
            key={view.id}
            type="button"
            className={`tab-btn${view.id === activeViewId ? ' active' : ''}`}
            onClick={() => onSelectView(view.id)}
            title={view.description || view.title}
          >
            <span className="tab-kind">{view.variant === 'sequence' ? 'SEQ' : 'C4'}</span>
            <span>{view.id}</span>
          </button>
        ))}
      </nav>

      <div className="actions">
        <div className="lang-switch" role="group" aria-label={m.language.label}>
          {LOCALES.map((opt) => (
            <button
              key={opt.code}
              type="button"
              className={`lang-btn${locale === opt.code ? ' active' : ''}`}
              aria-pressed={locale === opt.code}
              title={opt.nativeLabel}
              onClick={() => setLocale(opt.code)}
            >
              {opt.shortLabel}
            </button>
          ))}
        </div>

        <button
          type="button"
          className={`toggle-btn${highlightChangesOnly ? ' active' : ''}`}
          onClick={onToggleHighlight}
          aria-pressed={highlightChangesOnly}
        >
          <span className={`dot${highlightChangesOnly ? ' on' : ''}`}></span>
          {m.topbar.highlightChangesOnly}
        </button>
      </div>
    </header>
  );
}
