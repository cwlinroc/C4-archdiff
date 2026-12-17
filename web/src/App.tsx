import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ExplorerWorkspaceResponse } from '../../src/schemas/index';
import './layout.css';
import { BriefSourcesPanel } from './components/BriefSourcesPanel';
import { DiagramCanvas } from './components/DiagramCanvas';
import { InspectorSidebar } from './components/InspectorSidebar';
import { TopBar } from './components/TopBar';
import {
  fetchModel,
  fetchWorkspace,
  saveIntentOverride,
  triggerPlanSync
} from './lib/api';
import { useI18n } from './lib/i18n/context';
import { parseLikeC4Model, type DiffItem, type RawLikeC4Model } from './lib/likec4';

export default function App() {
  const { messages: m } = useI18n();

  const [workspace, setWorkspace] = useState<ExplorerWorkspaceResponse | null>(null);
  const [rawModel, setRawModel] = useState<RawLikeC4Model | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [activeViewId, setActiveViewId] = useState<string>('index');
  const [selectedReportId, setSelectedReportId] = useState<string | null>(null);
  const [highlightChangesOnly, setHighlightChangesOnly] = useState(false);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [focusRequest, setFocusRequest] = useState<{ id: string; seq: number } | null>(null);

  const lastModelRevisionRef = useRef<string | null>(null);
  const refreshId = useRef(0);

  const refreshData = useCallback(async () => {
    const request = ++refreshId.current;
    const ws = await fetchWorkspace();
    if (request !== refreshId.current) return;
    const nextRevision = ws.modelRevision ?? null;
    if (ws.modelDiagnostics.some((d) => d.code === 'MODEL_UNAVAILABLE')) {
      setRawModel(null);
      lastModelRevisionRef.current = null;
    } else if (lastModelRevisionRef.current === null || nextRevision !== lastModelRevisionRef.current) {
      const model = await fetchModel(ws.modelRevision);
      if (request !== refreshId.current) return;
      setRawModel(model);
      lastModelRevisionRef.current = nextRevision;
    }
    setWorkspace(ws);
    setLoadError(null);
  }, []);

  useEffect(() => {
    let cancelled = false;
    refreshData().catch((err) => {
      if (cancelled) return;
      setLoadError(err instanceof Error ? err.message : 'Failed to load workspace');
    });

    const interval = setInterval(() => {
      refreshData().catch(() => {
        // Keep current UI visible during transient poll errors
      });
    }, 3000);

    return () => {
      cancelled = true;
      refreshId.current++;
      clearInterval(interval);
    };
  }, [refreshData]);

  const { views, nativeModel, diffItems, latestChangedSet, latestAddedSet, latestModifiedSet, hasLatestReport } = useMemo(() => {
    if (!rawModel) {
      return {
        views: [],
        nativeModel: null,
        diffItems: [],
        latestChangedSet: new Set<string>(),
        latestAddedSet: new Set<string>(),
        latestModifiedSet: new Set<string>(),
        hasLatestReport: false
      };
    }
    return parseLikeC4Model(rawModel, workspace?.latestReport ?? null, Boolean(workspace?.status.tracking.runs.length));
  }, [rawModel, workspace?.latestReport?.runId, workspace?.status.tracking.runs.length]);

  useEffect(() => {
    if (views.length > 0 && !views.some((v) => v.id === activeViewId)) {
      setActiveViewId(views[0]!.id);
    }
  }, [views, activeViewId]);

  const activeView = useMemo(
    () => views.find((v) => v.id === activeViewId) ?? views[0],
    [views, activeViewId]
  );

  const overrides = workspace?.overrides ?? {};

  const resolvedReasons = useMemo(() => {
    const map: Record<string, string> = {};
    for (const item of diffItems) {
      map[item.id] = overrides[item.id]?.businessReason ?? item.businessReason;
    }
    return map;
  }, [diffItems, overrides]);

  const pendingIntentCount = useMemo(
    () => diffItems.filter((item) => resolvedReasons[item.id] === 'PENDING_USER_INPUT').length,
    [diffItems, resolvedReasons]
  );

  function focusModelId(modelId: string) {
    setSelectedItemId(modelId);
    const matchingView = views.find(
      (v) =>
        v.id !== 'recent_changes' &&
        (v.nodes.some((n) => n.modelRef === modelId || n.id === modelId) ||
          v.edges.some((e) => e.id === modelId || e.relations?.includes(modelId)))
    );
    if (matchingView && matchingView.id !== activeViewId) {
      setActiveViewId(matchingView.id);
    }
    setFocusRequest((prev) => ({ id: modelId, seq: (prev?.seq ?? 0) + 1 }));
  }

  function handleSelectSidebarItem(item: DiffItem) {
    setSelectedItemId(item.id);
    const targetView = item.viewIds.includes(activeViewId)
      ? activeViewId
      : item.viewIds.find((id) => id !== 'recent_changes') ?? item.viewIds[0];

    if (targetView && targetView !== activeViewId) {
      setActiveViewId(targetView);
    }
    setFocusRequest((prev) => ({ id: item.id, seq: (prev?.seq ?? 0) + 1 }));
  }

  function handleSelectDiagramItem(id: string | null) {
    setSelectedItemId(id);
    setFocusRequest((prev) => (id ? { id, seq: (prev?.seq ?? 0) + 1 } : null));
  }

  async function handleSaveIntent(id: string, businessReason: string) {
    const nextOverrides = await saveIntentOverride(id, businessReason);
    setWorkspace((prev) => (prev ? { ...prev, overrides: nextOverrides } : prev));
  }

  async function handlePlanSync() {
    const res = await triggerPlanSync();
    await refreshData();
    return { noOp: res.noOp, reason: res.reason };
  }

  if (loadError) {
    return <div className="app-status error">{loadError}</div>;
  }

  if (!workspace) {
    return <div className="app-status">{m.app.loading}</div>;
  }

  return (
    <div className="explorer-layout">
      <TopBar
        status={workspace.status}
        views={views}
        activeViewId={activeViewId}
        highlightChangesOnly={highlightChangesOnly}
        pendingIntentCount={pendingIntentCount}
        onSelectView={(id) => setActiveViewId(id)}
        onToggleHighlight={() => setHighlightChangesOnly((prev) => !prev)}
      />

      {workspace.modelStale && (
        <div className="stale-banner">
          <span>
            {!nativeModel ? m.app.modelUnavailable : workspace.modelDiagnostics[0]?.code === 'MODEL_UNPUBLISHED_CHANGES'
              ? m.app.unpublishedModelBanner
              : m.app.staleModelBanner}
          </span>
          {workspace.modelDiagnostics[0] && (
            <code>{workspace.modelDiagnostics[0].message.slice(0, 140)}</code>
          )}
        </div>
      )}

      {workspace.status.activeRun && workspace.status.activeRun.state.diagnostics.length > 0 && (
        <div className="active-run-banner">
          <span>
            {m.app.activeRunDiagnosticsBanner(
              workspace.status.activeRun.plan.runId,
              workspace.status.activeRun.state.diagnostics.length
            )}
          </span>
          <code>
            {workspace.status.activeRun.state.diagnostics[0]!.code}:{' '}
            {workspace.status.activeRun.state.diagnostics[0]!.message.slice(0, 140)}
          </code>
        </div>
      )}

      <main className="workspace-grid">
        <BriefSourcesPanel
          status={workspace.status}
          reports={workspace.reports}
          selectedReportId={selectedReportId}
          onSelectReport={(id) => setSelectedReportId(id)}
          onFocusModelId={focusModelId}
          onPlanSync={handlePlanSync}
        />

        {activeView && nativeModel ? (
          <DiagramCanvas
            rawModel={nativeModel}
            view={activeView}
            selectedItemId={selectedItemId}
            focusRequest={focusRequest}
            highlightChangesOnly={highlightChangesOnly}
            latestChangedSet={latestChangedSet}
            latestAddedSet={latestAddedSet}
            latestModifiedSet={latestModifiedSet}
            hasLatestReport={hasLatestReport}
            resolvedReasons={resolvedReasons}
            onSelectItem={handleSelectDiagramItem}
            onNavigateView={(id) => setActiveViewId(id)}
          />
        ) : <div className="diagram-status">{m.app.modelUnavailable}</div>}

        <InspectorSidebar
          diffItems={diffItems}
          overrides={overrides}
          selectedItemId={selectedItemId}
          onSelectItem={handleSelectSidebarItem}
          onSaveIntent={handleSaveIntent}
        />
      </main>
    </div>
  );
}
