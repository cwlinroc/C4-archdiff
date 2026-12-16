import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ExplorerWorkspaceResponse } from '../../src/schemas/index';
import './App.css';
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

  const refreshData = useCallback(async () => {
    const [ws, model] = await Promise.all([fetchWorkspace(), fetchModel()]);
    setWorkspace(ws);
    setRawModel(model);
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
      clearInterval(interval);
    };
  }, [refreshData]);

  const { views, diffItems, latestChangedSet } = useMemo(() => {
    if (!rawModel) {
      return { views: [], diffItems: [], latestChangedSet: new Set<string>() };
    }
    return parseLikeC4Model(rawModel, workspace?.latestReport ?? null);
  }, [rawModel, workspace?.latestReport]);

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

  if (!workspace || !rawModel) {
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
          <span>{m.app.staleModelBanner}</span>
          {workspace.modelDiagnostics[0] && (
            <code>{workspace.modelDiagnostics[0].message.slice(0, 140)}</code>
          )}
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

        {activeView && (
          <DiagramCanvas
            rawModel={rawModel}
            view={activeView}
            selectedItemId={selectedItemId}
            focusRequest={focusRequest}
            highlightChangesOnly={highlightChangesOnly}
            latestChangedSet={latestChangedSet}
            resolvedReasons={resolvedReasons}
            onSelectItem={handleSelectDiagramItem}
            onNavigateView={(id) => setActiveViewId(id)}
          />
        )}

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
