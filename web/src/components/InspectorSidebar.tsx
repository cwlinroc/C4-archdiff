import { useEffect, useMemo, useState, type FormEvent } from 'react';
import type { IntentOverride } from '../../../src/schemas/index';
import { useI18n } from '../lib/i18n/context';
import type { DiffItem } from '../lib/likec4';
import './InspectorSidebar.css';

interface InspectorSidebarProps {
  diffItems: DiffItem[];
  overrides: Record<string, IntentOverride>;
  selectedItemId: string | null;
  onSelectItem: (item: DiffItem) => void;
  onSaveIntent: (id: string, businessReason: string) => Promise<void>;
}

export function InspectorSidebar({
  diffItems,
  overrides,
  selectedItemId,
  onSelectItem,
  onSaveIntent
}: InspectorSidebarProps) {
  const { messages: m, formatDate } = useI18n();

  const [filter, setFilter] = useState<'all' | 'pending' | 'documented'>('all');
  const [draftReason, setDraftReason] = useState('');
  const [isEditing, setIsEditing] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const [showSavedFeedback, setShowSavedFeedback] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveErrorFallback, setSaveErrorFallback] = useState(false);

  function effectiveReason(item: DiffItem): string {
    return overrides[item.id]?.businessReason ?? item.businessReason;
  }

  function isPending(item: DiffItem): boolean {
    return effectiveReason(item) === 'PENDING_USER_INPUT';
  }

  const pendingCount = useMemo(
    () => diffItems.filter((item) => (overrides[item.id]?.businessReason ?? item.businessReason) === 'PENDING_USER_INPUT').length,
    [diffItems, overrides]
  );
  const documentedCount = diffItems.length - pendingCount;

  const filteredItems = useMemo(
    () =>
      diffItems.filter((item) => {
        const pending = (overrides[item.id]?.businessReason ?? item.businessReason) === 'PENDING_USER_INPUT';
        if (filter === 'pending') return pending;
        if (filter === 'documented') return !pending;
        return true;
      }),
    [diffItems, overrides, filter]
  );

  const selectedItem = useMemo(
    () => diffItems.find((item) => item.id === selectedItemId) ?? null,
    [diffItems, selectedItemId]
  );

  useEffect(() => {
    setShowSavedFeedback(false);
    setSaveError(null);
    setSaveErrorFallback(false);
    if (!selectedItem) {
      setDraftReason('');
      setIsEditing(false);
      return;
    }
    const current = overrides[selectedItem.id]?.businessReason ?? selectedItem.businessReason;
    setDraftReason(current === 'PENDING_USER_INPUT' ? '' : current);
    setIsEditing(current === 'PENDING_USER_INPUT');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedItemId]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!selectedItem || !draftReason.trim()) return;
    setIsSaving(true);
    setSaveError(null);
    setSaveErrorFallback(false);
    setShowSavedFeedback(false);
    try {
      await onSaveIntent(selectedItem.id, draftReason.trim());
      setIsEditing(false);
      setShowSavedFeedback(true);
    } catch (err) {
      if (err instanceof Error && err.message.trim()) {
        setSaveError(err.message);
      } else {
        setSaveErrorFallback(true);
      }
    } finally {
      setIsSaving(false);
    }
  }

  const currentReason = selectedItem ? effectiveReason(selectedItem) : '';
  const overrideInfo = selectedItem ? overrides[selectedItem.id] : undefined;

  return (
    <aside className="sidebar">
      <div className="sidebar-header">
        <div>
          <h2>{m.inspector.title}</h2>
          <p className="subtitle">{m.inspector.subtitle}</p>
        </div>
      </div>

      <div className="filter-bar">
        <button
          type="button"
          className={filter === 'all' ? 'active' : undefined}
          onClick={() => setFilter('all')}
        >
          {m.inspector.filterAll(diffItems.length)}
        </button>
        <button
          type="button"
          className={filter === 'pending' ? 'active' : undefined}
          onClick={() => setFilter('pending')}
        >
          {m.inspector.filterNeedsIntent(pendingCount)}
        </button>
        <button
          type="button"
          className={filter === 'documented' ? 'active' : undefined}
          onClick={() => setFilter('documented')}
        >
          {m.inspector.filterDocumented(documentedCount)}
        </button>
      </div>

      <div className="items-list">
        {filteredItems.map((item) => {
          const pending = isPending(item);
          return (
            <button
              key={item.id}
              type="button"
              className={`diff-card${item.id === selectedItemId ? ' selected' : ''}`}
              onClick={() => onSelectItem(item)}
            >
              <div className="card-top">
                <span className={`status-pill ${item.diffStatus === 'added' ? 'added' : 'modified'}`}>
                  {item.diffStatus === 'added' ? m.inspector.statusAdded : m.inspector.statusModified}
                </span>
                <span className="kind-pill">
                  {item.itemType === 'relationship' ? m.inspector.kindEdge : item.kind}
                </span>
                {pending ? (
                  <span className="intent-dot" title={m.inspector.needsIntentTooltip}>
                    {m.inspector.needsIntentBadge}
                  </span>
                ) : (
                  <span className="ok-dot" title={m.inspector.capturedTooltip}>
                    {m.inspector.capturedBadge}
                  </span>
                )}
              </div>
              <div className="card-title">{item.title}</div>
              <div className="card-meta">
                <code>{item.evidenceRef}</code>
                <span>{item.viewIds.join(', ') || m.inspector.modelFallback}</span>
              </div>
            </button>
          );
        })}

        {filteredItems.length === 0 && <div className="empty-list">{m.inspector.emptyList}</div>}
      </div>

      <div className="detail-pane">
        {selectedItem ? (
          <>
            <div className="detail-header">
              <span className="detail-id">{selectedItem.id}</span>
              <span className="commit-tag">{selectedItem.evidenceRef}</span>
            </div>

            <h3 className="detail-title">{selectedItem.title}</h3>
            {selectedItem.technology && <div className="detail-tech">{selectedItem.technology}</div>}

            <div className="detail-block">
              <div className="block-label">{m.inspector.technicalChangeSummary}</div>
              <p className="block-text">{selectedItem.changeSummary}</p>
            </div>

            <div className="detail-block">
              <div className="block-label-row">
                <span className="block-label">{m.inspector.businessReason}</span>
                {currentReason !== 'PENDING_USER_INPUT' && !isEditing && (
                  <button type="button" className="edit-link" onClick={() => setIsEditing(true)}>
                    {m.inspector.edit}
                  </button>
                )}
              </div>

              {currentReason === 'PENDING_USER_INPUT' || isEditing ? (
                <form className="intent-form" onSubmit={handleSubmit}>
                  <textarea
                    rows={3}
                    placeholder={m.inspector.reasonPlaceholder}
                    value={draftReason}
                    onChange={(e) => setDraftReason(e.target.value)}
                    disabled={isSaving}
                    required
                  />
                  <div className="form-actions">
                    {currentReason !== 'PENDING_USER_INPUT' && (
                      <button
                        type="button"
                        className="cancel-btn"
                        onClick={() => {
                          setIsEditing(false);
                          setDraftReason(currentReason);
                        }}
                      >
                        {m.inspector.cancel}
                      </button>
                    )}
                    <button
                      type="submit"
                      className="save-btn"
                      disabled={isSaving || !draftReason.trim()}
                    >
                      {isSaving ? m.inspector.saving : m.inspector.saveRationale}
                    </button>
                  </div>
                </form>
              ) : (
                <div className="reason-box">
                  <p className="block-text">{currentReason}</p>
                  {overrideInfo && (
                    <div className="override-meta">
                      {m.inspector.recordedMeta(overrideInfo.updatedBy, formatDate(overrideInfo.updatedAt))}
                    </div>
                  )}
                </div>
              )}

              {showSavedFeedback && <div className="feedback-ok">{m.inspector.savedFeedback}</div>}
              {(saveError || saveErrorFallback) && (
                <div className="feedback-err">{saveError ?? m.inspector.saveFailedFallback}</div>
              )}
            </div>
          </>
        ) : (
          <div className="detail-empty">{m.inspector.emptyDetail}</div>
        )}
      </div>
    </aside>
  );
}
