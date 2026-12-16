import { z } from 'zod';
import { AliasSchema } from './config.js';

export const CommitEvidenceSchema = z.object({
  kind: z.literal('commit'),
  repo: AliasSchema,
  sha: z.string().regex(/^[0-9a-f]{4,64}$/i, 'Expected hexadecimal commit SHA'),
  note: z.string().optional()
});

export const FileEvidenceSchema = z.object({
  kind: z.literal('file'),
  repo: AliasSchema,
  sha: z.string().regex(/^[0-9a-f]{4,64}$/i, 'Expected hexadecimal commit SHA'),
  path: z.string().min(1),
  lines: z.string().optional(),
  note: z.string().optional()
});

export const DocEvidenceSchema = z.object({
  kind: z.literal('doc'),
  path: z.string().min(1),
  sha256: z.string().regex(/^[0-9a-f]{8,64}$/i, 'Expected hexadecimal SHA-256'),
  note: z.string().optional()
});

export const EvidenceRefSchema = z.discriminatedUnion('kind', [
  CommitEvidenceSchema,
  FileEvidenceSchema,
  DocEvidenceSchema
]);

export const InputOutcomeSchema = z.object({
  inputType: z.enum(['repo', 'doc']),
  id: z.string().min(1),
  status: z.enum(['updated', 'no-architecture-impact', 'blocked']),
  reason: z.string().min(1),
  evidence: z.array(EvidenceRefSchema).default([])
});

export const FindingSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  kind: z.enum([
    'architecture-overview',
    'behavior-change',
    'interface-change',
    'rationale-update',
    'removal',
    'no-impact'
  ]),
  observedFacts: z.array(z.string().min(1)).min(1),
  inferredImpact: z.array(z.string().min(1)).default([]),
  openQuestions: z.array(z.string().min(1)).default([]),
  affectedModelIds: z.array(z.string().min(1)).default([]),
  removedModelIds: z.array(z.string().min(1)).default([]),
  evidence: z.array(EvidenceRefSchema).min(1),
  inspectTargets: z.array(z.string().min(1)).default([])
});

export const SuggestedMappingSchema = z.object({
  alias: AliasSchema,
  pattern: z.string().min(1),
  components: z.array(z.string().min(1)).min(1),
  reason: z.string().min(1)
});

export const ChangeBriefSchema = z.object({
  schemaVersion: z.literal(1),
  runId: z.string().min(1),
  generatedAt: z.string().min(1),
  kind: z.enum(['bootstrap', 'diff', 'docs-only']),
  headline: z.string().min(1),
  summary: z.string().min(1),
  inputOutcomes: z.array(InputOutcomeSchema).min(1),
  findings: z.array(FindingSchema).default([]),
  changedModelIds: z.object({
    added: z.array(z.string()).default([]),
    modified: z.array(z.string()).default([]),
    removed: z.array(z.string()).default([])
  }),
  suggestedMappings: z.array(SuggestedMappingSchema).default([]),
  coverage: z.object({
    reviewedPaths: z.array(z.string()).default([]),
    limits: z.array(z.string()).default([])
  }),
  unknowns: z.array(z.string()).default([]),
  blockers: z.array(z.string()).default([])
});

export type CommitEvidence = z.infer<typeof CommitEvidenceSchema>;
export type FileEvidence = z.infer<typeof FileEvidenceSchema>;
export type DocEvidence = z.infer<typeof DocEvidenceSchema>;
export type EvidenceRef = z.infer<typeof EvidenceRefSchema>;
export type InputOutcome = z.infer<typeof InputOutcomeSchema>;
export type Finding = z.infer<typeof FindingSchema>;
export type SuggestedMapping = z.infer<typeof SuggestedMappingSchema>;
export type ChangeBrief = z.infer<typeof ChangeBriefSchema>;
