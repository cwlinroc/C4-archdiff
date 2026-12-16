import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXIT_CODES, type PlannedCommit } from '../schemas/index.js';
import { ArchdiffError } from './errors.js';

const MAX_GIT_BUFFER = 20 * 1024 * 1024;

export function runGit(repoPath: string, args: string[]): string {
  return execFileSync('git', ['-C', repoPath, ...args], {
    encoding: 'utf-8',
    maxBuffer: MAX_GIT_BUFFER
  }).trimEnd();
}

export function tryRunGit(repoPath: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', repoPath, ...args], {
      encoding: 'utf-8',
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore']
    }).trimEnd();
  } catch {
    return null;
  }
}

export function isAncestor(repoPath: string, ancestorSha: string, descendantSha: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'merge-base', '--is-ancestor', ancestorSha, descendantSha], {
      stdio: 'ignore'
    });
    return true;
  } catch {
    return false;
  }
}

export function verifyGitRoot(candidatePath: string): string {
  const resolved = path.resolve(candidatePath);
  if (!fs.existsSync(resolved)) {
    throw new ArchdiffError(
      'REPO_PATH_NOT_FOUND',
      `Repository path does not exist: ${resolved}`,
      EXIT_CODES.INVALID_INPUT,
      'Provide an existing local Git repository directory.'
    );
  }
  const topLevel = tryRunGit(resolved, ['rev-parse', '--show-toplevel']);
  if (!topLevel) {
    throw new ArchdiffError(
      'NOT_A_GIT_REPO',
      `Directory is not a Git repository: ${resolved}`,
      EXIT_CODES.INVALID_INPUT,
      'Point to a valid local Git clone.'
    );
  }
  return fs.realpathSync(topLevel.trim());
}

export function gitObjectExists(repoPath: string, spec: string): boolean {
  try {
    execFileSync('git', ['-C', repoPath, 'cat-file', '-e', spec], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

export function disambiguateCommitPrefix(repoPath: string, hexPrefix: string): string[] {
  if (!/^[0-9a-f]{4,64}$/i.test(hexPrefix)) return [];
  const raw = tryRunGit(repoPath, ['rev-parse', `--disambiguate=${hexPrefix}`]);
  if (!raw) return [];
  const matches: string[] = [];
  for (const line of raw.split('\n')) {
    const oid = line.trim();
    if (!oid) continue;
    const objType = tryRunGit(repoPath, ['cat-file', '-t', oid])?.trim();
    if (objType === 'commit') {
      matches.push(oid);
    }
  }
  return matches;
}

export interface RepoProbeResult {
  state:
    | 'bootstrap'
    | 'in-sync'
    | 'forward-diff'
    | 'blocked-missing-repo'
    | 'blocked-missing-base'
    | 'blocked-tracking-ahead'
    | 'blocked-diverged'
    | 'blocked-invalid-ref';
  branch: string | null;
  localHeadSha: string | null;
  targetRef: string | null;
  targetSha: string | null;
  upstreamRef: string | null;
  upstreamSha: string | null;
  localHeadBehindUpstream: number;
  dirtyFilesCount: number;
  commits: PlannedCommit[];
  changedFiles: Array<{ status: string; path: string }>;
  diffStat: string;
  nextAction: string | null;
}

export function probeRepo(
  repoPath: string | null,
  configuredRef: string,
  lastSyncedSha: string | null
): RepoProbeResult {
  if (!repoPath || !fs.existsSync(repoPath) || !tryRunGit(repoPath, ['rev-parse', '--is-inside-work-tree'])) {
    return {
      state: 'blocked-missing-repo',
      branch: null,
      localHeadSha: null,
      targetRef: configuredRef,
      targetSha: null,
      upstreamRef: null,
      upstreamSha: null,
      localHeadBehindUpstream: 0,
      dirtyFilesCount: 0,
      commits: [],
      changedFiles: [],
      diffStat: '',
      nextAction: 'Link or relink the local checkout with "c4ad repo relink <alias> <path>".'
    };
  }

  const localHeadSha = tryRunGit(repoPath, ['rev-parse', 'HEAD'])?.trim() ?? null;
  const branch = tryRunGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])?.trim() ?? null;

  if (!localHeadSha) {
    return {
      state: 'blocked-invalid-ref',
      branch,
      localHeadSha: null,
      targetRef: configuredRef,
      targetSha: null,
      upstreamRef: null,
      upstreamSha: null,
      localHeadBehindUpstream: 0,
      dirtyFilesCount: 0,
      commits: [],
      changedFiles: [],
      diffStat: '',
      nextAction: 'Ensure the repository has at least one commit on HEAD.'
    };
  }

  const upstreamRef =
    tryRunGit(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'])?.trim() ?? null;
  const upstreamSha = upstreamRef
    ? (tryRunGit(repoPath, ['rev-parse', `${upstreamRef}^{commit}`])?.trim() ?? null)
    : null;

  const localHeadBehindUpstream =
    upstreamSha && localHeadSha !== upstreamSha && isAncestor(repoPath, localHeadSha, upstreamSha)
      ? Number.parseInt(tryRunGit(repoPath, ['rev-list', '--count', `${localHeadSha}..${upstreamSha}`]) ?? '0', 10) ||
        0
      : 0;

  const porcelain = tryRunGit(repoPath, ['status', '--porcelain']) ?? '';
  const dirtyFilesCount = porcelain ? porcelain.split('\n').filter(Boolean).length : 0;

  // Strictly resolve configuredRef (default 'HEAD'), never auto-selecting upstream.
  const targetRef = configuredRef || 'HEAD';
  const targetSha = tryRunGit(repoPath, ['rev-parse', `${targetRef}^{commit}`])?.trim() ?? null;
  if (!targetSha) {
    return {
      state: 'blocked-invalid-ref',
      branch,
      localHeadSha,
      targetRef,
      targetSha: null,
      upstreamRef,
      upstreamSha,
      localHeadBehindUpstream,
      dirtyFilesCount,
      commits: [],
      changedFiles: [],
      diffStat: '',
      nextAction: `Ref "${targetRef}" could not be resolved. Update ref with "c4ad repo add/relink" or fetch the ref in the source repo.`
    };
  }

  if (!lastSyncedSha) {
    return {
      state: 'bootstrap',
      branch,
      localHeadSha,
      targetRef,
      targetSha,
      upstreamRef,
      upstreamSha,
      localHeadBehindUpstream,
      dirtyFilesCount,
      commits: [],
      changedFiles: [],
      diffStat: '',
      nextAction: 'Run "c4ad sync plan" to snapshot and review this repository.'
    };
  }

  if (!gitObjectExists(repoPath, `${lastSyncedSha}^{commit}`)) {
    return {
      state: 'blocked-missing-base',
      branch,
      localHeadSha,
      targetRef,
      targetSha,
      upstreamRef,
      upstreamSha,
      localHeadBehindUpstream,
      dirtyFilesCount,
      commits: [],
      changedFiles: [],
      diffStat: '',
      nextAction: `Baseline commit ${lastSyncedSha.slice(0, 9)} is missing in ${repoPath}. Fetch history (e.g. git fetch --unshallow) before syncing.`
    };
  }

  if (lastSyncedSha === targetSha) {
    return {
      state: 'in-sync',
      branch,
      localHeadSha,
      targetRef,
      targetSha,
      upstreamRef,
      upstreamSha,
      localHeadBehindUpstream,
      dirtyFilesCount,
      commits: [],
      changedFiles: [],
      diffStat: '',
      nextAction: null
    };
  }

  const baseIsAncestor = isAncestor(repoPath, lastSyncedSha, targetSha);
  const targetIsAncestor = isAncestor(repoPath, targetSha, lastSyncedSha);

  if (!baseIsAncestor && targetIsAncestor) {
    const aheadCount =
      Number.parseInt(tryRunGit(repoPath, ['rev-list', '--count', `${targetSha}..${lastSyncedSha}`]) ?? '0', 10) || 0;
    return {
      state: 'blocked-tracking-ahead',
      branch,
      localHeadSha,
      targetRef,
      targetSha,
      upstreamRef,
      upstreamSha,
      localHeadBehindUpstream,
      dirtyFilesCount,
      commits: [],
      changedFiles: [],
      diffStat: '',
      nextAction: `Tracked checkpoint ${lastSyncedSha.slice(0, 9)} is ${aheadCount} commit(s) ahead of ${targetRef} (${targetSha.slice(0, 9)}). Check out or target the newer ref.`
    };
  }

  if (!baseIsAncestor) {
    return {
      state: 'blocked-diverged',
      branch,
      localHeadSha,
      targetRef,
      targetSha,
      upstreamRef,
      upstreamSha,
      localHeadBehindUpstream,
      dirtyFilesCount,
      commits: [],
      changedFiles: [],
      diffStat: '',
      nextAction: `History diverged between checkpoint ${lastSyncedSha.slice(0, 9)} and ${targetRef} (${targetSha.slice(0, 9)}). Restore or rebase history, or select the matching branch/ref.`
    };
  }

  const range = `${lastSyncedSha}..${targetSha}`;
  const logRaw = runGit(repoPath, ['log', '--format=%H%x09%h%x09%aI%x09%s', range]);
  const commits: PlannedCommit[] = logRaw
    ? logRaw
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [sha = '', shortSha = '', authorDate = '', ...rest] = line.split('\t');
          return {
            sha,
            shortSha,
            authorDate,
            subject: rest.join('\t')
          };
        })
    : [];

  const diffStat = runGit(repoPath, ['diff', '--stat', range]);
  const nameStatusRaw = runGit(repoPath, ['diff', '--name-status', range]);
  const changedFiles = nameStatusRaw
    ? nameStatusRaw
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const parts = line.split('\t');
          const status = parts[0] ?? 'M';
          const filePath = parts[parts.length - 1] ?? '';
          return { status, path: filePath };
        })
    : [];

  return {
    state: 'forward-diff',
    branch,
    localHeadSha,
    targetRef,
    targetSha,
    upstreamRef,
    upstreamSha,
    localHeadBehindUpstream,
    dirtyFilesCount,
    commits,
    changedFiles,
    diffStat,
    nextAction: 'Run "c4ad sync plan" to inspect these changes.'
  };
}

export function listTreeAtSha(
  repoPath: string,
  sha: string,
  subPath?: string
): Array<{ mode: string; type: string; sha: string; path: string }> {
  const args = ['ls-tree', '-r', sha];
  if (subPath) {
    args.push('--', subPath);
  }
  const raw = tryRunGit(repoPath, args);
  if (!raw) return [];
  return raw
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const tabIdx = line.indexOf('\t');
      const meta = line.slice(0, tabIdx).split(' ');
      const filePath = line.slice(tabIdx + 1);
      return {
        mode: meta[0] ?? '',
        type: meta[1] ?? 'blob',
        sha: meta[2] ?? '',
        path: filePath
      };
    });
}

export function readFileAtSha(
  repoPath: string,
  sha: string,
  filePath: string,
  options: { startLine?: number; maxLines?: number; maxBytes?: number } = {}
): {
  path: string;
  sha: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  truncated: boolean;
  content: string;
} {
  const normalized = filePath.replace(/^\/+/, '');
  const spec = `${sha}:${normalized}`;
  let raw: string;
  try {
    raw = execFileSync('git', ['-C', repoPath, 'show', spec], {
      encoding: 'utf-8',
      maxBuffer: MAX_GIT_BUFFER
    });
  } catch {
    throw new ArchdiffError(
      'GIT_FILE_NOT_FOUND',
      `File "${normalized}" does not exist at commit ${sha.slice(0, 9)}.`,
      EXIT_CODES.INVALID_INPUT,
      'Check available paths with "c4ad sync read <runId> --repo <alias> --tree".'
    );
  }

  const lines = raw.split('\n');
  const startLine = Math.max(1, options.startLine ?? 1);
  const maxLines = Math.max(1, options.maxLines ?? 200);
  const maxBytes = Math.max(256, options.maxBytes ?? 32_768);

  const slice = lines.slice(startLine - 1, startLine - 1 + maxLines);
  let text = slice.join('\n');
  let truncated = startLine - 1 + slice.length < lines.length;

  if (Buffer.byteLength(text, 'utf-8') > maxBytes) {
    text = Buffer.from(text, 'utf-8').subarray(0, maxBytes).toString('utf-8');
    truncated = true;
  }

  return {
    path: normalized,
    sha,
    totalLines: lines.length,
    startLine,
    endLine: startLine + slice.length - 1,
    truncated,
    content: text
  };
}

export function readDiffPatch(
  repoPath: string,
  fromSha: string,
  toSha: string,
  options: { paths?: string[]; offset?: number; maxLines?: number; maxBytes?: number } = {}
): {
  fromSha: string;
  toSha: string;
  totalLines: number;
  offset: number;
  returnedLines: number;
  truncated: boolean;
  patch: string;
} {
  const args = ['diff', '--unified=3', `${fromSha}..${toSha}`];
  if (options.paths && options.paths.length > 0) {
    args.push('--', ...options.paths);
  }
  const raw = runGit(repoPath, args);
  const lines = raw ? raw.split('\n') : [];
  const offset = Math.max(0, options.offset ?? 0);
  const maxLines = Math.max(1, options.maxLines ?? 300);
  const maxBytes = Math.max(256, options.maxBytes ?? 48_000);

  const slice = lines.slice(offset, offset + maxLines);
  let patch = slice.join('\n');
  let truncated = offset + slice.length < lines.length;

  if (Buffer.byteLength(patch, 'utf-8') > maxBytes) {
    patch = Buffer.from(patch, 'utf-8').subarray(0, maxBytes).toString('utf-8');
    truncated = true;
  }

  return {
    fromSha,
    toSha,
    totalLines: lines.length,
    offset,
    returnedLines: slice.length,
    truncated,
    patch
  };
}
