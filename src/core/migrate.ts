import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT_CODES,
  IntentOverridesSchema,
  type ArchdiffConfig,
  type ComponentRule,
  type TrackingFile
} from '../schemas/index.js';
import { getMinimalTemplateDir, getPackageVersion, getSkillSourcePath } from './assets.js';
import { ArchdiffError } from './errors.js';
import { ensureModelCache } from './likec4.js';
import {
  atomicWriteJson,
  copyDirRecursive,
  workspacePaths,
  writeConfig,
  writeLocalState,
  writeTracking
} from './workspace.js';

interface LegacyTrackingJson {
  repoName?: string;
  localPath: string;
  branch?: string;
  lastSyncedSha: string;
  headSha?: string;
  lastSyncedAt: string;
  commitHistory?: Array<{
    sha: string;
    syncedAt: string;
    summary: string;
  }>;
}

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
  options: { destDir?: string; alias?: string } = {}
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

  const legacyTracking = JSON.parse(fs.readFileSync(legacyTrackingPath, 'utf-8')) as LegacyTrackingJson;
  const alias = options.alias?.trim() || 'llama-cpp';
  const destRoot = path.resolve(options.destDir ?? srcRoot);
  const inPlace = destRoot === srcRoot;

  if (!inPlace) {
    if (fs.existsSync(path.join(destRoot, 'archdiff.config.json'))) {
      throw new ArchdiffError(
        'MIGRATE_DEST_EXISTS',
        `Destination ${destRoot} already contains archdiff.config.json.`,
        EXIT_CODES.INVALID_INPUT,
        'Choose an empty destination directory.'
      );
    }
    fs.mkdirSync(destRoot, { recursive: true });
    copyDirRecursive(legacyModelDir, path.join(destRoot, 'model'));
    const legacyOverridesPath = path.join(srcRoot, 'intent-overrides.json');
    if (fs.existsSync(legacyOverridesPath)) {
      fs.copyFileSync(legacyOverridesPath, path.join(destRoot, 'intent-overrides.json'));
    }
  }

  const paths = workspacePaths(destRoot);
  fs.mkdirSync(paths.docsDir, { recursive: true });
  fs.mkdirSync(paths.reportsDir, { recursive: true });
  fs.mkdirSync(paths.runsDir, { recursive: true });
  fs.mkdirSync(paths.skillDir, { recursive: true });

  const templateDir = getMinimalTemplateDir();
  fs.copyFileSync(path.join(templateDir, 'AGENTS.md'), paths.agentsMd);
  fs.copyFileSync(getSkillSourcePath(), paths.skillFile);
  if (!fs.existsSync(path.join(destRoot, '.gitignore'))) {
    fs.copyFileSync(path.join(templateDir, 'gitignore.template'), path.join(destRoot, '.gitignore'));
  }

  const rules = extractLegacyComponentRules(path.join(srcRoot, 'scripts', 'sync-check.ts'));
  const resolvedLocalPath = path.resolve(srcRoot, legacyTracking.localPath);

  const config: ArchdiffConfig = {
    schemaVersion: 1,
    templateVersion: 1,
    projectName: legacyTracking.repoName || path.basename(destRoot),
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
  };
  writeConfig(destRoot, config);

  const tracking: TrackingFile = {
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
  };
  writeTracking(destRoot, tracking);

  writeLocalState(destRoot, {
    schemaVersion: 1,
    repos: {
      [alias]: {
        localPath: resolvedLocalPath,
        linkedAt: new Date().toISOString()
      }
    }
  });

  if (!fs.existsSync(paths.overrides)) {
    atomicWriteJson(paths.overrides, { version: 1, overrides: {} });
  }
  const overrides = IntentOverridesSchema.parse(
    JSON.parse(fs.readFileSync(paths.overrides, 'utf-8'))
  );

  if (!fs.existsSync(path.join(destRoot, 'package.json'))) {
    atomicWriteJson(path.join(destRoot, 'package.json'), {
      name: (legacyTracking.repoName || 'migrated-arch').toLowerCase().replace(/[^a-z0-9._-]+/g, '-'),
      version: '0.1.0',
      private: true,
      scripts: {
        c4ad: 'c4ad',
        status: 'c4ad status',
        ui: 'c4ad ui'
      },
      devDependencies: {
        'c4-archdiff': getPackageVersion()
      }
    });
  }

  try {
    execFileSync('git', ['-C', destRoot, 'rev-parse', '--is-inside-work-tree'], { stdio: 'ignore' });
  } catch {
    execFileSync('git', ['-C', destRoot, 'init'], { stdio: 'ignore' });
  }

  const modelCheck = ensureModelCache(destRoot);

  return {
    workspaceRoot: destRoot,
    alias,
    lastSyncedSha: legacyTracking.lastSyncedSha,
    historyCount: (legacyTracking.commitHistory ?? []).length,
    rulesCount: rules.length,
    overridesCount: Object.keys(overrides.overrides).length,
    localPath: resolvedLocalPath,
    modelValid: modelCheck.ok
  };
}
