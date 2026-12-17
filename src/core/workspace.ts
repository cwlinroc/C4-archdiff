import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  ArchdiffConfigSchema,
  EXIT_CODES,
  LocalStateSchema,
  TrackingSchema,
  type ArchdiffConfig,
  type LocalState,
  type TrackingFile
} from '../schemas/index.js';
import { getMinimalTemplateDir, getPackageVersion, getSkillSourcePath } from './assets.js';
import { ArchdiffError } from './errors.js';

export const CONFIG_FILENAME = 'archdiff.config.json';
export const TRACKING_FILENAME = 'tracking.json';
export const OVERRIDES_FILENAME = 'intent-overrides.json';
export const LOCAL_DIRNAME = '.archdiff';

export function sha256String(content: string | Buffer): string {
  return crypto.createHash('sha256').update(content).digest('hex');
}

export function sha256File(filePath: string): string {
  return sha256String(fs.readFileSync(filePath));
}

function collectFilesRecursive(dir: string, baseDir: string, acc: string[]): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(full, baseDir, acc);
    } else if (entry.isFile()) {
      acc.push(path.relative(baseDir, full).split(path.sep).join('/'));
    }
  }
}

export function computeModelDirHash(modelDir: string): string {
  if (!fs.existsSync(modelDir)) return '';
  const files: string[] = [];
  collectFilesRecursive(modelDir, modelDir, files);
  files.sort();
  const parts = files.map((rel) => {
    const buf = fs.readFileSync(path.join(modelDir, rel));
    return `${rel}:${buf.length}:${sha256String(buf)}`;
  });
  return sha256String(parts.join('\n'));
}

export function atomicWriteFile(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, content, 'utf-8');
  fs.renameSync(tmpPath, filePath);
}

export function atomicWriteJson(filePath: string, value: unknown): void {
  atomicWriteFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export function findWorkspaceRoot(startDir: string, explicitWorkspace?: string): string {
  if (explicitWorkspace) {
    const resolved = path.resolve(startDir, explicitWorkspace);
    if (!fs.existsSync(path.join(resolved, CONFIG_FILENAME))) {
      throw new ArchdiffError(
        'WORKSPACE_NOT_FOUND',
        `No ${CONFIG_FILENAME} found in ${resolved}.`,
        EXIT_CODES.INVALID_INPUT,
        `Run "c4ad init ${explicitWorkspace}" or pass a valid --workspace path.`
      );
    }
    return resolved;
  }

  let cur = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cur, CONFIG_FILENAME))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  throw new ArchdiffError(
    'WORKSPACE_NOT_FOUND',
    `Could not find ${CONFIG_FILENAME} in ${startDir} or any parent directory.`,
    EXIT_CODES.INVALID_INPUT,
    'Run "c4ad init <dir>" to create an architecture workspace or pass --workspace <path>.'
  );
}

export function workspacePaths(root: string) {
  const localDir = path.join(root, LOCAL_DIRNAME);
  return {
    root,
    config: path.join(root, CONFIG_FILENAME),
    tracking: path.join(root, TRACKING_FILENAME),
    overrides: path.join(root, OVERRIDES_FILENAME),
    modelDir: path.join(root, 'model'),
    docsDir: path.join(root, 'docs', 'context'),
    reportsDir: path.join(root, 'reports'),
    agentsMd: path.join(root, 'AGENTS.md'),
    skillDir: path.join(root, '.agents', 'skills', 'archdiff-sync'),
    skillFile: path.join(root, '.agents', 'skills', 'archdiff-sync', 'SKILL.md'),
    localDir,
    localState: path.join(localDir, 'local.json'),
    runsDir: path.join(localDir, 'runs'),
    modelCache: path.join(localDir, 'model-cache.json'),
    previousModelCache: path.join(localDir, 'previous-model-cache.json'),
    modelCacheMeta: path.join(localDir, 'model-cache.meta.json'),
    previewModelCache: path.join(localDir, 'preview-model-cache.json'),
    finishLock: path.join(localDir, 'finish.lock')
  };
}

export function readConfig(root: string): ArchdiffConfig {
  const filePath = workspacePaths(root).config;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
    return ArchdiffConfigSchema.parse(raw);
  } catch (err) {
    throw new ArchdiffError(
      'INVALID_CONFIG',
      `Failed to parse ${CONFIG_FILENAME}: ${err instanceof Error ? err.message : String(err)}`,
      EXIT_CODES.VALIDATION_FAILED,
      'Fix archdiff.config.json or run "c4ad doctor".'
    );
  }
}

export function writeConfig(root: string, config: ArchdiffConfig): void {
  const parsed = ArchdiffConfigSchema.parse(config);
  atomicWriteJson(workspacePaths(root).config, parsed);
}

export function readLocalState(root: string): LocalState {
  const filePath = workspacePaths(root).localState;
  if (!fs.existsSync(filePath)) {
    return { schemaVersion: 1, repos: {} };
  }
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
    return LocalStateSchema.parse(raw);
  } catch (err) {
    throw new ArchdiffError(
      'INVALID_LOCAL_STATE',
      `Failed to parse .archdiff/local.json: ${err instanceof Error ? err.message : String(err)}`,
      EXIT_CODES.VALIDATION_FAILED,
      'Relink repositories with "c4ad repo relink <alias> <path>".'
    );
  }
}

export function writeLocalState(root: string, localState: LocalState): void {
  const parsed = LocalStateSchema.parse(localState);
  atomicWriteJson(workspacePaths(root).localState, parsed);
}

export function readTracking(root: string): TrackingFile {
  const filePath = workspacePaths(root).tracking;
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
    return TrackingSchema.parse(raw);
  } catch (err) {
    throw new ArchdiffError(
      'INVALID_TRACKING',
      `Failed to parse ${TRACKING_FILENAME}: ${err instanceof Error ? err.message : String(err)}`,
      EXIT_CODES.VALIDATION_FAILED,
      'Restore tracking.json or run "c4ad doctor".'
    );
  }
}

export function writeTracking(root: string, tracking: TrackingFile): void {
  const parsed = TrackingSchema.parse(tracking);
  atomicWriteJson(workspacePaths(root).tracking, parsed);
}

export function copyDirRecursive(srcDir: string, destDir: string): void {
  fs.mkdirSync(destDir, { recursive: true });
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const src = path.join(srcDir, entry.name);
    const dest = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      copyDirRecursive(src, dest);
    } else {
      fs.copyFileSync(src, dest);
    }
  }
}

export interface InitWorkspaceResult {
  workspaceRoot: string;
  projectName: string;
  dryRun: boolean;
  plannedFiles: string[];
  gitInitialized: boolean;
}

export function initWorkspace(
  targetDir: string,
  options: { name?: string; dryRun?: boolean } = {}
): InitWorkspaceResult {
  const workspaceRoot = path.resolve(targetDir);
  const projectName = options.name?.trim() || path.basename(workspaceRoot) || 'architecture-workspace';
  const dryRun = Boolean(options.dryRun);
  const paths = workspacePaths(workspaceRoot);

  const expectedFiles = [
    CONFIG_FILENAME,
    TRACKING_FILENAME,
    OVERRIDES_FILENAME,
    'AGENTS.md',
    '.gitignore',
    'package.json',
    '.agents/skills/archdiff-sync/SKILL.md',
    'model/spec.c4',
    'model/system.c4',
    'model/views.c4'
  ];

  const conflicts = expectedFiles.filter((rel) => fs.existsSync(path.join(workspaceRoot, rel)));
  if (conflicts.length > 0) {
    throw new ArchdiffError(
      'INIT_CONFLICT',
      `Refusing to overwrite existing workspace files in ${workspaceRoot}: ${conflicts.join(', ')}`,
      EXIT_CODES.INVALID_INPUT,
      'Choose a fresh directory or remove conflicting files before running "c4ad init".'
    );
  }

  const isInsideGitRepo = (() => {
    try {
      if (!fs.existsSync(workspaceRoot)) return false;
      execFileSync('git', ['-C', workspaceRoot, 'rev-parse', '--is-inside-work-tree'], {
        stdio: 'ignore'
      });
      return true;
    } catch {
      return false;
    }
  })();

  if (dryRun) {
    return {
      workspaceRoot,
      projectName,
      dryRun: true,
      plannedFiles: expectedFiles,
      gitInitialized: !isInsideGitRepo
    };
  }

  fs.mkdirSync(workspaceRoot, { recursive: true });
  fs.mkdirSync(paths.docsDir, { recursive: true });
  fs.mkdirSync(paths.reportsDir, { recursive: true });
  fs.mkdirSync(paths.runsDir, { recursive: true });
  fs.mkdirSync(paths.skillDir, { recursive: true });

  const templateDir = getMinimalTemplateDir();
  copyDirRecursive(path.join(templateDir, 'model'), paths.modelDir);
  fs.copyFileSync(path.join(templateDir, 'AGENTS.md'), paths.agentsMd);
  fs.copyFileSync(path.join(templateDir, 'gitignore.template'), path.join(workspaceRoot, '.gitignore'));
  fs.copyFileSync(getSkillSourcePath(), paths.skillFile);

  const now = new Date().toISOString();
  const config: ArchdiffConfig = {
    schemaVersion: 1,
    templateVersion: 1,
    projectName,
    repos: {},
    docs: {
      dir: 'docs/context',
      associations: {}
    }
  };
  writeConfig(workspaceRoot, config);

  const tracking: TrackingFile = {
    schemaVersion: 1,
    updatedAt: now,
    repos: {},
    docs: {},
    runs: []
  };
  writeTracking(workspaceRoot, tracking);

  atomicWriteJson(paths.overrides, {
    version: 1,
    overrides: {}
  });

  writeLocalState(workspaceRoot, {
    schemaVersion: 1,
    repos: {}
  });

  const pkgJson = {
    name: projectName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'),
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
  };
  atomicWriteJson(path.join(workspaceRoot, 'package.json'), pkgJson);

  let gitInitialized = false;
  if (!isInsideGitRepo) {
    execFileSync('git', ['-C', workspaceRoot, 'init'], { stdio: 'ignore' });
    gitInitialized = true;
  }

  return {
    workspaceRoot,
    projectName,
    dryRun: false,
    plannedFiles: expectedFiles,
    gitInitialized
  };
}
