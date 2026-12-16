import { z } from 'zod';

export const AliasSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]{0,63}$/, 'Alias must match ^[a-z0-9][a-z0-9._-]{0,63}$');

export const ComponentRuleSchema = z.object({
  pattern: z.string().min(1),
  components: z.array(z.string().min(1)).min(1)
});

export const RepoConfigEntrySchema = z.object({
  alias: AliasSchema,
  ref: z.string().min(1).default('HEAD'),
  componentRules: z.array(ComponentRuleSchema).default([])
});

export const DocAssociationSchema = z.object({
  path: z.string().min(1),
  repos: z.array(AliasSchema).default([]),
  modelIds: z.array(z.string().min(1)).default([])
});

export const ArchdiffConfigSchema = z.object({
  schemaVersion: z.literal(1),
  templateVersion: z.literal(1),
  projectName: z.string().min(1),
  repos: z.record(AliasSchema, RepoConfigEntrySchema).default({}),
  docs: z
    .object({
      dir: z.string().min(1).default('docs/context'),
      associations: z.record(z.string(), DocAssociationSchema).default({})
    })
    .default({ dir: 'docs/context', associations: {} })
});

export const LocalRepoLinkSchema = z.object({
  localPath: z.string().min(1),
  linkedAt: z.string().min(1)
});

export const LocalStateSchema = z.object({
  schemaVersion: z.literal(1),
  repos: z.record(AliasSchema, LocalRepoLinkSchema).default({})
});

export type ComponentRule = z.infer<typeof ComponentRuleSchema>;
export type RepoConfigEntry = z.infer<typeof RepoConfigEntrySchema>;
export type DocAssociation = z.infer<typeof DocAssociationSchema>;
export type ArchdiffConfig = z.infer<typeof ArchdiffConfigSchema>;
export type LocalRepoLink = z.infer<typeof LocalRepoLinkSchema>;
export type LocalState = z.infer<typeof LocalStateSchema>;
