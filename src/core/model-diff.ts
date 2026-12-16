import fs from 'node:fs';
import type { ChangeBrief, CheckDiagnostic, RunPlan } from '../schemas/index.js';

export interface ExportedElement {
  id: string;
  kind?: string;
  title?: string;
  tags?: string[];
  metadata?: Record<string, string | undefined>;
}

export interface ExportedRelation {
  id: string;
  title?: string;
  source: { model: string };
  target: { model: string };
  tags?: string[];
  metadata?: Record<string, string | undefined>;
}

export interface ExportedModel {
  elements?: Record<string, ExportedElement>;
  relations?: Record<string, ExportedRelation>;
  views?: Record<string, unknown>;
}

export function loadExportedModel(filePath: string): ExportedModel {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ExportedModel;
}

function stableItemFingerprint(item: {
  title?: string;
  tags?: string[];
  metadata?: Record<string, string | undefined>;
}): string {
  return JSON.stringify({
    title: item.title ?? '',
    tags: [...(item.tags ?? [])].sort(),
    metadata: item.metadata ?? {}
  });
}

export function diffExportedModels(
  starting: ExportedModel,
  staged: ExportedModel
): {
  addedIds: string[];
  modifiedIds: string[];
  removedIds: string[];
} {
  const startEls = starting.elements ?? {};
  const stageEls = staged.elements ?? {};
  const startRels = starting.relations ?? {};
  const stageRels = staged.relations ?? {};

  const addedIds: string[] = [];
  const modifiedIds: string[] = [];
  const removedIds: string[] = [];

  for (const [id, el] of Object.entries(stageEls)) {
    const prev = startEls[id];
    if (!prev) {
      addedIds.push(id);
    } else if (stableItemFingerprint(prev) !== stableItemFingerprint(el)) {
      modifiedIds.push(id);
    }
  }
  for (const id of Object.keys(startEls)) {
    if (!stageEls[id]) removedIds.push(id);
  }

  for (const [id, rel] of Object.entries(stageRels)) {
    const prev = startRels[id];
    if (!prev) {
      addedIds.push(id);
    } else if (stableItemFingerprint(prev) !== stableItemFingerprint(rel)) {
      modifiedIds.push(id);
    }
  }
  for (const id of Object.keys(startRels)) {
    if (!stageRels[id]) removedIds.push(id);
  }

  return { addedIds, modifiedIds, removedIds };
}

export function lintModelAndBrief(
  plan: RunPlan,
  brief: ChangeBrief,
  starting: ExportedModel,
  staged: ExportedModel
): CheckDiagnostic[] {
  const diagnostics: CheckDiagnostic[] = [];
  const stagedIds = new Set<string>([
    ...Object.keys(staged.elements ?? {}),
    ...Object.keys(staged.relations ?? {})
  ]);
  const startingIds = new Set<string>([
    ...Object.keys(starting.elements ?? {}),
    ...Object.keys(starting.relations ?? {})
  ]);

  const modelDiff = diffExportedModels(starting, staged);
  const changedThisRun = new Set<string>([
    ...modelDiff.addedIds,
    ...modelDiff.modifiedIds,
    ...brief.changedModelIds.added,
    ...brief.changedModelIds.modified
  ]);

  // 1. Verify brief model ID references
  for (const id of [...brief.changedModelIds.added, ...brief.changedModelIds.modified]) {
    if (!stagedIds.has(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'UNKNOWN_MODEL_ID',
        target: id,
        message: `changedModelIds references "${id}", which does not exist in the staged model.`,
        nextAction: 'Add the element/relationship to model/*.c4 or fix changedModelIds in draft-report.json.'
      });
    }
  }

  for (const id of brief.changedModelIds.removed) {
    if (!startingIds.has(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'UNKNOWN_REMOVED_MODEL_ID',
        target: id,
        message: `changedModelIds.removed references "${id}", which was not in the starting model.`,
        nextAction: 'Remove invalid ID from changedModelIds.removed.'
      });
    } else if (stagedIds.has(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'REMOVED_ID_STILL_PRESENT',
        target: id,
        message: `changedModelIds.removed lists "${id}", but it still exists in the staged model.`,
        nextAction: 'Remove it from model/*.c4 or move it to modified.'
      });
    }
  }

  for (const finding of brief.findings) {
    for (const id of finding.affectedModelIds) {
      if (!stagedIds.has(id)) {
        diagnostics.push({
          severity: 'error',
          code: 'FINDING_UNKNOWN_MODEL_ID',
          target: id,
          message: `Finding "${finding.id}" references unknown model ID "${id}".`,
          nextAction: 'Update affectedModelIds to match IDs in model/*.c4.'
        });
      }
    }
    for (const id of finding.removedModelIds ?? []) {
      if (!startingIds.has(id) || stagedIds.has(id)) {
        diagnostics.push({
          severity: 'error',
          code: 'FINDING_INVALID_REMOVED_ID',
          target: id,
          message: `Finding "${finding.id}" lists removedModelIds "${id}" which was not removed in this run.`,
          nextAction: 'Ensure removedModelIds only lists IDs present in starting model and absent in staged model.'
        });
      }
    }
  }

  // 2. Check tag + intent consistency across all staged elements & relations
  const allStagedItems: Array<{ id: string; tags?: string[]; metadata?: Record<string, string | undefined> }> = [
    ...Object.entries(staged.elements ?? {}).map(([id, el]) => ({ id, tags: el.tags, metadata: el.metadata })),
    ...Object.entries(staged.relations ?? {}).map(([id, rel]) => ({ id, tags: rel.tags, metadata: rel.metadata }))
  ];

  for (const item of allStagedItems) {
    const tags = item.tags ?? [];
    const hasNeedsIntent = tags.includes('needs-intent');
    const businessReason = item.metadata?.businessReason;

    if (hasNeedsIntent && businessReason && businessReason !== 'PENDING_USER_INPUT') {
      diagnostics.push({
        severity: 'error',
        code: 'INTENT_TAG_MISMATCH',
        target: item.id,
        message: `Model item "${item.id}" has #needs-intent tag but businessReason is "${businessReason}" instead of "PENDING_USER_INPUT".`,
        nextAction: 'Remove #needs-intent when businessReason is known, or set businessReason to "PENDING_USER_INPUT".'
      });
    }
    if (!hasNeedsIntent && businessReason === 'PENDING_USER_INPUT') {
      diagnostics.push({
        severity: 'error',
        code: 'INTENT_TAG_MISSING',
        target: item.id,
        message: `Model item "${item.id}" has businessReason "PENDING_USER_INPUT" without #needs-intent tag.`,
        nextAction: 'Add #needs-intent to the element/relationship in model/*.c4.'
      });
    }

    // For non-bootstrap runs, enforce diff tags and metadata on items changed in this run
    if (plan.kind !== 'bootstrap' && changedThisRun.has(item.id)) {
      const hasDiffTag = tags.includes('added') || tags.includes('modified');
      if (!hasDiffTag) {
        diagnostics.push({
          severity: 'error',
          code: 'MISSING_DIFF_TAG',
          target: item.id,
          message: `Changed model item "${item.id}" must be tagged with #added or #modified.`,
          nextAction: 'Add #added or #modified in model/*.c4.'
        });
      }

      const meta = item.metadata ?? {};
      if (!meta.changeSummary?.trim()) {
        diagnostics.push({
          severity: 'error',
          code: 'MISSING_CHANGE_SUMMARY',
          target: item.id,
          message: `Changed model item "${item.id}" is missing metadata.changeSummary.`,
          nextAction: 'Add changeSummary in metadata { ... }.'
        });
      }
      if (!meta.businessReason?.trim()) {
        diagnostics.push({
          severity: 'error',
          code: 'MISSING_BUSINESS_REASON',
          target: item.id,
          message: `Changed model item "${item.id}" is missing metadata.businessReason.`,
          nextAction: 'Add businessReason (or "PENDING_USER_INPUT" with #needs-intent) in metadata { ... }.'
        });
      }
      if (!meta.commit?.trim() && !meta.document?.trim()) {
        diagnostics.push({
          severity: 'error',
          code: 'MISSING_EVIDENCE_METADATA',
          target: item.id,
          message: `Changed model item "${item.id}" is missing metadata.commit or metadata.document evidence.`,
          nextAction: 'Add commit "<alias>@<short-sha>" or document "<path>@<short-sha256>" in metadata { ... }.'
        });
      }
    }
  }

  // 3. Bootstrap coverage limits requirement
  if (plan.kind === 'bootstrap' && brief.coverage.limits.length === 0) {
    diagnostics.push({
      severity: 'error',
      code: 'MISSING_COVERAGE_LIMITS',
      message: 'Bootstrap change brief must declare at least one entry in coverage.limits.',
      nextAction: 'Document uninspected directories or depth limits in coverage.limits.'
    });
  }

  return diagnostics;
}
