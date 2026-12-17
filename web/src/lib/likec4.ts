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
  inEdges?: string[];
  outEdges?: string[];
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

export function getNodeChangeStatus(
  node: RawDiagramNode,
  latestAddedSet: Set<string>,
  latestModifiedSet: Set<string>,
  hasLatestReport: boolean
): 'added' | 'modified' | null {
  const id = node.modelRef ?? node.id;
  if (hasLatestReport) {
    if (latestAddedSet.has(id)) return 'added';
    if (latestModifiedSet.has(id)) return 'modified';
    return null;
  }
  const tags = node.tags ?? [];
  if (tags.includes('added')) return 'added';
  if (tags.includes('modified')) return 'modified';
  return null;
}

export function getEdgeChangeStatus(
  edge: RawDiagramEdge,
  latestAddedSet: Set<string>,
  latestModifiedSet: Set<string>,
  hasLatestReport: boolean
): 'added' | 'modified' | null {
  const relations = edge.relations ?? [];
  if (hasLatestReport) {
    if (latestAddedSet.has(edge.id) || relations.some((r) => latestAddedSet.has(r))) return 'added';
    if (latestModifiedSet.has(edge.id) || relations.some((r) => latestModifiedSet.has(r))) return 'modified';
    return null;
  }
  const tags = edge.tags ?? [];
  if (tags.includes('added')) return 'added';
  if (tags.includes('modified')) return 'modified';
  return null;
}

export function parseLikeC4Model(
  raw: RawLikeC4Model,
  latestReport: ChangeBrief | null,
  hasFinishedRun = latestReport !== null
): {
  views: NormalizedView[];
  nativeModel: RawLikeC4Model;
  diffItems: DiffItem[];
  latestChangedSet: Set<string>;
  latestAddedSet: Set<string>;
  latestModifiedSet: Set<string>;
  hasLatestReport: boolean;
} {
  const rawViews = Object.values(raw.views ?? {});
  rawViews.sort((a, b) => {
    const wa = viewSortWeight(a);
    const wb = viewSortWeight(b);
    if (wa !== wb) return wa - wb;
    return a.id.localeCompare(b.id);
  });

  const hasLatestReport = latestReport !== null || hasFinishedRun;
  const latestAddedSet = new Set<string>(latestReport?.changedModelIds.added ?? []);
  const latestModifiedSet = new Set<string>(latestReport?.changedModelIds.modified ?? []);
  if (!hasLatestReport) {
    for (const el of Object.values(raw.elements ?? {})) {
      const tags = el.tags ?? [];
      if (tags.includes('added')) latestAddedSet.add(el.id);
      if (tags.includes('modified')) latestModifiedSet.add(el.id);
    }
    for (const rel of Object.values(raw.relations ?? {})) {
      const tags = rel.tags ?? [];
      if (tags.includes('added')) latestAddedSet.add(rel.id);
      if (tags.includes('modified')) latestModifiedSet.add(rel.id);
    }
  }
  const latestChangedSet = new Set<string>([...latestAddedSet, ...latestModifiedSet]);

  // Native LikeC4 consumes the layouted export directly. Keep its view graph
  // and tag-derived colors in sync with the Explorer, without editing the export.
  function displayTags(tags: string[] | undefined, status: 'added' | 'modified' | null) {
    const other = (tags ?? []).filter((tag) => tag !== 'added' && tag !== 'modified');
    return status ? [...other, status] : other.filter((tag) => tag !== 'needs-intent');
  }
  function displayItems<T extends RawElement | RawRelation>(items: Record<string, T>): Record<string, T> {
    return Object.fromEntries(Object.entries(items).map(([id, item]) => {
      const status = latestAddedSet.has(id) ? 'added' : latestModifiedSet.has(id) ? 'modified' : null;
      return [id, { ...item, tags: displayTags(item.tags, status) }];
    }));
  }
  const nativeViews: Record<string, RawView> = {};
  const views: NormalizedView[] = rawViews.map((v) => {
    let nodes = v.nodes ?? [];
    let edges = v.edges ?? [];
    let sequenceActors = v.sequenceLayout?.actors ?? [];
    if (v.id === 'recent_changes' && hasLatestReport) {
      edges = edges.filter(
        (edge) =>
          latestChangedSet.has(edge.id) ||
          (edge.relations ?? []).some((r) => latestChangedSet.has(r))
      );
      const retainedNodeIds = new Set<string>();
      for (const edge of edges) {
        retainedNodeIds.add(edge.source);
        retainedNodeIds.add(edge.target);
      }
      for (const node of nodes) {
        const id = node.modelRef ?? node.id;
        if (latestChangedSet.has(id) || retainedNodeIds.has(node.id)) {
          retainedNodeIds.add(node.id);
        }
      }
      const nodeById = new Map(nodes.map((n) => [n.id, n]));
      for (const id of Array.from(retainedNodeIds)) {
        let cur = nodeById.get(id);
        while (cur?.parent) {
          retainedNodeIds.add(cur.parent);
          cur = nodeById.get(cur.parent);
        }
      }
      const retainedEdges = new Set(edges.map((edge) => edge.id));
      nodes = nodes.filter((n) => retainedNodeIds.has(n.id)).map((node) => ({
        ...node,
        children: node.children.filter((id) => retainedNodeIds.has(id)),
        inEdges: node.inEdges?.filter((id) => retainedEdges.has(id)),
        outEdges: node.outEdges?.filter((id) => retainedEdges.has(id))
      }));
      sequenceActors = sequenceActors.filter((actor) => retainedNodeIds.has(actor.id));
    }
    if (hasLatestReport) {
      nodes = nodes.map((node) => {
        const status = getNodeChangeStatus(node, latestAddedSet, latestModifiedSet, true);
        const oldColor = (node.color === 'green' && node.tags?.includes('added')) ||
          (node.color === 'amber' && node.tags?.includes('modified'));
        const baseColor = oldColor ? raw.elements[node.modelRef ?? node.id]?.style?.color ?? 'primary' : node.color;
        return {
          ...node,
          tags: displayTags(node.tags, status),
          color: status === 'added' ? 'green' : status === 'modified' ? 'amber' : baseColor
        };
      });
      edges = edges.map((edge) => {
        const status = getEdgeChangeStatus(edge, latestAddedSet, latestModifiedSet, true);
        const oldColor = (edge.color === 'green' && edge.tags?.includes('added')) ||
          (edge.color === 'amber' && edge.tags?.includes('modified'));
        return {
          ...edge,
          tags: displayTags(edge.tags, status),
          color: status === 'added' ? 'green' : status === 'modified' ? 'amber' : oldColor ? 'gray' : edge.color
        };
      });
      nativeViews[v.id] = {
        ...v, nodes, edges,
        ...(v.sequenceLayout && { sequenceLayout: { ...v.sequenceLayout, actors: sequenceActors } })
      };
    }

    return {
      id: v.id,
      type: v._type,
      variant: v.variant ?? 'diagram',
      title: v.title ?? v.id,
      description: readText(v.description),
      bounds: v.sequenceLayout?.bounds ?? v.bounds,
      nodes,
      edges,
      sequenceActors,
      sequenceBounds: v.sequenceLayout?.bounds
    };
  });

  const diffItems: DiffItem[] = [];

  for (const el of Object.values(raw.elements ?? {})) {
    const tags = el.tags ?? [];
    const isAdded = latestAddedSet.has(el.id);
    const isModified = latestModifiedSet.has(el.id);
    if (!isAdded && !isModified) continue;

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
    const isAdded = latestAddedSet.has(rel.id);
    const isModified = latestModifiedSet.has(rel.id);
    if (!isAdded && !isModified) continue;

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

  const nativeModel = hasLatestReport ? {
    ...raw,
    elements: displayItems(raw.elements ?? {}),
    relations: displayItems(raw.relations ?? {}),
    views: nativeViews
  } : raw;
  return { views, nativeModel, diffItems, latestChangedSet, latestAddedSet, latestModifiedSet, hasLatestReport };
}
