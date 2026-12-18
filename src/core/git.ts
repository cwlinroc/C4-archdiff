import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EXIT_CODES, type PlannedCommit } from '../schemas/index.js';
import { ArchdiffError } from './errors.js';

const MAX_GIT_BUFFER = 20 * 1024 * 1024;
const READ_ONLY_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1'
};

function isGitAccessFailure(errno?: string, stderr?: string): string | null {
  if (errno === 'EACCES' || errno === 'EPERM') return errno;
  if (stderr) {
    if (/permission denied/i.test(stderr)) return 'EACCES';
    if (/operation not permitted/i.test(stderr)) return 'EPERM';
  }
  return null;
}

function makeInaccessibleCheckoutError(detail?: string): ArchdiffError {
  return new ArchdiffError(
    'REPO_PATH_INACCESSIBLE',
    detail
      ? `Local repository checkout or Git metadata is not accessible: ${detail}`
      : 'Local repository checkout or Git metadata is not accessible.',
    EXIT_CODES.BLOCKED_OR_STALE,
    'Check filesystem permissions or re-run outside a workspace-scoped sandbox with access to the linked checkout.'
  );
}

export function runGitRaw(repoPath: string, args: string[]): string {
  const res = spawnSync('git', ['--no-optional-locks', '-C', repoPath, ...args], {
    encoding: 'utf-8',
    maxBuffer: MAX_GIT_BUFFER,
    env: READ_ONLY_GIT_ENV
  });
  if (res.error || res.status !== 0) {
    const errno = (res.error as NodeJS.ErrnoException | undefined)?.code;
    const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
    const accessErrno = isGitAccessFailure(errno, stderr);
    if (accessErrno) {
      throw makeInaccessibleCheckoutError(stderr || accessErrno);
    }
    if (res.error) throw res.error;
    throw new Error(stderr || `git ${args[0] ?? ''} exited with status ${res.status}`);
  }
  return res.stdout ?? '';
}

export function runGit(repoPath: string, args: string[]): string {
  return runGitRaw(repoPath, args).trimEnd();
}

export function tryRunGitDetailed(
  repoPath: string,
  args: string[]
): { ok: true; stdout: string } | { ok: false; inaccessible: boolean; errno?: string; stderr: string } {
  const res = spawnSync('git', ['--no-optional-locks', '-C', repoPath, ...args], {
    encoding: 'utf-8',
    maxBuffer: MAX_GIT_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: READ_ONLY_GIT_ENV
  });
  if (!res.error && res.status === 0) {
    return { ok: true, stdout: res.stdout ?? '' };
  }
  const errno = (res.error as NodeJS.ErrnoException | undefined)?.code;
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  const accessErrno = isGitAccessFailure(errno, stderr);
  return {
    ok: false,
    inaccessible: Boolean(accessErrno),
    errno: accessErrno ?? errno,
    stderr
  };
}

export function tryRunGitRaw(repoPath: string, args: string[]): string | null {
  const res = tryRunGitDetailed(repoPath, args);
  return res.ok ? res.stdout : null;
}

export function tryRunGit(repoPath: string, args: string[]): string | null {
  const raw = tryRunGitRaw(repoPath, args);
  return raw === null ? null : raw.trimEnd();
}

export function checkIsAncestor(
  repoPath: string,
  ancestorSha: string,
  descendantSha: string
): 'yes' | 'no' | 'inaccessible' {
  const res = spawnSync(
    'git',
    ['--no-optional-locks', '-C', repoPath, 'merge-base', '--is-ancestor', ancestorSha, descendantSha],
    {
      encoding: 'utf-8',
      stdio: ['ignore', 'ignore', 'pipe'],
      env: READ_ONLY_GIT_ENV
    }
  );
  if (!res.error && res.status === 0) return 'yes';
  const errno = (res.error as NodeJS.ErrnoException | undefined)?.code;
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  if (isGitAccessFailure(errno, stderr)) {
    return 'inaccessible';
  }
  return 'no';
}

export function isAncestor(repoPath: string, ancestorSha: string, descendantSha: string): boolean {
  return checkIsAncestor(repoPath, ancestorSha, descendantSha) === 'yes';
}

export type LocalCheckoutCheckResult =
  | { ok: true }
  | { ok: false; kind: 'unlinked' }
  | { ok: false; kind: 'inaccessible'; errno: string; outsideWorkspace: boolean }
  | { ok: false; kind: 'missing'; errno?: string; outsideWorkspace: boolean };

function isOutsideWorkspace(targetPath: string, workspaceRoot?: string): boolean {
  if (!workspaceRoot) return false;
  const rel = path.relative(path.resolve(workspaceRoot), path.resolve(targetPath));
  return rel.startsWith('..') || path.isAbsolute(rel);
}

function checkExistingDirAccess(
  dirPath: string,
  outsideWorkspace: boolean
): LocalCheckoutCheckResult | null {
  try {
    const stat = fs.statSync(dirPath);
    if (!stat.isDirectory()) return null;
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.X_OK);
    return null;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, kind: 'inaccessible', errno: code, outsideWorkspace };
    }
    return null;
  }
}

function checkExistingFileAccess(
  filePath: string,
  outsideWorkspace: boolean
): LocalCheckoutCheckResult | null {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return null;
    fs.accessSync(filePath, fs.constants.R_OK);
    return null;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, kind: 'inaccessible', errno: code, outsideWorkspace };
    }
    return null;
  }
}

/**
 * Checks whether a linked local repository checkout and its Git metadata exist
 * and are readable/traversable, distinguishing permission/sandbox errors (EACCES/EPERM)
 * from missing directories.
 */
export function checkLocalRepoCheckout(
  repoPath: string | null | undefined,
  workspaceRoot?: string
): LocalCheckoutCheckResult {
  if (!repoPath) {
    return { ok: false, kind: 'unlinked' };
  }
  let outsideWorkspace = isOutsideWorkspace(repoPath, workspaceRoot);
  try {
    const stat = fs.statSync(repoPath);
    if (!stat.isDirectory()) {
      return { ok: false, kind: 'missing', errno: 'ENOTDIR', outsideWorkspace };
    }
    fs.accessSync(repoPath, fs.constants.R_OK | fs.constants.X_OK);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, kind: 'inaccessible', errno: code, outsideWorkspace };
    }
    return { ok: false, kind: 'missing', errno: code, outsideWorkspace };
  }

  const dotGit = path.join(repoPath, '.git');
  let gitDir: string | null = null;
  try {
    const dotGitStat = fs.statSync(dotGit);
    if (dotGitStat.isDirectory()) {
      fs.accessSync(dotGit, fs.constants.R_OK | fs.constants.X_OK);
      gitDir = dotGit;
    } else if (dotGitStat.isFile()) {
      fs.accessSync(dotGit, fs.constants.R_OK);
      const content = fs.readFileSync(dotGit, 'utf-8');
      const match = /^gitdir:\s*(.+)$/m.exec(content);
      if (match?.[1]) {
        gitDir = path.resolve(repoPath, match[1].trim());
        outsideWorkspace = outsideWorkspace || isOutsideWorkspace(gitDir, workspaceRoot);
        try {
          const gitDirStat = fs.statSync(gitDir);
          if (!gitDirStat.isDirectory()) {
            return { ok: false, kind: 'missing', errno: 'ENOTDIR', outsideWorkspace };
          }
          fs.accessSync(gitDir, fs.constants.R_OK | fs.constants.X_OK);
        } catch (gitDirErr: unknown) {
          const code = (gitDirErr as NodeJS.ErrnoException).code;
          if (code === 'EACCES' || code === 'EPERM') {
            return { ok: false, kind: 'inaccessible', errno: code, outsideWorkspace };
          }
          return { ok: false, kind: 'missing', errno: code, outsideWorkspace };
        }
      }
    }
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, kind: 'inaccessible', errno: code, outsideWorkspace };
    }
  }

  if (gitDir) {
    const gitDirsToCheck = [gitDir];
    const commonDirFile = path.join(gitDir, 'commondir');
    try {
      const commonStat = fs.statSync(commonDirFile);
      if (commonStat.isFile()) {
        fs.accessSync(commonDirFile, fs.constants.R_OK);
        const relCommon = fs.readFileSync(commonDirFile, 'utf-8').trim();
        if (relCommon) {
          const commonGitDir = path.resolve(gitDir, relCommon);
          outsideWorkspace = outsideWorkspace || isOutsideWorkspace(commonGitDir, workspaceRoot);
          try {
            const cStat = fs.statSync(commonGitDir);
            if (!cStat.isDirectory()) {
              return { ok: false, kind: 'missing', errno: 'ENOTDIR', outsideWorkspace };
            }
            fs.accessSync(commonGitDir, fs.constants.R_OK | fs.constants.X_OK);
            if (commonGitDir !== gitDir) {
              gitDirsToCheck.push(commonGitDir);
            }
          } catch (cErr: unknown) {
            const code = (cErr as NodeJS.ErrnoException).code;
            if (code === 'EACCES' || code === 'EPERM') {
              return { ok: false, kind: 'inaccessible', errno: code, outsideWorkspace };
            }
            return { ok: false, kind: 'missing', errno: code, outsideWorkspace };
          }
        }
      }
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EACCES' || code === 'EPERM') {
        return { ok: false, kind: 'inaccessible', errno: code, outsideWorkspace };
      }
    }

    for (const dir of gitDirsToCheck) {
      for (const subDir of ['objects', 'objects/pack', 'objects/info', 'refs']) {
        const res = checkExistingDirAccess(path.join(dir, subDir), outsideWorkspace);
        if (res) return res;
      }
      for (const file of ['HEAD', 'packed-refs', 'config']) {
        const res = checkExistingFileAccess(path.join(dir, file), outsideWorkspace);
        if (res) return res;
      }
    }
  }

  return { ok: true };
}

export function verifyGitRoot(candidatePath: string): string {
  const resolved = path.resolve(candidatePath);
  const access = checkLocalRepoCheckout(resolved);
  if (!access.ok) {
    if (access.kind === 'inaccessible') {
      throw new ArchdiffError(
        'REPO_PATH_INACCESSIBLE',
        `Repository path is not accessible (${access.errno}): ${resolved}`,
        EXIT_CODES.BLOCKED_OR_STALE,
        'Check filesystem permissions or re-run outside a workspace-scoped sandbox with access to this path.'
      );
    }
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

export function checkGitObject(
  repoPath: string,
  spec: string
): { status: 'exists' | 'missing' | 'inaccessible'; errno?: string; detail?: string } {
  const res = spawnSync('git', ['--no-optional-locks', '-C', repoPath, 'cat-file', '-e', spec], {
    encoding: 'utf-8',
    stdio: ['ignore', 'ignore', 'pipe'],
    env: READ_ONLY_GIT_ENV
  });
  if (!res.error && res.status === 0) {
    return { status: 'exists' };
  }
  const errno = (res.error as NodeJS.ErrnoException | undefined)?.code;
  const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
  const accessErrno = isGitAccessFailure(errno, stderr);
  if (accessErrno) {
    return { status: 'inaccessible', errno: accessErrno, detail: stderr || accessErrno };
  }
  return { status: 'missing', errno, detail: stderr || undefined };
}

export function gitObjectExists(repoPath: string, spec: string): boolean {
  return checkGitObject(repoPath, spec).status === 'exists';
}

export function disambiguateCommitPrefixDetailed(
  repoPath: string,
  hexPrefix: string
): { ok: true; matches: string[] } | { ok: false; inaccessible: true; errno: string } {
  if (!/^[0-9a-f]{4,64}$/i.test(hexPrefix)) return { ok: true, matches: [] };
  const rawRes = tryRunGitDetailed(repoPath, ['rev-parse', `--disambiguate=${hexPrefix}`]);
  if (!rawRes.ok) {
    if (rawRes.inaccessible) {
      return { ok: false, inaccessible: true, errno: rawRes.errno ?? 'EACCES' };
    }
    return { ok: true, matches: [] };
  }
  const matches: string[] = [];
  for (const line of rawRes.stdout.trimEnd().split('\n')) {
    const oid = line.trim();
    if (!oid) continue;
    const typeRes = tryRunGitDetailed(repoPath, ['cat-file', '-t', oid]);
    if (!typeRes.ok) {
      if (typeRes.inaccessible) {
        return { ok: false, inaccessible: true, errno: typeRes.errno ?? 'EACCES' };
      }
      continue;
    }
    if (typeRes.stdout.trim() === 'commit') {
      matches.push(oid);
    }
  }
  return { ok: true, matches };
}

export function disambiguateCommitPrefix(repoPath: string, hexPrefix: string): string[] {
  const res = disambiguateCommitPrefixDetailed(repoPath, hexPrefix);
  return res.ok ? res.matches : [];
}

export interface RepoProbeResult {
  state:
    | 'bootstrap'
    | 'in-sync'
    | 'forward-diff'
    | 'blocked-missing-repo'
    | 'blocked-inaccessible-repo'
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
  changedFiles: Array<{ status: string; path: string; previousPath?: string }>;
  diffStat: string;
  nextAction: string | null;
}

export function probeRepo(
  repoPath: string | null,
  configuredRef: string,
  lastSyncedSha: string | null,
  workspaceRoot?: string
): RepoProbeResult {
  const makeInaccessibleProbe = (): RepoProbeResult => ({
    state: 'blocked-inaccessible-repo',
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
    nextAction: 'Check filesystem permissions or re-run outside a workspace-scoped sandbox with access to the linked checkout.'
  });

  const access = checkLocalRepoCheckout(repoPath, workspaceRoot);
  if (!access.ok && access.kind === 'inaccessible') {
    return makeInaccessibleProbe();
  }
  const insideWorkTree = repoPath && access.ok ? tryRunGitDetailed(repoPath, ['rev-parse', '--is-inside-work-tree']) : null;
  if (insideWorkTree && !insideWorkTree.ok && insideWorkTree.inaccessible) {
    return makeInaccessibleProbe();
  }
  if (!repoPath || !access.ok || !insideWorkTree?.ok) {
    const nextAction =
      !access.ok && access.kind === 'missing' && access.outsideWorkspace
        ? 'If running inside a workspace-scoped sandbox, re-run with access to the linked checkout; otherwise relink with "c4ad repo relink <alias> <path>".'
        : 'Link or relink the local checkout with "c4ad repo relink <alias> <path>".';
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
      nextAction
    };
  }

  const headRes = tryRunGitDetailed(repoPath, ['rev-parse', 'HEAD']);
  if (!headRes.ok && headRes.inaccessible) return makeInaccessibleProbe();
  const branchRes = tryRunGitDetailed(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branchRes.ok && branchRes.inaccessible) return makeInaccessibleProbe();
  const localHeadSha = headRes.ok ? headRes.stdout.trim() || null : null;
  const branch = branchRes.ok ? branchRes.stdout.trim() || null : null;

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

  const porcelainRaw = tryRunGitRaw(repoPath, ['status', '--porcelain', '-z']) ?? '';
  let dirtyFilesCount = 0;
  if (porcelainRaw) {
    const tokens = porcelainRaw.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const entry = tokens[i];
      if (!entry) continue;
      dirtyFilesCount++;
      const statusXY = entry.slice(0, 2);
      if (statusXY.includes('R') || statusXY.includes('C')) {
        i++;
      }
    }
  }

  // Strictly resolve configuredRef (default 'HEAD'), never auto-selecting upstream.
  const targetRef = configuredRef || 'HEAD';
  const targetRes = tryRunGitDetailed(repoPath, ['rev-parse', `${targetRef}^{commit}`]);
  if (!targetRes.ok && targetRes.inaccessible) return makeInaccessibleProbe();
  const targetSha = targetRes.ok ? targetRes.stdout.trim() || null : null;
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

  const baseCheck = checkGitObject(repoPath, `${lastSyncedSha}^{commit}`);
  if (baseCheck.status === 'inaccessible') {
    return makeInaccessibleProbe();
  }
  if (baseCheck.status === 'missing') {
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

  const baseAncStatus = checkIsAncestor(repoPath, lastSyncedSha, targetSha);
  const targetAncStatus = checkIsAncestor(repoPath, targetSha, lastSyncedSha);
  if (baseAncStatus === 'inaccessible' || targetAncStatus === 'inaccessible') {
    return makeInaccessibleProbe();
  }
  const baseIsAncestor = baseAncStatus === 'yes';
  const targetIsAncestor = targetAncStatus === 'yes';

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
  let logRaw = '';
  let diffStat = '';
  let nameStatusRaw = '';
  try {
    logRaw = runGit(repoPath, ['log', '--format=%H%x09%h%x09%aI%x09%s', range]);
    diffStat = readDiff(repoPath, range, '--stat').trimEnd();
    nameStatusRaw = runGitRaw(repoPath, ['diff', '--find-renames', '--name-status', '-z', range]);
  } catch (err) {
    if (err instanceof ArchdiffError && err.code === 'REPO_PATH_INACCESSIBLE') {
      return makeInaccessibleProbe();
    }
    throw err;
  }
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

  const changedFiles: Array<{ status: string; path: string; previousPath?: string }> = [];
  if (nameStatusRaw) {
    const tokens = nameStatusRaw.split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const status = tokens[i];
      if (!status) continue;
      if (status.startsWith('R') || status.startsWith('C')) {
        const previousPath = tokens[i + 1] ?? '';
        const filePath = tokens[i + 2] ?? '';
        i += 2;
        if (filePath) {
          changedFiles.push({ status, path: filePath, ...(previousPath ? { previousPath } : {}) });
        }
      } else {
        const filePath = tokens[i + 1] ?? '';
        i += 1;
        if (filePath) {
          changedFiles.push({ status, path: filePath });
        }
      }
    }
  }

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

export type GitTreeEntry = {
  mode: string;
  type: string;
  sha: string;
  path: string;
};

export function normalizeGitSubPath(subPath?: string): string | undefined {
  if (!subPath) return undefined;
  const posix = subPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!posix) return undefined;
  const normalized = path.posix.normalize(posix).replace(/^\/+/, '').replace(/\/+$/, '');
  if (!normalized || normalized === '.') return undefined;
  if (normalized === '..' || normalized.startsWith('../')) {
    throw new ArchdiffError(
      'INVALID_PATH',
      `Repository path "${subPath}" escapes the repository root.`,
      EXIT_CODES.INVALID_INPUT
    );
  }
  return normalized;
}

function parseLsTreeRecord(record: string): GitTreeEntry | null {
  if (!record) return null;
  const tabIdx = record.indexOf('\t');
  if (tabIdx === -1) return null;
  const meta = record.slice(0, tabIdx).split(' ');
  const filePath = record.slice(tabIdx + 1);
  return {
    mode: meta[0] ?? '',
    type: meta[1] ?? 'blob',
    sha: meta[2] ?? '',
    path: filePath
  };
}

function streamGitLsTree(repoPath: string, args: string[], onEntry: (entry: GitTreeEntry) => void): void {
  const tmpFile = path.join(
    os.tmpdir(),
    `c4ad-lstree-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.bin`
  );
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpFile, 'wx+');
    const res = spawnSync('git', ['--no-optional-locks', '-C', repoPath, ...args], {
      stdio: ['ignore', fd, 'pipe'],
      encoding: 'utf-8',
      env: READ_ONLY_GIT_ENV
    });
    if (res.error || res.status !== 0) {
      const errno = (res.error as NodeJS.ErrnoException | undefined)?.code;
      const stderr = typeof res.stderr === 'string' ? res.stderr.trim() : '';
      const accessErrno = isGitAccessFailure(errno, stderr);
      if (accessErrno) {
        throw makeInaccessibleCheckoutError(stderr || accessErrno);
      }
      if (res.error) throw res.error;
      throw new Error(stderr || `git ls-tree exited with status ${res.status}`);
    }

    const chunkBuf = Buffer.allocUnsafe(64 * 1024);
    let pos = 0;
    let remainder: Buffer<ArrayBufferLike> = Buffer.alloc(0);
    while (true) {
      const bytesRead = fs.readSync(fd, chunkBuf, 0, chunkBuf.length, pos);
      if (bytesRead === 0) break;
      pos += bytesRead;
      const combined = remainder.length > 0 ? Buffer.concat([remainder, chunkBuf.subarray(0, bytesRead)]) : chunkBuf.subarray(0, bytesRead);
      let startIdx = 0;
      while (true) {
        const nulIdx = combined.indexOf(0, startIdx);
        if (nulIdx === -1) break;
        if (nulIdx > startIdx) {
          const entry = parseLsTreeRecord(combined.subarray(startIdx, nulIdx).toString('utf-8'));
          if (entry) onEntry(entry);
        }
        startIdx = nulIdx + 1;
      }
      remainder = startIdx < combined.length ? Buffer.from(combined.subarray(startIdx)) : Buffer.alloc(0);
    }
    if (remainder.length > 0) {
      const entry = parseLsTreeRecord(remainder.toString('utf-8'));
      if (entry) onEntry(entry);
    }
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
    fs.rmSync(tmpFile, { force: true });
  }
}

export function listTreePageAtSha(
  repoPath: string,
  sha: string,
  subPath?: string,
  options: { depth?: number; dirsOnly?: boolean; start?: number; pageSize?: number } = {}
): { totalEntries: number; entries: GitTreeEntry[] } {
  const effectiveSubPath = normalizeGitSubPath(subPath);
  const start = Math.max(0, options.start ?? 0);
  const pageSize = Math.max(0, options.pageSize ?? Number.MAX_SAFE_INTEGER);
  let totalEntries = 0;
  const pageEntries: GitTreeEntry[] = [];

  const emit = (entry: GitTreeEntry) => {
    if (options.dirsOnly && entry.type !== 'tree') return;
    if (totalEntries >= start && pageEntries.length < pageSize) {
      pageEntries.push(entry);
    }
    totalEntries++;
  };

  if (options.depth !== undefined) {
    const maxDepth = options.depth;
    if (maxDepth <= 0) {
      return { totalEntries: 0, entries: [] };
    }

    const walkTree = (treeSha: string, prefix: string, level: number) => {
      const levelArgs = ['--literal-pathspecs', 'ls-tree'];
      if (options.dirsOnly) levelArgs.push('-d');
      levelArgs.push('-z', treeSha);

      if (level >= maxDepth) {
        streamGitLsTree(repoPath, levelArgs, (entry) => {
          emit({
            ...entry,
            path: prefix ? `${prefix}/${entry.path}` : entry.path
          });
        });
        return;
      }

      const immediate: GitTreeEntry[] = [];
      streamGitLsTree(repoPath, levelArgs, (entry) => {
        immediate.push({
          ...entry,
          path: prefix ? `${prefix}/${entry.path}` : entry.path
        });
      });

      for (const entry of immediate) {
        emit(entry);
        if (entry.type === 'tree') {
          walkTree(entry.sha, entry.path, level + 1);
        }
      }
    };

    if (effectiveSubPath) {
      let targetEntry: GitTreeEntry | null = null;
      streamGitLsTree(repoPath, ['--literal-pathspecs', 'ls-tree', '-z', sha, '--', effectiveSubPath], (entry) => {
        if (!targetEntry) targetEntry = entry;
      });
      if (!targetEntry) {
        return { totalEntries: 0, entries: [] };
      }
      const found = targetEntry as GitTreeEntry;
      if (found.type !== 'tree') {
        emit(found);
        return { totalEntries, entries: pageEntries };
      }
      walkTree(found.sha, effectiveSubPath, 1);
      return { totalEntries, entries: pageEntries };
    }

    walkTree(sha, '', 1);
    return { totalEntries, entries: pageEntries };
  }

  const args = ['--literal-pathspecs', 'ls-tree', '-r'];
  if (options.dirsOnly) {
    args.push('-d');
  }
  args.push('-z', sha);
  if (effectiveSubPath) {
    args.push('--', effectiveSubPath);
  }

  streamGitLsTree(repoPath, args, (entry) => {
    if (effectiveSubPath) {
      if (entry.path === effectiveSubPath) {
        if (entry.type === 'tree') return;
      } else if (!entry.path.startsWith(`${effectiveSubPath}/`)) {
        return;
      }
    }
    emit(entry);
  });

  return { totalEntries, entries: pageEntries };
}

export function listTreeAtSha(
  repoPath: string,
  sha: string,
  subPath?: string,
  options: { depth?: number; dirsOnly?: boolean } = {}
): GitTreeEntry[] {
  return listTreePageAtSha(repoPath, sha, subPath, {
    ...options,
    start: 0,
    pageSize: Number.MAX_SAFE_INTEGER
  }).entries;
}

function splitLinesPreservingNewlines(raw: string): string[] {
  if (!raw) return [];
  return raw.match(/[^\n]*\n|[^\n]+/g) ?? [];
}

function utf8SafePrefixLength(buf: Buffer, maxBytes: number): number {
  if (buf.length <= maxBytes) return buf.length;
  let len = Math.max(0, maxBytes);
  while (len > 0 && (buf[len]! & 0xc0) === 0x80) {
    len--;
  }
  if (len === 0 && buf.length > 0) {
    throw new ArchdiffError(
      'PAGE_TOO_SMALL',
      'The next UTF-8 character exceeds --max-bytes. Increase the limit to at least 4.',
      EXIT_CODES.INVALID_INPUT
    );
  }
  return len;
}

function paginateText(
  raw: string,
  opts: { startLineIdx: number; maxLines: number; maxBytes: number; cursor?: string }
): {
  text: string;
  totalLines: number;
  startLineIdx: number;
  endLineIdx: number;
  returnedLines: number;
  returnedBytes: number;
  truncated: boolean;
  nextLineIdx: number | null;
  nextCursor: string | null;
} {
  const lines = splitLinesPreservingNewlines(raw);
  let lineIdx = Math.max(0, opts.startLineIdx);
  let byteInLine = 0;

  if (opts.cursor !== undefined) {
    if (!/^\d+:\d+$/.test(opts.cursor)) {
      throw new ArchdiffError(
        'INVALID_CURSOR',
        `Invalid pagination cursor "${opts.cursor}".`,
        EXIT_CODES.INVALID_INPUT,
        'Pass the exact nextCursor string returned by a previous page.'
      );
    }
    const [lineStr, byteStr] = opts.cursor.split(':');
    lineIdx = Number.parseInt(lineStr!, 10);
    byteInLine = Number.parseInt(byteStr!, 10);
    if (lineIdx < lines.length) {
      const targetBuf = Buffer.from(lines[lineIdx]!, 'utf-8');
      if (byteInLine > targetBuf.length || (byteInLine < targetBuf.length && (targetBuf[byteInLine]! & 0xc0) === 0x80)) {
        throw new ArchdiffError(
          'INVALID_CURSOR',
          `Invalid byte offset in pagination cursor "${opts.cursor}".`,
          EXIT_CODES.INVALID_INPUT,
          'Pass the exact nextCursor string returned by a previous page.'
        );
      }
      if (byteInLine === targetBuf.length) {
        lineIdx += 1;
        byteInLine = 0;
      }
    } else {
      throw new ArchdiffError(
        'INVALID_CURSOR',
        `Pagination cursor "${opts.cursor}" is out of range.`,
        EXIT_CODES.INVALID_INPUT
      );
    }
  }

  const startLineIdx = lineIdx;
  const chunks: Buffer[] = [];
  let bytesUsed = 0;
  let linesDelivered = 0;
  let endLineIdx = startLineIdx;

  while (lineIdx < lines.length && linesDelivered < opts.maxLines) {
    const lineBuf = Buffer.from(lines[lineIdx]!, 'utf-8');
    const rem = byteInLine > 0 ? lineBuf.subarray(byteInLine) : lineBuf;

    if (bytesUsed + rem.length <= opts.maxBytes) {
      chunks.push(rem);
      bytesUsed += rem.length;
      linesDelivered += 1;
      endLineIdx = lineIdx;
      lineIdx += 1;
      byteInLine = 0;
    } else if (chunks.length > 0) {
      break;
    } else {
      const takeLen = utf8SafePrefixLength(rem, opts.maxBytes);
      chunks.push(rem.subarray(0, takeLen));
      bytesUsed += takeLen;
      linesDelivered = 1;
      endLineIdx = lineIdx;
      byteInLine += takeLen;
      if (byteInLine >= lineBuf.length) {
        lineIdx += 1;
        byteInLine = 0;
      }
      break;
    }
  }

  const truncated = lineIdx < lines.length;
  const nextCursor = truncated ? `${lineIdx}:${byteInLine}` : null;
  const nextLineIdx = truncated && byteInLine === 0 ? lineIdx : null;

  return {
    text: Buffer.concat(chunks).toString('utf-8'),
    totalLines: lines.length,
    startLineIdx,
    endLineIdx,
    returnedLines: linesDelivered,
    returnedBytes: bytesUsed,
    truncated,
    nextLineIdx,
    nextCursor
  };
}

export function readFileAtSha(
  repoPath: string,
  sha: string,
  filePath: string,
  options: { startLine?: number; maxLines?: number; maxBytes?: number; cursor?: string } = {}
): {
  path: string;
  sha: string;
  totalLines: number;
  startLine: number;
  endLine: number;
  returnedLines: number;
  returnedBytes: number;
  truncated: boolean;
  nextStartLine: number | null;
  nextCursor: string | null;
  content: string;
} {
  const normalized = filePath.replace(/^\/+/, '');
  const spec = `${sha}:${normalized}`;
  let raw: string;
  try {
    raw = runGitRaw(repoPath, ['cat-file', 'blob', spec]);
  } catch (err) {
    if (err instanceof ArchdiffError && err.code === 'REPO_PATH_INACCESSIBLE') {
      throw err;
    }
    throw new ArchdiffError(
      'GIT_FILE_NOT_FOUND',
      `File "${normalized}" does not exist at commit ${sha.slice(0, 9)}.`,
      EXIT_CODES.INVALID_INPUT,
      'Check available paths with "c4ad sync read <runId> --repo <alias> --tree".'
    );
  }

  const startLine = Math.max(1, options.startLine ?? 1);
  const maxLines = Math.max(1, options.maxLines ?? 200);
  const maxBytes = Math.max(1, options.maxBytes ?? 32_768);
  const page = paginateText(raw, {
    startLineIdx: startLine - 1,
    maxLines,
    maxBytes,
    cursor: options.cursor
  });

  return {
    path: normalized,
    sha,
    totalLines: page.totalLines,
    startLine: page.startLineIdx + 1,
    endLine: page.returnedLines > 0 ? page.endLineIdx + 1 : page.startLineIdx,
    returnedLines: page.returnedLines,
    returnedBytes: page.returnedBytes,
    truncated: page.truncated,
    nextStartLine: page.nextLineIdx !== null ? page.nextLineIdx + 1 : null,
    nextCursor: page.nextCursor,
    content: page.text
  };
}

// The caller has already resolved selectors to exact paths in the pinned diff.
// An empty list means no matches; only undefined selects the whole range.
function readDiff(
  repoPath: string,
  range: string,
  format: '--stat' | '--unified=3',
  paths?: string[]
): string {
  if (paths?.length === 0) return '';
  return runGitRaw(repoPath, [
    '--literal-pathspecs', '-c', 'core.quotePath=false', 'diff', '--find-renames',
    '--no-ext-diff', '--no-textconv', format, range, '--', ...(paths ?? [])
  ]);
}

export function readFilteredSummary(repoPath: string, range: string, paths: string[], commits: PlannedCommit[]) {
  if (!paths.length) return { commits: [], diffStat: '' };
  const ids = new Set(runGit(repoPath, [
    '--literal-pathspecs', 'log', '--format=%H', range, '--', ...paths
  ]).split('\n'));
  return {
    commits: commits.filter((commit) => ids.has(commit.sha)),
    diffStat: readDiff(repoPath, range, '--stat', paths).trimEnd()
  };
}

export function readDiffPatch(
  repoPath: string,
  fromSha: string,
  toSha: string,
  options: { paths?: string[]; offset?: number; maxLines?: number; maxBytes?: number; cursor?: string } = {}
): {
  fromSha: string;
  toSha: string;
  totalLines: number;
  offset: number;
  returnedLines: number;
  returnedBytes: number;
  truncated: boolean;
  nextOffset: number | null;
  nextCursor: string | null;
  patch: string;
} {
  const raw = readDiff(repoPath, `${fromSha}..${toSha}`, '--unified=3', options.paths);
  const offset = Math.max(0, options.offset ?? 0);
  const maxLines = Math.max(1, options.maxLines ?? 300);
  const maxBytes = Math.max(1, options.maxBytes ?? 48_000);
  const page = paginateText(raw, {
    startLineIdx: offset,
    maxLines,
    maxBytes,
    cursor: options.cursor
  });

  return {
    fromSha,
    toSha,
    totalLines: page.totalLines,
    offset: page.startLineIdx,
    returnedLines: page.returnedLines,
    returnedBytes: page.returnedBytes,
    truncated: page.truncated,
    nextOffset: page.nextLineIdx,
    nextCursor: page.nextCursor,
    patch: page.text
  };
}
