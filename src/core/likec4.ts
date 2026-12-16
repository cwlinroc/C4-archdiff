import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { EXIT_CODES } from '../schemas/index.js';
import { PACKAGE_ROOT } from './assets.js';
import { ArchdiffError } from './errors.js';
import { sha256File, workspacePaths } from './workspace.js';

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

export function ensureModelCache(workspaceRoot: string): {
  ok: boolean;
  model: unknown | null;
  stale: boolean;
  error?: string;
} {
  const paths = workspacePaths(workspaceRoot);
  const tmpExport = path.join(paths.localDir, `model-check-${process.pid}.json`);
  const val = validateModel(paths.modelDir);
  if (!val.ok) {
    const cached = fs.existsSync(paths.modelCache)
      ? (JSON.parse(fs.readFileSync(paths.modelCache, 'utf-8')) as unknown)
      : null;
    return { ok: false, model: cached, stale: true, error: val.error };
  }

  const exp = exportModelJson(paths.modelDir, tmpExport);
  if (!exp.ok) {
    if (fs.existsSync(tmpExport)) fs.rmSync(tmpExport, { force: true });
    const cached = fs.existsSync(paths.modelCache)
      ? (JSON.parse(fs.readFileSync(paths.modelCache, 'utf-8')) as unknown)
      : null;
    return { ok: false, model: cached, stale: true, error: exp.error };
  }

  fs.mkdirSync(paths.localDir, { recursive: true });
  fs.renameSync(tmpExport, paths.modelCache);
  const model = JSON.parse(fs.readFileSync(paths.modelCache, 'utf-8')) as unknown;
  return { ok: true, model, stale: false };
}
