import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import {
  AliasSchema,
  ArchdiffConfigSchema,
  EXIT_CODES,
  IntentOverridesSchema,
  LocalStateSchema,
  TrackingSchema,
  type ArchdiffConfig,
  type ComponentRule,
  type LocalState,
  type TrackingFile
} from '../schemas/index.js';
import { getMinimalTemplateDir, getPackageVersion, getSkillSourcePath } from './assets.js';
import { ArchdiffError } from './errors.js';
import { exportModelJson, validateModel } from './likec4.js';
import {
  atomicWriteFile,
  atomicWriteJson,
  copyDirRecursive,
  workspacePaths,
  writeConfig,
  writeLocalState,
  writeTracking
} from './workspace.js';

const LegacyTrackingSchema = z.object({
  repoName: z.string().optional(),
  localPath: z.string().min(1),
  branch: z.string().optional(),
  lastSyncedSha: z.string().min(1),
  headSha: z.string().optional(),
  lastSyncedAt: z.string().min(1),
  commitHistory: z
    .array(
      z.object({
        sha: z.string().min(1),
        syncedAt: z.string().min(1),
        summary: z.string()
      })
    )
    .optional()
});

export function extractLegacyComponentRules(syncCheckPath: string): ComponentRule[] {
  if (!fs.existsSync(syncCheckPath)) return [];
  const source = fs.readFileSync(syncCheckPath, 'utf-8');
  const rules: ComponentRule[] = [];
  const lineRegex = /\{\s*pattern:\s*\/(.+?)\/([a-z]*)\s*,\s*components:\s*\[([^\]]+)\]\s*\}/g;
  let match: RegExpExecArray | null;
  while ((match = lineRegex.exec(source)) !== null) {
    const pattern = match[1];
    const compsRaw = match[3];
    const components = Array.from(compsRaw.matchAll(/['"]([^'"]+)['"]/g)).map((m) => m[1]);
    if (pattern && components.length > 0) {
      rules.push({ pattern, components });
    }
  }
  return rules;
}

function mergeAgentsMd(existingContent: string | null, templateContent: string): string {
  if (existingContent === null) return templateContent;
  if (existingContent.includes('archdiff-sync')) return existingContent;
  const separator = existingContent.endsWith('\n') ? '\n' : '\n\n';
  return `${existingContent}${separator}<!-- c4-archdiff:workspace-rules -->\n${templateContent}`;
}

function mergeGitignore(existingContent: string | null, templateContent: string): string {
  if (existingContent === null) return templateContent;
  const lines = existingContent.split(/\r?\n/);
  const trimmedLines = lines.map((l) => l.trim());
  const toAppend: string[] = [];

  if (!trimmedLines.some((l) => /^\/?\.archdiff\/?$/.test(l))) {
    toAppend.push('.archdiff/');
  }
  if (!trimmedLines.some((l) => /^\/?node_modules\/?$/.test(l))) {
    toAppend.push('node_modules/');
  }
  if (toAppend.length === 0) return existingContent;

  const base = existingContent.endsWith('\n') ? existingContent : `${existingContent}\n`;
  return `${base}${toAppend.join('\n')}\n`;
}

function mergePackageJson(existingPkg: Record<string, unknown> | null, projectName: string): Record<string, unknown> {
  const pkgVersion = getPackageVersion();
  if (!existingPkg) {
    return {
      name: projectName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'),
      version: '0.1.0',
      private: true,
      scripts: {
        c4ad: 'c4ad',
        status: 'c4ad status',
        ui: 'c4ad ui'
      },
      devDependencies: {
        'c4-archdiff': pkgVersion
      }
    };
  }

  const existingScripts =
    typeof existingPkg.scripts === 'object' && existingPkg.scripts !== null && !Array.isArray(existingPkg.scripts)
      ? ({ ...(existingPkg.scripts as Record<string, unknown>) })
      : {};
  if (!('c4ad' in existingScripts)) existingScripts.c4ad = 'c4ad';
  if (!('status' in existingScripts)) existingScripts.status = 'c4ad status';
  if (!('ui' in existingScripts)) existingScripts.ui = 'c4ad ui';

  const existingDeps =
    typeof existingPkg.dependencies === 'object' &&
    existingPkg.dependencies !== null &&
    !Array.isArray(existingPkg.dependencies)
      ? (existingPkg.dependencies as Record<string, unknown>)
      : {};
  const existingDevDeps =
    typeof existingPkg.devDependencies === 'object' &&
    existingPkg.devDependencies !== null &&
    !Array.isArray(existingPkg.devDependencies)
      ? ({ ...(existingPkg.devDependencies as Record<string, unknown>) })
      : {};

  if (!('c4-archdiff' in existingDeps) && !('c4-archdiff' in existingDevDeps)) {
    existingDevDeps['c4-archdiff'] = pkgVersion;
  }

  return {
    ...existingPkg,
    scripts: existingScripts,
    devDependencies: existingDevDeps
  };
}

export interface MigrateLegacyResult {
  workspaceRoot: string;
  alias: string;
  lastSyncedSha: string;
  historyCount: number;
  rulesCount: number;
  overridesCount: number;
  localPath: string;
  modelValid: boolean;
}

export function migrateLegacyWorkspace(
  sourceDir: string,
  options: { destDir?: string; alias?: string; inPlace?: boolean } = {}
): MigrateLegacyResult {
  const srcRoot = path.resolve(sourceDir);
  const legacyTrackingPath = path.join(srcRoot, 'tracking.json');
  const legacyModelDir = path.join(srcRoot, 'model');
  if (!fs.existsSync(legacyTrackingPath) || !fs.existsSync(legacyModelDir)) {
    throw new ArchdiffError(
      'INVALID_LEGACY_WORKSPACE',
      `Source directory ${srcRoot} is missing tracking.json or model/.`,
      EXIT_CODES.INVALID_INPUT,
      'Point to a valid information-diff-explorer directory.'
    );
  }

  if (!options.destDir && !options.inPlace) {
    throw new ArchdiffError(
      'MIGRATE_TARGET_REQUIRED',
      'Specify --dest <dir> to migrate into a new directory, or --in-place to convert the source directory.',
      EXIT_CODES.INVALID_INPUT,
      'Pass --dest <new-dir> (recommended) or --in-place.'
    );
  }

  const destRoot = options.destDir ? path.resolve(options.destDir) : srcRoot;
  if (options.inPlace && options.destDir && destRoot !== srcRoot) {
    throw new ArchdiffError(
      'MIGRATE_CONFLICTING_OPTIONS',
      'Cannot combine --in-place with a different --dest directory.',
      EXIT_CODES.INVALID_INPUT
    );
  }

  const inPlace = destRoot === srcRoot;
  if (!options.inPlace && inPlace) {
    throw new ArchdiffError(
      'MIGRATE_IN_PLACE_REQUIRED',
      'Refusing to migrate source directory in place without --in-place.',
      EXIT_CODES.INVALID_INPUT,
      'Pass --in-place or choose a separate --dest directory.'
    );
  }

  const alias = AliasSchema.parse(options.alias?.trim() || 'llama-cpp');

  if (!inPlace && fs.existsSync(destRoot)) {
    const stat = fs.statSync(destRoot);
    if (!stat.isDirectory() || fs.readdirSync(destRoot).length > 0) {
      throw new ArchdiffError(
        'MIGRATE_DEST_EXISTS',
        `Destination ${destRoot} already exists and is not empty.`,
        EXIT_CODES.INVALID_INPUT,
        'Choose a fresh empty destination directory.'
      );
    }
  }

  // Validate all inputs before writing any files
  const legacyTracking = LegacyTrackingSchema.parse(
    JSON.parse(fs.readFileSync(legacyTrackingPath, 'utf-8')) as unknown
  );

  const legacyOverridesPath = path.join(srcRoot, 'intent-overrides.json');
  const parsedOverrides = fs.existsSync(legacyOverridesPath)
    ? IntentOverridesSchema.parse(JSON.parse(fs.readFileSync(legacyOverridesPath, 'utf-8')) as unknown)
    : { version: 1, overrides: {} };

  const existingPkgPath = path.join(srcRoot, 'package.json');
  let existingPkg: Record<string, unknown> | null = null;
  if (inPlace && fs.existsSync(existingPkgPath)) {
    try {
      const parsedPkg = JSON.parse(fs.readFileSync(existingPkgPath, 'utf-8')) as unknown;
      if (typeof parsedPkg !== 'object' || parsedPkg === null || Array.isArray(parsedPkg)) {
        throw new Error('package.json must be a JSON object');
      }
      existingPkg = parsedPkg as Record<string, unknown>;
    } catch (err) {
      throw new ArchdiffError(
        'INVALID_PACKAGE_JSON',
        `Failed to parse existing package.json: ${err instanceof Error ? err.message : String(err)}`,
        EXIT_CODES.VALIDATION_FAILED,
        'Fix package.json syntax before migrating.'
      );
    }
  }

  const rules = extractLegacyComponentRules(path.join(srcRoot, 'scripts', 'sync-check.ts'));
  const resolvedLocalPath = path.resolve(srcRoot, legacyTracking.localPath);
  const projectName = legacyTracking.repoName || path.basename(destRoot);

  const config: ArchdiffConfig = ArchdiffConfigSchema.parse({
    schemaVersion: 1,
    templateVersion: 1,
    projectName,
    repos: {
      [alias]: {
        alias,
        ref: 'HEAD',
        componentRules: rules
      }
    },
    docs: {
      dir: 'docs/context',
      associations: {}
    }
  });

  const tracking: TrackingFile = TrackingSchema.parse({
    schemaVersion: 1,
    updatedAt: legacyTracking.lastSyncedAt || new Date().toISOString(),
    repos: {
      [alias]: {
        lastSyncedSha: legacyTracking.lastSyncedSha,
        lastSyncedAt: legacyTracking.lastSyncedAt,
        lastSyncedRef: 'HEAD',
        legacyHistory: legacyTracking.commitHistory ?? []
      }
    },
    docs: {},
    runs: []
  });

  const localState: LocalState = LocalStateSchema.parse({
    schemaVersion: 1,
    repos: {
      [alias]: {
        localPath: resolvedLocalPath,
        linkedAt: new Date().toISOString()
      }
    }
  });

  // Validate and export LikeC4 model into a temporary staging file before touching target files
  const tempStageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c4ad-migrate-model-'));
  const stagedModelCachePath = path.join(tempStageDir, 'model-cache.json');
  try {
    const val = validateModel(legacyModelDir);
    if (!val.ok) {
      throw new ArchdiffError(
        'LEGACY_MODEL_INVALID',
        `Legacy model validation failed:\n${val.error}`,
        EXIT_CODES.VALIDATION_FAILED,
        'Fix LikeC4 errors in model/*.c4 before migrating.'
      );
    }
    const exp = exportModelJson(legacyModelDir, stagedModelCachePath);
    if (!exp.ok) {
      throw new ArchdiffError(
        'LEGACY_MODEL_INVALID',
        `Legacy model export failed:\n${exp.error}`,
        EXIT_CODES.VALIDATION_FAILED,
        'Fix LikeC4 export errors in model/*.c4 before migrating.'
      );
    }

    const templateDir = getMinimalTemplateDir();
    const templateAgents = fs.readFileSync(path.join(templateDir, 'AGENTS.md'), 'utf-8');
    const templateGitignore = fs.readFileSync(path.join(templateDir, 'gitignore.template'), 'utf-8');
    const skillContent = fs.readFileSync(getSkillSourcePath(), 'utf-8');
    const stagedModelCacheContent = fs.readFileSync(stagedModelCachePath, 'utf-8');

    const populateTarget = (targetDir: string, existingAgents: string | null, existingGitignore: string | null) => {
      const paths = workspacePaths(targetDir);
      fs.mkdirSync(paths.docsDir, { recursive: true });
      fs.mkdirSync(paths.reportsDir, { recursive: true });
      fs.mkdirSync(paths.runsDir, { recursive: true });
      fs.mkdirSync(paths.skillDir, { recursive: true });
      fs.mkdirSync(paths.localDir, { recursive: true });

      atomicWriteFile(paths.agentsMd, mergeAgentsMd(existingAgents, templateAgents));
      atomicWriteFile(paths.skillFile, skillContent);
      atomicWriteFile(path.join(targetDir, '.gitignore'), mergeGitignore(existingGitignore, templateGitignore));

      writeConfig(targetDir, config);
      writeTracking(targetDir, tracking);
      writeLocalState(targetDir, localState);

      if (!fs.existsSync(paths.overrides)) {
        atomicWriteJson(paths.overrides, parsedOverrides);
      }

      atomicWriteFile(paths.modelCache, stagedModelCacheContent);
      atomicWriteJson(path.join(targetDir, 'package.json'), mergePackageJson(existingPkg, projectName));

      try {
        execFileSync('git', ['-C', targetDir, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
      } catch {
        execFileSync('git', ['-C', targetDir, 'init'], { stdio: 'ignore' });
      }
    };

    if (inPlace) {
      const existingAgentsPath = path.join(destRoot, 'AGENTS.md');
      const existingGitignorePath = path.join(destRoot, '.gitignore');
      const existingAgents = fs.existsSync(existingAgentsPath) ? fs.readFileSync(existingAgentsPath, 'utf-8') : null;
      const existingGitignore = fs.existsSync(existingGitignorePath)
        ? fs.readFileSync(existingGitignorePath, 'utf-8')
        : null;
      populateTarget(destRoot, existingAgents, existingGitignore);
    } else {
      fs.mkdirSync(path.dirname(destRoot), { recursive: true });
      const stagingDir = `${destRoot}.migrating-${process.pid}-${Date.now()}`;
      try {
        fs.mkdirSync(stagingDir, { recursive: true });
        copyDirRecursive(legacyModelDir, path.join(stagingDir, 'model'));
        if (fs.existsSync(legacyOverridesPath)) {
          fs.copyFileSync(legacyOverridesPath, path.join(stagingDir, 'intent-overrides.json'));
        }
        populateTarget(stagingDir, null, null);
        if (fs.existsSync(destRoot)) {
          fs.rmdirSync(destRoot);
        }
        fs.renameSync(stagingDir, destRoot);
      } catch (err) {
        fs.rmSync(stagingDir, { recursive: true, force: true });
        throw err;
      }
    }

    return {
      workspaceRoot: destRoot,
      alias,
      lastSyncedSha: legacyTracking.lastSyncedSha,
      historyCount: (legacyTracking.commitHistory ?? []).length,
      rulesCount: rules.length,
      overridesCount: Object.keys(parsedOverrides.overrides).length,
      localPath: resolvedLocalPath,
      modelValid: true
    };
  } finally {
    fs.rmSync(tempStageDir, { recursive: true, force: true });
  }
}
