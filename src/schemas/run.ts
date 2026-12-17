import { z } from 'zod';
import { AliasSchema } from './config.js';

export const PlannedCommitSchema = z.object({
  sha: z.string().min(1),
  shortSha: z.string().min(1),
  subject: z.string(),
  authorDate: z.string().optional()
});

export const PlannedChangedFileSchema = z.object({
  status: z.string().min(1),
  path: z.string().min(1),
  previousPath: z.string().min(1).optional(),
  components: z.array(z.string())
});

export const PlannedRepoInputSchema = z.object({
  alias: AliasSchema,
  mode: z.enum(['bootstrap', 'forward-diff']),
  configuredRef: z.string().min(1),
  branch: z.string().min(1),
  fromSha: z.string().nullable(),
  toSha: z.string().min(1),
  localHeadSha: z.string().min(1),
  upstreamRef: z.string().nullable(),
  upstreamSha: z.string().nullable(),
  localHeadBehindUpstream: z.number().int().nonnegative(),
  commits: z.array(PlannedCommitSchema).default([]),
  changedFiles: z.array(PlannedChangedFileSchema).default([]),
  unmappedFiles: z.array(z.string()).default([]),
  diffStat: z.string().default('')
});

export const PlannedDocInputSchema = z.object({
  path: z.string().min(1),
  status: z.enum(['added', 'modified', 'removed']),
  sha256: z.string().nullable(),
  previousSha256: z.string().nullable(),
  snapshotPath: z.string().nullable(),
  repos: z.array(AliasSchema).default([]),
  modelIds: z.array(z.string()).default([])
});

export const RunPlanSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  createdAt: z.string().min(1),
  kind: z.enum(['bootstrap', 'diff', 'docs-only']),
  repos: z.array(PlannedRepoInputSchema),
  docs: z.array(PlannedDocInputSchema),
  hashes: z.object({
    configHash: z.string().min(1),
    trackingHash: z.string().min(1),
    overridesHash: z.string().min(1),
    startingModelHash: z.string().min(1)
  }),
  draftReportPath: z.string().min(1),
  startingModelPath: z.string().min(1),
  prompt: z.string().min(1)
});

export const CheckDiagnosticSchema = z.object({
  severity: z.enum(['error', 'warning']),
  code: z.string().min(1),
  message: z.string().min(1),
  target: z.string().optional(),
  nextAction: z.string().optional()
});

export const RunStateSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  status: z.enum(['planned', 'checked', 'finished']),
  updatedAt: z.string().min(1),
  checkedAt: z.string().nullable().default(null),
  finishedAt: z.string().nullable().default(null),
  hashes: z
    .object({
      planHash: z.string().min(1).optional(),
      startingModelHash: z.string().min(1).optional(),
      modelHash: z.string().min(1),
      reportHash: z.string().min(1),
      stagedExportHash: z.string().min(1)
    })
    .nullable()
    .default(null),
  diagnostics: z.array(CheckDiagnosticSchema).default([])
});

export type PlannedCommit = z.infer<typeof PlannedCommitSchema>;
export type PlannedChangedFile = z.infer<typeof PlannedChangedFileSchema>;
export type PlannedRepoInput = z.infer<typeof PlannedRepoInputSchema>;
export type PlannedDocInput = z.infer<typeof PlannedDocInputSchema>;
export type RunPlan = z.infer<typeof RunPlanSchema>;
export type CheckDiagnostic = z.infer<typeof CheckDiagnosticSchema>;
export type RunState = z.infer<typeof RunStateSchema>;
