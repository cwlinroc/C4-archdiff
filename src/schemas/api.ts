import { z } from 'zod';
import { AliasSchema, ArchdiffConfigSchema } from './config.js';
import { ChangeBriefSchema } from './report.js';
import { CheckDiagnosticSchema, RunPlanSchema, RunStateSchema } from './run.js';
import { IntentOverrideSchema, TrackingSchema } from './tracking.js';

export const CliJsonEnvelopeSchema = z.object({
  schemaVersion: z.literal(1),
  ok: z.boolean(),
  exitCode: z.number().int(),
  command: z.string().min(1),
  data: z.unknown().optional(),
  error: z
    .object({
      code: z.string(),
      message: z.string(),
      nextAction: z.string().optional()
    })
    .optional()
});

export const RepoStatusSummarySchema = z.object({
  alias: AliasSchema,
  linked: z.boolean(),
  localPath: z.string().nullable(),
  configuredRef: z.string(),
  lastSyncedSha: z.string().nullable(),
  lastSyncedAt: z.string().nullable(),
  state: z.enum([
    'unlinked',
    'bootstrap',
    'in-sync',
    'forward-diff',
    'blocked-missing-repo',
    'blocked-inaccessible-repo',
    'blocked-missing-base',
    'blocked-tracking-ahead',
    'blocked-diverged',
    'blocked-invalid-ref'
  ]),
  branch: z.string().nullable(),
  localHeadSha: z.string().nullable(),
  targetRef: z.string().nullable(),
  targetSha: z.string().nullable(),
  upstreamRef: z.string().nullable(),
  upstreamSha: z.string().nullable(),
  localHeadBehindUpstream: z.number().int().nonnegative(),
  dirtyFilesCount: z.number().int().nonnegative(),
  commitsBehind: z.number().int().nonnegative(),
  changedFilesCount: z.number().int().nonnegative(),
  unmappedFilesCount: z.number().int().nonnegative(),
  nextAction: z.string().nullable()
});

export const DocStatusSummarySchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'modified', 'removed', 'unchanged']),
  sha256: z.string().nullable(),
  previousSha256: z.string().nullable(),
  repos: z.array(AliasSchema),
  modelIds: z.array(z.string())
});

export const WorkspaceStatusSchema = z.object({
  workspaceRoot: z.string(),
  config: ArchdiffConfigSchema,
  tracking: TrackingSchema,
  repos: z.array(RepoStatusSummarySchema),
  docs: z.array(DocStatusSummarySchema),
  activeRun: z
    .object({
      plan: RunPlanSchema,
      state: RunStateSchema
    })
    .nullable(),
  hasPendingChanges: z.boolean()
});

export const ExplorerWorkspaceResponseSchema = z.object({
  status: WorkspaceStatusSchema,
  overrides: z.record(z.string(), IntentOverrideSchema),
  reports: z.array(ChangeBriefSchema),
  latestReport: ChangeBriefSchema.nullable(),
  modelStale: z.boolean(),
  modelDiagnostics: z.array(CheckDiagnosticSchema),
  modelRevision: z.string().optional()
});

export const SaveIntentRequestSchema = z.object({
  id: z.string().trim().min(1),
  businessReason: z.string().trim().min(1),
  updatedBy: z.string().trim().min(1).optional()
});

export const DeleteIntentRequestSchema = z.object({
  id: z.string().trim().min(1)
});

export const PlanRunRequestSchema = z
  .object({
    repos: z.array(AliasSchema).min(1).optional(),
    docsOnly: z.boolean().optional(),
    includeDocs: z.boolean().optional()
  })
  .strict();

export type CliJsonEnvelope = z.infer<typeof CliJsonEnvelopeSchema>;
export type RepoStatusSummary = z.infer<typeof RepoStatusSummarySchema>;
export type DocStatusSummary = z.infer<typeof DocStatusSummarySchema>;
export type WorkspaceStatus = z.infer<typeof WorkspaceStatusSchema>;
export type ExplorerWorkspaceResponse = z.infer<typeof ExplorerWorkspaceResponseSchema>;
export type SaveIntentRequest = z.infer<typeof SaveIntentRequestSchema>;
export type DeleteIntentRequest = z.infer<typeof DeleteIntentRequestSchema>;
export type PlanRunRequest = z.infer<typeof PlanRunRequestSchema>;
