import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent
} from 'react';
import { useI18n } from '../lib/i18n/context';
import {
  getEdgeChangeStatus,
  getNodeChangeStatus,
  type NormalizedView,
  type RawDiagramEdge,
  type RawDiagramNode,
  type RawLikeC4Model
} from '../lib/likec4';
import './DiagramCanvas.css';

const NativeLikeC4View = lazy(() => import('./NativeLikeC4View'));

interface DiagramCanvasProps {
  rawModel: RawLikeC4Model;
  view: NormalizedView;
  selectedItemId: string | null;
  focusRequest: { id: string; seq: number } | null;
  highlightChangesOnly: boolean;
  latestChangedSet: Set<string>;
  latestAddedSet: Set<string>;
  latestModifiedSet: Set<string>;
  hasLatestReport: boolean;
  resolvedReasons: Record<string, string>;
  onSelectItem: (id: string | null) => void;
  onNavigateView: (viewId: string) => void;
}

interface ViewportTransform {
  panX: number;
  panY: number;
  zoom: number;
}

function hasTag(tags: string[] | undefined, tag: string): boolean {
  return (tags ?? []).includes(tag);
}

function nodeColors(
  node: RawDiagramNode,
  changeStatus: 'added' | 'modified' | null
): { fill: string; stroke: string; badge: string } {
  if (changeStatus === 'added') {
    return { fill: 'rgba(22, 163, 74, 0.16)', stroke: '#22c55e', badge: '#22c55e' };
  }
  if (changeStatus === 'modified') {
    return { fill: 'rgba(217, 119, 6, 0.16)', stroke: '#f59e0b', badge: '#f59e0b' };
  }
  if (node.children.length > 0) {
    return { fill: 'rgba(30, 41, 59, 0.55)', stroke: '#3b4d6b', badge: '#64748b' };
  }
  if (node.kind === 'actor') {
    return { fill: 'rgba(51, 65, 85, 0.45)', stroke: '#64748b', badge: '#94a3b8' };
  }
  if (node.kind === 'storage') {
    return { fill: 'rgba(71, 85, 105, 0.35)', stroke: '#64748b', badge: '#94a3b8' };
  }
  if (node.kind === 'backend') {
    return { fill: 'rgba(99, 102, 241, 0.14)', stroke: '#6366f1', badge: '#818cf8' };
  }
  return { fill: 'rgba(30, 58, 138, 0.22)', stroke: '#3b82f6', badge: '#60a5fa' };
}

function edgeStroke(changeStatus: 'added' | 'modified' | null): string {
  if (changeStatus === 'added') return '#22c55e';
  if (changeStatus === 'modified') return '#f59e0b';
  return '#64748b';
}

function edgePath(points: [number, number][]): string {
  if (points.length === 0) return '';
  if (points.length === 1) return `M ${points[0][0]} ${points[0][1]}`;
  return points.map(([x, y], idx) => `${idx === 0 ? 'M' : 'L'} ${x} ${y}`).join(' ');
}

function edgeTargetId(edge: RawDiagramEdge): string {
  return edge.relations?.[0] ?? edge.id;
}

export function DiagramCanvas({
  rawModel,
  view,
  selectedItemId,
  focusRequest,
  highlightChangesOnly,
  latestChangedSet,
  latestAddedSet,
  latestModifiedSet,
  hasLatestReport,
  resolvedReasons,
  onSelectItem,
  onNavigateView
}: DiagramCanvasProps) {
  const { messages: m } = useI18n();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const [renderMode, setRenderMode] = useState<'explorer' | 'native'>('explorer');
  const [transform, setTransform] = useState<ViewportTransform>({ panX: 0, panY: 0, zoom: 1 });
  const [isDragging, setIsDragging] = useState(false);

  const dragRef = useRef({
    active: false,
    startX: 0,
    startY: 0,
    originPanX: 0,
    originPanY: 0
  });

  const fitToView = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const bw = Math.max(view.bounds.width, 400);
    const bh = Math.max(view.bounds.height, 300);
    const pad = 48;
    const scaleX = (rect.width - pad * 2) / bw;
    const scaleY = (rect.height - pad * 2) / bh;
    const nextZoom = Math.max(0.18, Math.min(1.15, Math.min(scaleX, scaleY)));
    setTransform({
      zoom: nextZoom,
      panX: (rect.width - bw * nextZoom) / 2 - view.bounds.x * nextZoom,
      panY: (rect.height - bh * nextZoom) / 2 - view.bounds.y * nextZoom
    });
  }, [view.bounds.height, view.bounds.width, view.bounds.x, view.bounds.y]);

  const centerOnRect = useCallback((cx: number, cy: number, minZoom = 0.75) => {
    const el = containerRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    setTransform((prev) => {
      const z = Math.max(prev.zoom, minZoom);
      return {
        zoom: z,
        panX: rect.width / 2 - cx * z,
        panY: rect.height / 2 - cy * z
      };
    });
  }, []);

  useEffect(() => {
    if (renderMode === 'explorer') {
      const id = requestAnimationFrame(() => fitToView());
      return () => cancelAnimationFrame(id);
    }
  }, [view.id, renderMode, fitToView]);

  useEffect(() => {
    if (!focusRequest || renderMode !== 'explorer' || !containerRef.current) return;
    const targetId = focusRequest.id;
    const node = view.nodes.find((n) => n.id === targetId || n.modelRef === targetId);
    if (node) {
      centerOnRect(node.x + node.width / 2, node.y + node.height / 2, 0.75);
      return;
    }
    const edge = view.edges.find(
      (e) => e.id === targetId || e.relations?.includes(targetId)
    );
    if (edge && edge.points.length > 0) {
      const mid = edge.points[Math.floor(edge.points.length / 2)];
      centerOnRect(mid[0], mid[1], 0.75);
    }
  }, [focusRequest, renderMode, view.edges, view.nodes, centerOnRect]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || renderMode !== 'explorer') return;

    function handleWheel(e: WheelEvent) {
      if (!el) return;
      e.preventDefault();
      const rect = el.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      const factor = e.deltaY < 0 ? 1.12 : 0.89;
      setTransform((prev) => {
        const nextZoom = Math.max(0.15, Math.min(2.4, prev.zoom * factor));
        return {
          zoom: nextZoom,
          panX: mx - ((mx - prev.panX) / prev.zoom) * nextZoom,
          panY: my - ((my - prev.panY) / prev.zoom) * nextZoom
        };
      });
    }

    el.addEventListener('wheel', handleWheel, { passive: false });
    return () => el.removeEventListener('wheel', handleWheel);
  }, [renderMode]);

  function handlePointerDown(e: PointerEvent<HTMLDivElement>) {
    if (renderMode !== 'explorer') return;
    if ((e.target as HTMLElement).closest('[data-interactive="true"]')) return;
    dragRef.current = {
      active: true,
      startX: e.clientX,
      startY: e.clientY,
      originPanX: transform.panX,
      originPanY: transform.panY
    };
    setIsDragging(true);
  }

  function handlePointerMove(e: PointerEvent<HTMLDivElement>) {
    if (!dragRef.current.active) return;
    const { startX, startY, originPanX, originPanY } = dragRef.current;
    setTransform((prev) => ({
      ...prev,
      panX: originPanX + (e.clientX - startX),
      panY: originPanY + (e.clientY - startY)
    }));
  }

  function handlePointerUp() {
    dragRef.current.active = false;
    setIsDragging(false);
  }

  function itemNeedsIntent(id: string, tags: string[] | undefined): boolean {
    if (!hasTag(tags, 'needs-intent')) return false;
    const resolved = resolvedReasons[id];
    return !resolved || resolved === 'PENDING_USER_INPUT';
  }

  function isSelected(id: string, extraIds?: string[]): boolean {
    if (!selectedItemId) return false;
    return selectedItemId === id || (extraIds ?? []).includes(selectedItemId);
  }

  function isNodeChanged(node: RawDiagramNode): boolean {
    const id = node.modelRef ?? node.id;
    return (
      latestChangedSet.has(id) ||
      getNodeChangeStatus(node, latestAddedSet, latestModifiedSet, hasLatestReport) !== null
    );
  }

  function isEdgeChanged(edge: RawDiagramEdge): boolean {
    return (
      latestChangedSet.has(edge.id) ||
      (edge.relations ?? []).some((r) => latestChangedSet.has(r)) ||
      getEdgeChangeStatus(edge, latestAddedSet, latestModifiedSet, hasLatestReport) !== null
    );
  }

  const sortedNodes = useMemo(
    () => [...view.nodes].sort((a, b) => a.level - b.level),
    [view.nodes]
  );

  const sequenceSteps = useMemo(() => {
    if (view.variant !== 'sequence') return [];
    const actorMap = new Map(view.sequenceActors.map((a) => [a.id, a]));
    return view.edges.map((edge, index) => {
      const srcActor = actorMap.get(edge.source);
      const tgtActor = actorMap.get(edge.target);
      const srcPort = srcActor?.ports.find((p) => p.id.startsWith(`${edge.id}_source`));
      const tgtPort = tgtActor?.ports.find((p) => p.id.startsWith(`${edge.id}_target`));
      const x1 = srcActor ? srcActor.x + (srcPort?.cx ?? srcActor.width / 2) : 0;
      const x2 = tgtActor ? tgtActor.x + (tgtPort?.cx ?? tgtActor.width / 2) : 0;
      const y = srcPort?.cy ?? tgtPort?.cy ?? 240 + index * 54;
      return {
        edge,
        x1,
        x2,
        y,
        label: edge.label ?? m.canvas.sequenceStepFallback(index + 1)
      };
    });
  }, [m.canvas, view.edges, view.sequenceActors, view.variant]);

  const seqBottom = (view.sequenceBounds?.height ?? 900) - 20;

  return (
    <section className="canvas-shell">
      <div className="canvas-toolbar">
        <div className="view-meta">
          <span className="view-title">{view.title}</span>
          {view.description && <span className="view-desc">{view.description}</span>}
        </div>

        <div className="toolbar-right">
          <div className="legend">
            <span className="legend-item">
              <i className="swatch added"></i> {m.canvas.legendAdded}
            </span>
            <span className="legend-item">
              <i className="swatch modified"></i> {m.canvas.legendModified}
            </span>
            <span className="legend-item">
              <i className="swatch intent"></i> {m.canvas.legendNeedsIntent}
            </span>
          </div>

          <div className="mode-switch">
            <button
              type="button"
              className={renderMode === 'explorer' ? 'active' : undefined}
              onClick={() => setRenderMode('explorer')}
            >
              {m.canvas.modeExplorerSvg}
            </button>
            <button
              type="button"
              className={renderMode === 'native' ? 'active' : undefined}
              onClick={() => setRenderMode('native')}
            >
              {m.canvas.modeNativeLikeC4}
            </button>
          </div>

          {renderMode === 'explorer' && (
            <div className="zoom-controls">
              <button
                type="button"
                onClick={() =>
                  setTransform((prev) => ({ ...prev, zoom: Math.max(0.15, prev.zoom * 0.85) }))
                }
                title={m.canvas.zoomOut}
                aria-label={m.canvas.zoomOut}
              >
                -
              </button>
              <span className="zoom-pct">{Math.round(transform.zoom * 100)}%</span>
              <button
                type="button"
                onClick={() =>
                  setTransform((prev) => ({ ...prev, zoom: Math.min(2.4, prev.zoom * 1.15) }))
                }
                title={m.canvas.zoomIn}
                aria-label={m.canvas.zoomIn}
              >
                +
              </button>
              <button type="button" onClick={fitToView} title={m.canvas.fitDiagram}>
                {m.canvas.fit}
              </button>
            </div>
          )}
        </div>
      </div>

      {renderMode === 'native' ? (
        <div className="native-host">
          <Suspense fallback={<div className="loading-wc">{m.canvas.loadingWebComponent}</div>}>
            <NativeLikeC4View
              rawModel={rawModel}
              viewId={view.id}
              variant={view.variant}
              onNavigateView={onNavigateView}
              onSelectItem={onSelectItem}
            />
          </Suspense>
        </div>
      ) : (
        <div
          className={`svg-viewport${isDragging ? ' dragging' : ''}`}
          ref={containerRef}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerLeave={handlePointerUp}
          role="application"
          aria-label={m.canvas.diagramAriaLabel}
        >
          <svg className="diagram-svg" width="100%" height="100%">
            <defs>
              <pattern id="grid-dots" width="24" height="24" patternUnits="userSpaceOnUse">
                <circle cx="1" cy="1" r="1" fill="rgba(148, 163, 184, 0.14)" />
              </pattern>
              <marker
                id="arrow-default"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#64748b" />
              </marker>
              <marker
                id="arrow-added"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#22c55e" />
              </marker>
              <marker
                id="arrow-modified"
                viewBox="0 0 10 10"
                refX="9"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                orient="auto-start-reverse"
              >
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b" />
              </marker>
            </defs>

            <rect width="100%" height="100%" fill="url(#grid-dots)" />

            <g transform={`translate(${transform.panX}, ${transform.panY}) scale(${transform.zoom})`}>
              {view.variant === 'sequence' ? (
                <>
                  {view.sequenceActors.map((actor) => {
                    const node = view.nodes.find((n) => n.id === actor.id);
                    const cx = actor.x + actor.width / 2;
                    const nodeChange = node
                      ? getNodeChangeStatus(node, latestAddedSet, latestModifiedSet, hasLatestReport)
                      : null;
                    const colors = node
                      ? nodeColors(node, nodeChange)
                      : { fill: '#1e293b', stroke: '#475569', badge: '#94a3b8' };
                    return (
                      <g
                        key={actor.id}
                        className="seq-actor"
                        data-interactive="true"
                        onClick={() => onSelectItem(actor.id)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => e.key === 'Enter' && onSelectItem(actor.id)}
                      >
                        <line
                          x1={cx}
                          y1={actor.y + actor.height}
                          x2={cx}
                          y2={seqBottom}
                          stroke="#334155"
                          strokeWidth="2"
                          strokeDasharray="6 6"
                        />
                        <rect
                          x={actor.x}
                          y={actor.y}
                          width={actor.width}
                          height={actor.height}
                          rx="12"
                          fill={colors.fill}
                          stroke={isSelected(actor.id) ? '#60a5fa' : colors.stroke}
                          strokeWidth={isSelected(actor.id) ? 3 : 2}
                        />
                        <text x={cx} y={actor.y + actor.height / 2 - 8} textAnchor="middle" className="node-title">
                          {node?.title ?? actor.id}
                        </text>
                        <text x={cx} y={actor.y + actor.height / 2 + 16} textAnchor="middle" className="node-tech">
                          {node?.kind ?? m.canvas.sequenceParticipantFallback}
                        </text>
                      </g>
                    );
                  })}

                  {sequenceSteps.map((step) => {
                    const edgeChange = getEdgeChangeStatus(
                      step.edge,
                      latestAddedSet,
                      latestModifiedSet,
                      hasLatestReport
                    );
                    const changed = edgeChange !== null || isEdgeChanged(step.edge);
                    const dimmed = highlightChangesOnly && !changed;
                    const color = edgeStroke(edgeChange);
                    const midX = (step.x1 + step.x2) / 2;
                    return (
                      <g
                        key={step.edge.id}
                        className={`edge-group${dimmed ? ' dimmed' : ''}`}
                        data-interactive="true"
                        onClick={() => onSelectItem(edgeTargetId(step.edge))}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => e.key === 'Enter' && onSelectItem(edgeTargetId(step.edge))}
                      >
                        <line
                          x1={step.x1}
                          y1={step.y}
                          x2={step.x2}
                          y2={step.y}
                          stroke={isSelected(step.edge.id, step.edge.relations) ? '#60a5fa' : color}
                          strokeWidth="2.5"
                          markerEnd={
                            edgeChange === 'added'
                              ? 'url(#arrow-added)'
                              : edgeChange === 'modified'
                                ? 'url(#arrow-modified)'
                                : 'url(#arrow-default)'
                          }
                        />
                        <rect
                          x={midX - 140}
                          y={step.y - 24}
                          width="280"
                          height="20"
                          rx="4"
                          fill="rgba(11, 15, 23, 0.9)"
                        />
                        <text x={midX} y={step.y - 10} textAnchor="middle" className="edge-label">
                          {step.label.replace(/\n/g, ' ')}
                        </text>
                      </g>
                    );
                  })}
                </>
              ) : (
                <>
                  {sortedNodes.map((node) => {
                    const nodeChange = getNodeChangeStatus(
                      node,
                      latestAddedSet,
                      latestModifiedSet,
                      hasLatestReport
                    );
                    const changed = nodeChange !== null || isNodeChanged(node);
                    const needsIntent = itemNeedsIntent(node.modelRef ?? node.id, node.tags);
                    const dimmed = highlightChangesOnly && !changed && node.children.length === 0;
                    const colors = nodeColors(node, nodeChange);
                    const selected = isSelected(node.modelRef ?? node.id);
                    return (
                      <g
                        key={node.id}
                        className={`node-group${dimmed ? ' dimmed' : ''}`}
                        data-interactive="true"
                        onClick={() => onSelectItem(node.modelRef ?? node.id)}
                        onDoubleClick={() => node.navigateTo && onNavigateView(node.navigateTo)}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => e.key === 'Enter' && onSelectItem(node.modelRef ?? node.id)}
                      >
                        {selected && (
                          <rect
                            x={node.x - 6}
                            y={node.y - 6}
                            width={node.width + 12}
                            height={node.height + 12}
                            rx="16"
                            fill="none"
                            stroke="#60a5fa"
                            strokeWidth="2.5"
                            className="focus-ring"
                          />
                        )}

                        <rect
                          x={node.x}
                          y={node.y}
                          width={node.width}
                          height={node.height}
                          rx={node.kind === 'storage' ? 20 : 12}
                          fill={colors.fill}
                          stroke={colors.stroke}
                          strokeWidth={changed ? 2.5 : 1.75}
                          strokeDasharray={needsIntent ? '8 5' : undefined}
                        />

                        {node.children.length > 0 ? (
                          <>
                            <text x={node.x + 16} y={node.y + 26} className="group-title">
                              {node.title}
                            </text>
                            {node.technology && (
                              <text x={node.x + 16} y={node.y + 44} className="group-tech">
                                {node.technology}
                              </text>
                            )}
                          </>
                        ) : (
                          <>
                            <text
                              x={node.x + node.width / 2}
                              y={node.y + node.height / 2 - 8}
                              textAnchor="middle"
                              className="node-title"
                            >
                              {node.title}
                            </text>
                            {node.technology && (
                              <text
                                x={node.x + node.width / 2}
                                y={node.y + node.height / 2 + 16}
                                textAnchor="middle"
                                className="node-tech"
                              >
                                {node.technology.length > 40
                                  ? `${node.technology.slice(0, 38)}...`
                                  : node.technology}
                              </text>
                            )}
                          </>
                        )}

                        {changed && (
                          <>
                            <rect
                              x={node.x + node.width - 88}
                              y={node.y + 10}
                              width="76"
                              height="20"
                              rx="999"
                              fill={nodeChange === 'added' ? '#16a34a' : '#d97706'}
                            />
                            <text
                              x={node.x + node.width - 50}
                              y={node.y + 24}
                              textAnchor="middle"
                              className="badge-text"
                            >
                              {nodeChange === 'added' ? m.canvas.badgeAdded : m.canvas.badgeModified}
                            </text>
                          </>
                        )}

                        {node.navigateTo && (
                          <g
                            className="drill-btn"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (node.navigateTo) onNavigateView(node.navigateTo);
                            }}
                            role="button"
                            tabIndex={0}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' && node.navigateTo) onNavigateView(node.navigateTo);
                            }}
                          >
                            <rect
                              x={node.x + 12}
                              y={node.y + node.height - 32}
                              width="92"
                              height="22"
                              rx="6"
                              fill="rgba(59, 130, 246, 0.25)"
                              stroke="#3b82f6"
                            />
                            <text
                              x={node.x + 58}
                              y={node.y + node.height - 17}
                              textAnchor="middle"
                              className="drill-text"
                            >
                              {m.canvas.drillDown}
                            </text>
                          </g>
                        )}
                      </g>
                    );
                  })}

                  {view.edges.map((edge) => {
                    const edgeChange = getEdgeChangeStatus(
                      edge,
                      latestAddedSet,
                      latestModifiedSet,
                      hasLatestReport
                    );
                    const changed = edgeChange !== null || isEdgeChanged(edge);
                    const dimmed = highlightChangesOnly && !changed;
                    const color = edgeStroke(edgeChange);
                    const selected = isSelected(edge.id, edge.relations);
                    return (
                      <g
                        key={edge.id}
                        className={`edge-group${dimmed ? ' dimmed' : ''}`}
                        data-interactive="true"
                        onClick={() => onSelectItem(edgeTargetId(edge))}
                        role="button"
                        tabIndex={0}
                        onKeyDown={(e) => e.key === 'Enter' && onSelectItem(edgeTargetId(edge))}
                      >
                        <path
                          d={edgePath(edge.points)}
                          fill="none"
                          stroke="transparent"
                          strokeWidth="14"
                        />
                        <path
                          d={edgePath(edge.points)}
                          fill="none"
                          stroke={selected ? '#60a5fa' : color}
                          strokeWidth={selected || changed ? 2.6 : 1.7}
                          strokeDasharray={edge.line === 'dashed' && !changed ? '6 4' : undefined}
                          markerEnd={
                            edgeChange === 'added'
                              ? 'url(#arrow-added)'
                              : edgeChange === 'modified'
                                ? 'url(#arrow-modified)'
                                : 'url(#arrow-default)'
                          }
                        />
                        {edge.label && edge.labelBBox && (
                          <>
                            <rect
                              x={edge.labelBBox.x - 4}
                              y={edge.labelBBox.y - 2}
                              width={edge.labelBBox.width + 8}
                              height={edge.labelBBox.height + 4}
                              rx="4"
                              fill="rgba(11, 15, 23, 0.86)"
                            />
                            <text
                              x={edge.labelBBox.x + edge.labelBBox.width / 2}
                              y={edge.labelBBox.y + edge.labelBBox.height / 2 + 4}
                              textAnchor="middle"
                              className="edge-label"
                            >
                              {edge.label}
                            </text>
                          </>
                        )}
                      </g>
                    );
                  })}
                </>
              )}
            </g>
          </svg>
        </div>
      )}
    </section>
  );
}
