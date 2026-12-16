import type { ChangeBrief } from '../../../src/schemas/index';

export interface RawMetadata {
  commit?: string;
  document?: string;
  changeSummary?: string;
  businessReason?: string;
  [key: string]: string | undefined;
}

export interface RawElement {
  id: string;
  kind: string;
  title: string;
  description?: { txt?: string } | string;
  technology?: string;
  tags?: string[];
  metadata?: RawMetadata;
  style?: {
    shape?: string;
    color?: string;
    border?: string;
  };
}

export interface RawRelation {
  id: string;
  kind?: string;
  title?: string;
  source: { model: string };
  target: { model: string };
  tags?: string[];
  metadata?: RawMetadata;
}

export interface RawDiagramNode {
  id: string;
  parent: string | null;
  level: number;
  children: string[];
  title: string;
  modelRef?: string;
  shape?: string;
  color?: string;
  style?: {
    opacity?: number;
    border?: string;
    size?: string;
  };
  description?: { txt?: string } | string;
  technology?: string;
  tags?: string[];
  kind: string;
  x: number;
  y: number;
  width: number;
  height: number;
  navigateTo?: string;
}

export interface RawDiagramEdge {
  id: string;
  source: string;
  target: string;
  label?: string | null;
  points: [number, number][];
  labelBBox?: {
    x: number;
    y: number;
    width: number;
    height: number;
  } | null;
  relations?: string[];
  color?: string;
  line?: string;
  head?: string;
  tags?: string[];
  kind?: string;
}

export interface RawSequenceActor {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  ports: Array<{
    id: string;
    cx: number;
    cy: number;
    height: number;
    type: 'source' | 'target';
    position: 'left' | 'right';
  }>;
}

export interface RawView {
  id: string;
  _type: 'element' | 'dynamic';
  variant?: 'diagram' | 'sequence';
  title?: string;
  description?: { txt?: string } | string;
  bounds: { x: number; y: number; width: number; height: number };
  nodes: RawDiagramNode[];
  edges: RawDiagramEdge[];
  sequenceLayout?: {
    actors: RawSequenceActor[];
    bounds: { x: number; y: number; width: number; height: number };
  };
}

export interface RawLikeC4Model {
  elements: Record<string, RawElement>;
  relations: Record<string, RawRelation>;
  views: Record<string, RawView>;
}

export interface NormalizedView {
  id: string;
  type: 'element' | 'dynamic';
  variant: 'diagram' | 'sequence';
  title: string;
  description: string;
  bounds: { x: number; y: number; width: number; height: number };
  nodes: RawDiagramNode[];
  edges: RawDiagramEdge[];
  sequenceActors: RawSequenceActor[];
  sequenceBounds?: { x: number; y: number; width: number; height: number };
}

export interface DiffItem {
  id: string;
  itemType: 'element' | 'relationship';
  title: string;
  kind: string;
  technology?: string;
  tags: string[];
  diffStatus: 'added' | 'modified';
  needsIntent: boolean;
  evidenceRef: string;
  changeSummary: string;
  businessReason: string;
  sourceId?: string;
  targetId?: string;
  viewIds: string[];
}

function readText(val?: { txt?: string } | string): string {
  if (!val) return '';
  if (typeof val === 'string') return val;
  return val.txt ?? '';
}

function viewSortWeight(v: RawView): number {
  if (v.id === 'index') return 0;
  if (v.id === 'recent_changes') return 3;
  if (v._type === 'element') return 1;
  return 2;
}

export function parseLikeC4Model(
  raw: RawLikeC4Model,
  latestReport: ChangeBrief | null
): {
  views: NormalizedView[];
  diffItems: DiffItem[];
  latestChangedSet: Set<string>;
} {
  const rawViews = Object.values(raw.views ?? {});
  rawViews.sort((a, b) => {
    const wa = viewSortWeight(a);
    const wb = viewSortWeight(b);
    if (wa !== wb) return wa - wb;
    return a.id.localeCompare(b.id);
  });

  const views: NormalizedView[] = rawViews.map((v) => ({
    id: v.id,
    type: v._type,
    variant: v.variant ?? 'diagram',
    title: v.title ?? v.id,
    description: readText(v.description),
    bounds: v.sequenceLayout?.bounds ?? v.bounds,
    nodes: v.nodes ?? [],
    edges: v.edges ?? [],
    sequenceActors: v.sequenceLayout?.actors ?? [],
    sequenceBounds: v.sequenceLayout?.bounds
  }));

  const reportAdded = new Set(latestReport?.changedModelIds.added ?? []);
  const reportModified = new Set(latestReport?.changedModelIds.modified ?? []);
  const hasReportScopedChanges = reportAdded.size > 0 || reportModified.size > 0;
  const latestChangedSet = new Set<string>([...reportAdded, ...reportModified]);

  const diffItems: DiffItem[] = [];

  for (const el of Object.values(raw.elements ?? {})) {
    const tags = el.tags ?? [];
    const isAdded = hasReportScopedChanges ? reportAdded.has(el.id) : tags.includes('added');
    const isModified = hasReportScopedChanges ? reportModified.has(el.id) : tags.includes('modified');
    if (!isAdded && !isModified) continue;

    latestChangedSet.add(el.id);

    const viewIds = views
      .filter((view) => view.nodes.some((n) => n.modelRef === el.id || n.id === el.id))
      .map((view) => view.id);

    const businessReason = el.metadata?.businessReason ?? 'PENDING_USER_INPUT';
    diffItems.push({
      id: el.id,
      itemType: 'element',
      title: el.title,
      kind: el.kind,
      technology: el.technology,
      tags,
      diffStatus: isAdded ? 'added' : 'modified',
      needsIntent: tags.includes('needs-intent') || businessReason === 'PENDING_USER_INPUT',
      evidenceRef: el.metadata?.commit ?? el.metadata?.document ?? 'unknown',
      changeSummary: el.metadata?.changeSummary ?? 'No summary provided.',
      businessReason,
      viewIds
    });
  }

  for (const rel of Object.values(raw.relations ?? {})) {
    const tags = rel.tags ?? [];
    const isAdded = hasReportScopedChanges ? reportAdded.has(rel.id) : tags.includes('added');
    const isModified = hasReportScopedChanges ? reportModified.has(rel.id) : tags.includes('modified');
    if (!isAdded && !isModified) continue;

    latestChangedSet.add(rel.id);

    const viewIds = views
      .filter((view) =>
        view.edges.some(
          (edge) =>
            edge.relations?.includes(rel.id) ||
            (edge.source === rel.source.model && edge.target === rel.target.model)
        )
      )
      .map((view) => view.id);

    const sourceTitle = raw.elements[rel.source.model]?.title ?? rel.source.model;
    const targetTitle = raw.elements[rel.target.model]?.title ?? rel.target.model;
    const businessReason = rel.metadata?.businessReason ?? 'PENDING_USER_INPUT';

    diffItems.push({
      id: rel.id,
      itemType: 'relationship',
      title: rel.title ? `${sourceTitle} -> ${targetTitle}: ${rel.title}` : `${sourceTitle} -> ${targetTitle}`,
      kind: rel.kind ?? 'relationship',
      tags,
      diffStatus: isAdded ? 'added' : 'modified',
      needsIntent: tags.includes('needs-intent') || businessReason === 'PENDING_USER_INPUT',
      evidenceRef: rel.metadata?.commit ?? rel.metadata?.document ?? 'unknown',
      changeSummary: rel.metadata?.changeSummary ?? 'No summary provided.',
      businessReason,
      sourceId: rel.source.model,
      targetId: rel.target.model,
      viewIds
    });
  }

  diffItems.sort((a, b) => {
    if (a.needsIntent !== b.needsIntent) return a.needsIntent ? -1 : 1;
    return a.title.localeCompare(b.title);
  });

  return { views, diffItems, latestChangedSet };
}
