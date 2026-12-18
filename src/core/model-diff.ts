import fs from 'node:fs';
import type { ChangeBrief, CheckDiagnostic, EvidenceRef, RunPlan } from '../schemas/index.js';

export type RichTextValue = { txt?: string; md?: string } | string | null | undefined;
export type MetadataValue = string | string[] | undefined;

export interface ExportedLink {
  url: string;
  title?: string;
}

export interface ExportedElement {
  id: string;
  kind?: string | null;
  title?: string | null;
  summary?: RichTextValue;
  description?: RichTextValue;
  technology?: string | null;
  tags?: string[] | null;
  links?: ExportedLink[] | null;
  metadata?: Record<string, MetadataValue> | null;
}

export interface ExportedRelation {
  id: string;
  kind?: string | null;
  title?: string | null;
  summary?: RichTextValue;
  description?: RichTextValue;
  technology?: string | null;
  source?: { model: string };
  target?: { model: string };
  tags?: string[] | null;
  links?: ExportedLink[] | null;
  metadata?: Record<string, MetadataValue> | null;
}

export interface ExportedModel {
  elements?: Record<string, ExportedElement>;
  relations?: Record<string, ExportedRelation>;
  views?: Record<string, unknown>;
}

export function loadExportedModel(filePath: string): ExportedModel {
  return JSON.parse(fs.readFileSync(filePath, 'utf-8')) as ExportedModel;
}

function normalizeRichText(val: RichTextValue): string | { txt: string; md: string } {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val;
  const txt = val.txt ?? '';
  const md = val.md ?? '';
  if (!md) return txt;
  return { txt, md };
}

function normalizeMetadata(meta: Record<string, MetadataValue> | null | undefined): Record<string, string | string[]> {
  if (!meta) return {};
  const normalized: Record<string, string | string[]> = {};
  for (const key of Object.keys(meta).sort()) {
    const value = meta[key];
    if (value === undefined) continue;
    normalized[key] = Array.isArray(value) ? [...value].sort() : value;
  }
  return normalized;
}

function normalizeLinks(links: ExportedLink[] | null | undefined): Array<{ url: string; title: string }> {
  if (!links) return [];
  return links.map((l) => ({
    url: l.url,
    title: l.title ?? ''
  }));
}

function stableItemFingerprint(
  item: {
    kind?: string | null;
    title?: string | null;
    summary?: RichTextValue;
    description?: RichTextValue;
    technology?: string | null;
    tags?: string[] | null;
    links?: ExportedLink[] | null;
    metadata?: Record<string, MetadataValue> | null;
    source?: { model: string };
    target?: { model: string };
  },
  isRelation: boolean
): string {
  const base: Record<string, unknown> = {
    kind: item.kind ?? '',
    title: item.title ?? '',
    summary: normalizeRichText(item.summary),
    description: normalizeRichText(item.description),
    technology: item.technology ?? '',
    tags: [...(item.tags ?? [])].sort(),
    links: normalizeLinks(item.links),
    metadata: normalizeMetadata(item.metadata)
  };
  if (isRelation) {
    base.source = item.source?.model ?? '';
    base.target = item.target?.model ?? '';
  }
  return JSON.stringify(base);
}

function metadataStrings(meta: Record<string, MetadataValue> | null | undefined, key: string): string[] {
  const raw = meta?.[key];
  if (raw === undefined) return [];
  if (Array.isArray(raw)) {
    return raw.map((v) => v.trim()).filter(Boolean);
  }
  const trimmed = raw.trim();
  return trimmed ? [trimmed] : [];
}

function firstMetadataString(meta: Record<string, MetadataValue> | null | undefined, key: string): string {
  return metadataStrings(meta, key)[0] ?? '';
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
    } else if (stableItemFingerprint(prev, false) !== stableItemFingerprint(el, false)) {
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
    } else if (stableItemFingerprint(prev, true) !== stableItemFingerprint(rel, true)) {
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
  staged: ExportedModel,
  verifyEvidence?: (ref: EvidenceRef) => CheckDiagnostic | null
): CheckDiagnostic[] {
  const diagnostics: CheckDiagnostic[] = [];
  const stagedEls = staged.elements ?? {};
  const stagedRels = staged.relations ?? {};
  const stagedIds = new Set<string>([...Object.keys(stagedEls), ...Object.keys(stagedRels)]);
  const startingIds = new Set<string>([
    ...Object.keys(starting.elements ?? {}),
    ...Object.keys(starting.relations ?? {})
  ]);

  const modelDiff = diffExportedModels(starting, staged);
  const actualAdded = new Set(modelDiff.addedIds);
  const actualModified = new Set(modelDiff.modifiedIds);
  const actualRemoved = new Set(modelDiff.removedIds);

  const reportedAdded = new Set(brief.changedModelIds.added);
  const reportedModified = new Set(brief.changedModelIds.modified);
  const reportedRemoved = new Set(brief.changedModelIds.removed);

  const bootstrapRepos = new Set(plan.repos.filter((r) => r.mode === 'bootstrap').map((r) => r.alias));
  const forwardRepos = new Set(plan.repos.filter((r) => r.mode === 'forward-diff').map((r) => r.alias));
  const hasBootstrap = bootstrapRepos.size > 0;
  const isPureBootstrap = hasBootstrap && forwardRepos.size === 0;
  const isMixedRun = hasBootstrap && forwardRepos.size > 0;

  // 1. Verify brief model ID references (reported -> actual)
  for (const id of brief.changedModelIds.added) {
    if (!stagedIds.has(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'UNKNOWN_MODEL_ID',
        target: id,
        message: `changedModelIds.added references "${id}", which does not exist in the staged model.`,
        nextAction: 'Add the element/relationship to model/*.c4 or fix changedModelIds in draft-report.json.'
      });
    } else if (!actualAdded.has(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'FALSE_ADDED_MODEL_ID',
        target: id,
        message: `changedModelIds.added lists "${id}", which already existed in the starting model.`,
        nextAction: 'Move it to changedModelIds.modified if changed, or remove it from changedModelIds.added.'
      });
    }
  }

  for (const id of brief.changedModelIds.modified) {
    if (!stagedIds.has(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'UNKNOWN_MODEL_ID',
        target: id,
        message: `changedModelIds.modified references "${id}", which does not exist in the staged model.`,
        nextAction: 'Add the element/relationship to model/*.c4 or fix changedModelIds in draft-report.json.'
      });
    } else if (!actualModified.has(id)) {
      diagnostics.push({
        severity: 'error',
        code: 'FALSE_MODIFIED_MODEL_ID',
        target: id,
        message: `changedModelIds.modified lists "${id}", which has no detectable change vs the starting model.`,
        nextAction: 'Update the model item or remove it from changedModelIds.modified.'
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

  // Determine baseline exemptions for mixed bootstrap/forward-diff runs
  const baselineAddedIds = new Set<string>();
  if (isMixedRun) {
    for (const finding of brief.findings) {
      if (finding.kind !== 'architecture-overview') continue;
      const citesBootstrap = finding.evidence.some((e) => e.kind !== 'doc' && bootstrapRepos.has(e.repo));
      const citesForward = finding.evidence.some((e) => e.kind !== 'doc' && forwardRepos.has(e.repo));
      if (citesBootstrap && !citesForward) {
        for (const id of finding.affectedModelIds) {
          if (actualAdded.has(id)) baselineAddedIds.add(id);
        }
      }
    }

    for (const id of actualAdded) {
      const el = stagedEls[id];
      if (!el) continue;
      const commits = metadataStrings(el.metadata, 'commit');
      const citesBootstrap = commits.some((c) => bootstrapRepos.has(c.split('@')[0] ?? ''));
      const citesForward = commits.some((c) => forwardRepos.has(c.split('@')[0] ?? ''));
      if (citesBootstrap && !citesForward) {
        baselineAddedIds.add(id);
      }
    }

    // Propagate within actualAdded (ancestors & descendants)
    let changed = true;
    while (changed) {
      changed = false;
      for (const id of actualAdded) {
        if (baselineAddedIds.has(id)) {
          // Include ancestors in actualAdded
          const parts = id.split('.');
          for (let i = 1; i < parts.length; i++) {
            const anc = parts.slice(0, i).join('.');
            if (actualAdded.has(anc) && !baselineAddedIds.has(anc)) {
              baselineAddedIds.add(anc);
              changed = true;
            }
          }
          // Include descendants in actualAdded
          for (const candidate of actualAdded) {
            if (candidate.startsWith(`${id}.`) && !baselineAddedIds.has(candidate)) {
              baselineAddedIds.add(candidate);
              changed = true;
            }
          }
        }
      }
    }

    // Exclusions: any item explicitly reported as added, tagged #added/#modified, citing a forward repo, or appearing in a non-overview forward finding
    const nonOverviewForwardIds = new Set<string>();
    for (const finding of brief.findings) {
      if (finding.kind === 'architecture-overview') continue;
      if (finding.evidence.some((e) => e.kind !== 'doc' && forwardRepos.has(e.repo))) {
        for (const id of finding.affectedModelIds) nonOverviewForwardIds.add(id);
      }
    }

    for (const id of Array.from(baselineAddedIds)) {
      const item = stagedEls[id] ?? stagedRels[id];
      const tags = item?.tags ?? [];
      const commits = metadataStrings(item?.metadata, 'commit');
      const citesForward = commits.some((c) => forwardRepos.has(c.split('@')[0] ?? ''));
      if (
        reportedAdded.has(id) ||
        tags.includes('added') ||
        tags.includes('modified') ||
        citesForward ||
        nonOverviewForwardIds.has(id)
      ) {
        baselineAddedIds.delete(id);
      }
    }

    // Propagate to newly added relations connecting baseline elements
    for (const [relId, rel] of Object.entries(stagedRels)) {
      if (!actualAdded.has(relId) || baselineAddedIds.has(relId)) continue;
      const src = rel.source?.model ?? '';
      const tgt = rel.target?.model ?? '';
      if (!baselineAddedIds.has(src) && !baselineAddedIds.has(tgt)) continue;
      const tags = rel.tags ?? [];
      const commits = metadataStrings(rel.metadata, 'commit');
      const citesForward = commits.some((c) => forwardRepos.has(c.split('@')[0] ?? ''));
      if (
        !reportedAdded.has(relId) &&
        !tags.includes('added') &&
        !tags.includes('modified') &&
        !citesForward &&
        !nonOverviewForwardIds.has(relId)
      ) {
        baselineAddedIds.add(relId);
      }
    }
  }

  // 2. Reconcile actual -> reported (when not pure bootstrap)
  if (!isPureBootstrap) {
    for (const id of modelDiff.modifiedIds) {
      if (!reportedModified.has(id)) {
        diagnostics.push({
          severity: 'error',
          code: 'UNREPORTED_MODIFIED_MODEL_ID',
          target: id,
          message: `Model item "${id}" was modified in model/*.c4 but omitted from changedModelIds.modified.`,
          nextAction: `Add "${id}" to changedModelIds.modified in draft-report.json.`
        });
      }
    }
    for (const id of modelDiff.removedIds) {
      if (!reportedRemoved.has(id)) {
        diagnostics.push({
          severity: 'error',
          code: 'UNREPORTED_REMOVED_MODEL_ID',
          target: id,
          message: `Model item "${id}" was removed from model/*.c4 but omitted from changedModelIds.removed.`,
          nextAction: `Add "${id}" to changedModelIds.removed in draft-report.json.`
        });
      }
    }
    for (const id of modelDiff.addedIds) {
      if ((!isMixedRun || !baselineAddedIds.has(id)) && !reportedAdded.has(id)) {
        diagnostics.push({
          severity: 'error',
          code: 'UNREPORTED_ADDED_MODEL_ID',
          target: id,
          message: `Model item "${id}" was added to model/*.c4 but omitted from changedModelIds.added.`,
          nextAction: `Add "${id}" to changedModelIds.added in draft-report.json.`
        });
      }
    }
  }

  const requiresChangeMetadata = (id: string): boolean => {
    if (isPureBootstrap) return false;
    if (isMixedRun) {
      return (
        actualModified.has(id) ||
        reportedModified.has(id) ||
        reportedAdded.has(id) ||
        (actualAdded.has(id) && !baselineAddedIds.has(id))
      );
    }
    return actualAdded.has(id) || actualModified.has(id) || reportedAdded.has(id) || reportedModified.has(id);
  };

  // 3. Check tag + intent consistency across all staged elements & relations
  const allStagedItems: Array<{
    id: string;
    tags?: string[] | null;
    metadata?: Record<string, MetadataValue> | null;
  }> = [
    ...Object.entries(stagedEls).map(([id, el]) => ({ id, tags: el.tags, metadata: el.metadata })),
    ...Object.entries(stagedRels).map(([id, rel]) => ({ id, tags: rel.tags, metadata: rel.metadata }))
  ];

  for (const item of allStagedItems) {
    const tags = item.tags ?? [];
    const hasNeedsIntent = tags.includes('needs-intent');
    const businessReason = firstMetadataString(item.metadata, 'businessReason');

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

    // Enforce diff tags and metadata on items changed in this run
    if (requiresChangeMetadata(item.id)) {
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

      if (!firstMetadataString(item.metadata, 'changeSummary')) {
        diagnostics.push({
          severity: 'error',
          code: 'MISSING_CHANGE_SUMMARY',
          target: item.id,
          message: `Changed model item "${item.id}" is missing metadata.changeSummary.`,
          nextAction: 'Add changeSummary in metadata { ... }.'
        });
      }
      if (!businessReason) {
        diagnostics.push({
          severity: 'error',
          code: 'MISSING_BUSINESS_REASON',
          target: item.id,
          message: `Changed model item "${item.id}" is missing metadata.businessReason.`,
          nextAction: 'Add businessReason (or "PENDING_USER_INPUT" with #needs-intent) in metadata { ... }.'
        });
      }

      const commitVals = metadataStrings(item.metadata, 'commit');
      const docVals = metadataStrings(item.metadata, 'document');
      if (commitVals.length === 0 && docVals.length === 0) {
        diagnostics.push({
          severity: 'error',
          code: 'MISSING_EVIDENCE_METADATA',
          target: item.id,
          message: `Changed model item "${item.id}" is missing metadata.commit or metadata.document evidence.`,
          nextAction: 'Add commit "<alias>@<short-sha>" or document "<path>@<short-sha256>" in metadata { ... }.'
        });
      } else {
        for (const commitVal of commitVals) {
          const parts = commitVal.split('@');
          const alias = parts[0]?.trim() ?? '';
          const sha = parts[1]?.trim() ?? '';
          if (parts.length !== 2 || !alias || !/^[0-9a-f]{4,64}$/i.test(sha)) {
            diagnostics.push({
              severity: 'error',
              code: 'INVALID_EVIDENCE_METADATA',
              target: item.id,
              message: `Model item "${item.id}" has invalid metadata.commit "${commitVal}"; expected "<alias>@<hex-sha>".`,
              nextAction: 'Use "<alias>@<hex-sha>" pointing to a commit in the planned range.'
            });
          } else if (verifyEvidence) {
            const diag = verifyEvidence({ kind: 'commit', repo: alias, sha });
            if (diag) {
              if (diag.code === 'MISSING_REPO_CHECKOUT' || diag.code === 'REPO_CHECKOUT_INACCESSIBLE') {
                diagnostics.push(diag);
              } else {
                diagnostics.push({
                  ...diag,
                  target: item.id,
                  message: `Model item "${item.id}": ${diag.message}`
                });
              }
            }
          }
        }
        for (const docVal of docVals) {
          const atIdx = docVal.lastIndexOf('@');
          const docPath = atIdx > 0 ? docVal.slice(0, atIdx).trim() : '';
          const sha256 = atIdx > 0 ? docVal.slice(atIdx + 1).trim() : '';
          if (atIdx <= 0 || !docPath || !/^[0-9a-f]{8,64}$/i.test(sha256)) {
            diagnostics.push({
              severity: 'error',
              code: 'INVALID_EVIDENCE_METADATA',
              target: item.id,
              message: `Model item "${item.id}" has invalid metadata.document "${docVal}"; expected "<path>@<hex-sha256>".`,
              nextAction: 'Use "<path>@<hex-sha256>" pointing to a planned document.'
            });
          } else if (verifyEvidence) {
            const diag = verifyEvidence({ kind: 'doc', path: docPath, sha256 });
            if (diag) {
              diagnostics.push({
                ...diag,
                target: item.id,
                message: `Model item "${item.id}": ${diag.message}`
              });
            }
          }
        }
      }
    }
  }

  // 4. Bootstrap coverage limits requirement (pure bootstrap or mixed runs)
  if (hasBootstrap && brief.coverage.limits.length === 0) {
    diagnostics.push({
      severity: 'error',
      code: 'MISSING_COVERAGE_LIMITS',
      message: 'Bootstrap change brief must declare at least one entry in coverage.limits.',
      nextAction: 'Document uninspected directories or depth limits in coverage.limits.'
    });
  }

  return diagnostics;
}
