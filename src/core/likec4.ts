import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { EXIT_CODES } from '../schemas/index.js';
import { PACKAGE_ROOT } from './assets.js';
import { ArchdiffError } from './errors.js';
import { atomicWriteFile, atomicWriteJson, computeModelDirHash, readTracking, sha256File, sha256String, workspacePaths } from './workspace.js';

const require = createRequire(import.meta.url);

export function resolveLikec4Bin(): { cmd: string; baseArgs: string[] } {
  try {
    const pkgJsonPath = require.resolve('likec4/package.json');
    const pkgDir = path.dirname(pkgJsonPath);
    const pkg = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf-8')) as {
      bin?: string | Record<string, string>;
    };
    const binRel = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.likec4;
    if (binRel) {
      const binFull = path.resolve(pkgDir, binRel);
      if (fs.existsSync(binFull)) {
        return { cmd: process.execPath, baseArgs: [binFull] };
      }
    }
  } catch {
    // Fallback to local node_modules/.bin/likec4
  }

  const localBin = path.join(PACKAGE_ROOT, 'node_modules', '.bin', 'likec4');
  if (fs.existsSync(localBin)) {
    return { cmd: localBin, baseArgs: [] };
  }

  throw new ArchdiffError(
    'LIKEC4_NOT_FOUND',
    'Could not locate the installed likec4@1.61.1 binary.',
    EXIT_CODES.INTERNAL_ERROR,
    'Reinstall c4-archdiff dependencies so likec4 is present.'
  );
}

export function validateModel(modelDir: string): { ok: true; output: string } | { ok: false; error: string } {
  if (!fs.existsSync(modelDir)) {
    return { ok: false, error: `Model directory not found: ${modelDir}` };
  }
  const { cmd, baseArgs } = resolveLikec4Bin();
  try {
    const out = execFileSync(cmd, [...baseArgs, 'validate', modelDir], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { ok: true, output: out.trim() };
  } catch (err: unknown) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    const detail = [execErr.stdout, execErr.stderr, execErr.message].filter(Boolean).join('\n').trim();
    return { ok: false, error: detail || 'LikeC4 validation failed' };
  }
}

export function exportModelJson(
  modelDir: string,
  outFile: string
): { ok: true; sha256: string } | { ok: false; error: string } {
  if (!fs.existsSync(modelDir)) {
    return { ok: false, error: `Model directory not found: ${modelDir}` };
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  const { cmd, baseArgs } = resolveLikec4Bin();
  try {
    execFileSync(cmd, [...baseArgs, 'export', 'json', '--pretty', '-o', outFile, modelDir], {
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { ok: true, sha256: sha256File(outFile) };
  } catch (err: unknown) {
    const execErr = err as { stdout?: string; stderr?: string; message?: string };
    const detail = [execErr.stdout, execErr.stderr, execErr.message].filter(Boolean).join('\n').trim();
    return { ok: false, error: detail || 'LikeC4 JSON export failed' };
  }
}

export interface PublishedModelMeta {
  runId: string | null;
  modelDirHash: string;
  exportSha256: string;
}

export function readPublishedModelCache(workspaceRoot: string): unknown | null {
  const paths = workspacePaths(workspaceRoot);
  if (!fs.existsSync(paths.modelCache)) return null;
  try {
    return JSON.parse(fs.readFileSync(paths.modelCache, 'utf-8')) as unknown;
  } catch {
    return null;
  }
}

export function readPublishedModelMeta(workspaceRoot: string): PublishedModelMeta | null {
  const paths = workspacePaths(workspaceRoot);
  if (!fs.existsSync(paths.modelCacheMeta)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(paths.modelCacheMeta, 'utf-8')) as Partial<PublishedModelMeta>;
    if (typeof raw.modelDirHash !== 'string' || typeof raw.exportSha256 !== 'string') return null;
    return {
      runId: typeof raw.runId === 'string' ? raw.runId : null,
      modelDirHash: raw.modelDirHash,
      exportSha256: raw.exportSha256
    };
  } catch {
    return null;
  }
}

export function writePublishedModelCache(
  workspaceRoot: string,
  rawJson: string,
  meta: PublishedModelMeta
): void {
  const paths = workspacePaths(workspaceRoot);
  fs.mkdirSync(paths.localDir, { recursive: true });
  atomicWriteFile(paths.modelCache, rawJson);
  atomicWriteJson(paths.modelCacheMeta, meta);
}

export function exportWorkingModelPreview(workspaceRoot: string): {
  ok: boolean;
  model: unknown | null;
  rawJson?: string;
  exportSha256?: string;
  modelDirHash: string;
  error?: string;
} {
  const paths = workspacePaths(workspaceRoot);
  const modelDirHash = computeModelDirHash(paths.modelDir);
  const tmpExport = path.join(paths.localDir, `model-preview-${process.pid}-${Date.now()}.json`);
  const val = validateModel(paths.modelDir);
  if (!val.ok) {
    return { ok: false, model: null, modelDirHash, error: val.error };
  }

  const exp = exportModelJson(paths.modelDir, tmpExport);
  if (!exp.ok) {
    if (fs.existsSync(tmpExport)) fs.rmSync(tmpExport, { force: true });
    return { ok: false, model: null, modelDirHash, error: exp.error };
  }

  try {
    const rawJson = fs.readFileSync(tmpExport, 'utf-8');
    fs.mkdirSync(paths.localDir, { recursive: true });
    fs.renameSync(tmpExport, paths.previewModelCache);
    const model = JSON.parse(rawJson) as unknown;
    return {
      ok: true,
      model,
      rawJson,
      exportSha256: exp.sha256,
      modelDirHash
    };
  } catch (err) {
    if (fs.existsSync(tmpExport)) fs.rmSync(tmpExport, { force: true });
    return {
      ok: false,
      model: null,
      modelDirHash,
      error: err instanceof Error ? err.message : 'Failed to read preview export'
    };
  }
}

export function ensureModelCache(workspaceRoot: string): {
  ok: boolean;
  model: unknown | null;
  stale: boolean;
  error?: string;
} {
  const paths = workspacePaths(workspaceRoot);
  const preview = exportWorkingModelPreview(workspaceRoot);
  const hasPublishedRuns = (() => {
    try {
      return readTracking(workspaceRoot).runs.length > 0;
    } catch {
      return false;
    }
  })();

  if (!preview.ok || !preview.rawJson) {
    return {
      ok: false,
      model: readPublishedModelCache(workspaceRoot),
      stale: true,
      error: preview.error
    };
  }

  // Only populate model-cache.json when no published runs exist yet or cache is missing (fresh clone).
  // Never overwrite an already-published model cache with unverified working edits.
  if (!hasPublishedRuns || !fs.existsSync(paths.modelCache)) {
    writePublishedModelCache(workspaceRoot, preview.rawJson, {
      runId: null,
      modelDirHash: preview.modelDirHash,
      exportSha256: preview.exportSha256 ?? sha256String(preview.rawJson)
    });
  }

  return {
    ok: true,
    model: readPublishedModelCache(workspaceRoot) ?? preview.model,
    stale: false
  };
}
