import { z } from 'zod';
import { AliasSchema } from './config.js';

export const LegacyCommitHistoryItemSchema = z.object({
  sha: z.string().min(1),
  syncedAt: z.string().min(1),
  summary: z.string()
});

export const RepoTrackingEntrySchema = z.object({
  lastSyncedSha: z.string().min(1).nullable(),
  lastSyncedAt: z.string().min(1).nullable(),
  lastSyncedRef: z.string().min(1).nullable().optional(),
  legacyHistory: z.array(LegacyCommitHistoryItemSchema).optional()
});

export const DocTrackingEntrySchema = z.object({
  sha256: z.string().min(1),
  lastSyncedAt: z.string().min(1)
});

export const RunHistoryEntrySchema = z.object({
  runId: z.string().min(1),
  finishedAt: z.string().min(1),
  kind: z.enum(['bootstrap', 'diff', 'docs-only']),
  headline: z.string().min(1),
  reportPath: z.string().min(1),
  // Older workspaces only recorded these in ignored local state.
  modelDirHash: z.string().length(64).optional(),
  exportSha256: z.string().length(64).optional(),
  repoRanges: z.record(
    AliasSchema,
    z.object({
      fromSha: z.string().nullable(),
      toSha: z.string()
    })
  ),
  docPaths: z.array(z.string())
});

export const TrackingSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string().min(1),
  repos: z.record(AliasSchema, RepoTrackingEntrySchema).default({}),
  docs: z.record(z.string(), DocTrackingEntrySchema).default({}),
  runs: z.array(RunHistoryEntrySchema).default([])
});

export const IntentOverrideSchema = z.object({
  businessReason: z.string().min(1),
  updatedAt: z.string().min(1),
  updatedBy: z.string().min(1)
});

export const IntentOverridesSchema = z.object({
  version: z.number().int().positive().default(1),
  overrides: z.record(z.string(), IntentOverrideSchema).default({})
});

export type LegacyCommitHistoryItem = z.infer<typeof LegacyCommitHistoryItemSchema>;
export type RepoTrackingEntry = z.infer<typeof RepoTrackingEntrySchema>;
export type DocTrackingEntry = z.infer<typeof DocTrackingEntrySchema>;
export type RunHistoryEntry = z.infer<typeof RunHistoryEntrySchema>;
export type TrackingFile = z.infer<typeof TrackingSchema>;
export type IntentOverride = z.infer<typeof IntentOverrideSchema>;
export type IntentOverridesFile = z.infer<typeof IntentOverridesSchema>;
