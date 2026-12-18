import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { EXIT_CODES, type PlannedCommit } from '../schemas/index.js';
import { ArchdiffError } from './errors.js';

const MAX_GIT_BUFFER = 20 * 1024 * 1024;
const READ_ONLY_GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_OPTIONAL_LOCKS: '0',
  GIT_NO_LAZY_FETCH: '1'
};

export function runGitRaw(repoPath: string, args: string[]): string {
  return execFileSync('git', ['--no-optional-locks', '-C', repoPath, ...args], {
    encoding: 'utf-8',
    maxBuffer: MAX_GIT_BUFFER,
    env: READ_ONLY_GIT_ENV
  });
}

export function runGit(repoPath: string, args: string[]): string {
  return runGitRaw(repoPath, args).trimEnd();
}

export function tryRunGitRaw(repoPath: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['--no-optional-locks', '-C', repoPath, ...args], {
      encoding: 'utf-8',
      maxBuffer: MAX_GIT_BUFFER,
      stdio: ['ignore', 'pipe', 'ignore'],
      env: READ_ONLY_GIT_ENV
    });
  } catch {
    return null;
  }
}

export function tryRunGit(repoPath: string, args: string[]): string | null {
  const raw = tryRunGitRaw(repoPath, args);
  return raw === null ? null : raw.trimEnd();
}

export function isAncestor(repoPath: string, ancestorSha: string, descendantSha: string): boolean {
  try {
    execFileSync('git', ['--no-optional-locks', '-C', repoPath, 'merge-base', '--is-ancestor', ancestorSha, descendantSha], {
      stdio: 'ignore',
      env: READ_ONLY_GIT_ENV
    });
    return true;
  } catch {
    return false;
  }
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

/**
 * Checks whether a linked local repository checkout exists and is readable/traversable,
 * distinguishing permission/sandbox errors (EACCES/EPERM) from missing directories.
 */
export function checkLocalRepoCheckout(
  repoPath: string | null | undefined,
  workspaceRoot?: string
): LocalCheckoutCheckResult {
  if (!repoPath) {
    return { ok: false, kind: 'unlinked' };
  }
  const outsideWorkspace = isOutsideWorkspace(repoPath, workspaceRoot);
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

  try {
    fs.accessSync(path.join(repoPath, '.git'), fs.constants.R_OK);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') {
      return { ok: false, kind: 'inaccessible', errno: code, outsideWorkspace };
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

export function gitObjectExists(repoPath: string, spec: string): boolean {
  try {
    execFileSync('git', ['--no-optional-locks', '-C', repoPath, 'cat-file', '-e', spec], {
      stdio: 'ignore',
      env: READ_ONLY_GIT_ENV
    });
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
  const access = checkLocalRepoCheckout(repoPath, workspaceRoot);
  if (!access.ok && access.kind === 'inaccessible') {
    return {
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
    };
  }
  if (!repoPath || !access.ok || !tryRunGit(repoPath, ['rev-parse', '--is-inside-work-tree'])) {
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

  const diffStat = readDiff(repoPath, range, '--stat').trimEnd();
  const nameStatusRaw = runGitRaw(repoPath, ['diff', '--find-renames', '--name-status', '-z', range]);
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

export function listTreeAtSha(
  repoPath: string,
  sha: string,
  subPath?: string,
  options: { depth?: number; dirsOnly?: boolean } = {}
): Array<{ mode: string; type: string; sha: string; path: string }> {
  const normalizedSubPath = subPath?.replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '');
  const effectiveSubPath = normalizedSubPath && normalizedSubPath !== '.' ? normalizedSubPath : undefined;

  const args = ['--literal-pathspecs', 'ls-tree', '-r'];
  if (options.dirsOnly) {
    args.push('-d');
  } else if (options.depth !== undefined) {
    args.push('-t');
  }
  args.push('-z', sha);
  if (effectiveSubPath) {
    args.push('--', effectiveSubPath);
  }
  const raw = runGitRaw(repoPath, args);
  if (!raw) return [];
  const entries = raw
    .split('\0')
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

  if (options.depth === undefined && !options.dirsOnly) {
    return entries;
  }

  return entries.filter((entry) => {
    if (effectiveSubPath) {
      if (entry.path === effectiveSubPath) {
        return entry.type !== 'tree';
      }
      if (!entry.path.startsWith(`${effectiveSubPath}/`)) {
        return false;
      }
      if (options.depth !== undefined) {
        const relDepth = entry.path.slice(effectiveSubPath.length + 1).split('/').length;
        return relDepth <= options.depth;
      }
      return true;
    }
    if (options.depth !== undefined) {
      const relDepth = entry.path.split('/').length;
      return relDepth <= options.depth;
    }
    return true;
  });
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
  } catch {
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
