import fs from 'node:fs';
import path from 'node:path';
import {
  EXIT_CODES,
  type ArchdiffConfig,
  type DocStatusSummary,
  type TrackingFile
} from '../schemas/index.js';
import { ArchdiffError } from './errors.js';
import { readConfig, sha256File, workspacePaths, writeConfig } from './workspace.js';

function toPosixRelative(baseDir: string, filePath: string): string {
  return path.relative(baseDir, filePath).split(path.sep).join('/');
}

function walkFilesRecursive(dir: string, acc: string[] = []): string[] {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFilesRecursive(full, acc);
    } else if (entry.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

export function addDoc(
  workspaceRoot: string,
  sourcePath: string,
  options: { name?: string; repos?: string[]; modelIds?: string[]; force?: boolean } = {}
): { destRelativePath: string; sha256: string } {
  const resolvedSrc = path.resolve(sourcePath);
  if (!fs.existsSync(resolvedSrc) || !fs.statSync(resolvedSrc).isFile()) {
    throw new ArchdiffError(
      'DOC_SOURCE_NOT_FOUND',
      `Document file not found: ${resolvedSrc}`,
      EXIT_CODES.INVALID_INPUT,
      'Provide a valid path to a markdown or text design note.'
    );
  }

  const config = readConfig(workspaceRoot);
  const docsRoot = path.join(workspaceRoot, config.docs.dir);
  fs.mkdirSync(docsRoot, { recursive: true });

  const relName = (options.name?.trim() || path.basename(resolvedSrc)).replace(/^\/+/, '');
  const destFull = path.resolve(docsRoot, relName);
  if (!destFull.startsWith(docsRoot + path.sep) && destFull !== docsRoot) {
    throw new ArchdiffError(
      'INVALID_DOC_NAME',
      `Document destination escapes ${config.docs.dir}: ${relName}`,
      EXIT_CODES.INVALID_INPUT,
      'Use a relative path inside docs/context/.'
    );
  }

  if (fs.existsSync(destFull) && !options.force) {
    throw new ArchdiffError(
      'DOC_ALREADY_EXISTS',
      `Document already exists at ${config.docs.dir}/${relName}.`,
      EXIT_CODES.INVALID_INPUT,
      'Pass --force to overwrite or --name <new-name> to store under a different name.'
    );
  }

  fs.mkdirSync(path.dirname(destFull), { recursive: true });
  fs.copyFileSync(resolvedSrc, destFull);
  const posixRel = toPosixRelative(docsRoot, destFull);
  const sha256 = sha256File(destFull);

  if (options.repos?.length || options.modelIds?.length || !config.docs.associations[posixRel]) {
    config.docs.associations[posixRel] = {
      path: posixRel,
      repos: options.repos ?? config.docs.associations[posixRel]?.repos ?? [],
      modelIds: options.modelIds ?? config.docs.associations[posixRel]?.modelIds ?? []
    };
    writeConfig(workspaceRoot, config);
  }

  return {
    destRelativePath: posixRel,
    sha256
  };
}

export function scanDocs(
  workspaceRoot: string,
  config: ArchdiffConfig,
  tracking: TrackingFile
): DocStatusSummary[] {
  const docsRoot = path.join(workspaceRoot, config.docs.dir);
  const files = walkFilesRecursive(docsRoot);
  const onDisk = new Map<string, string>();

  for (const fullPath of files) {
    const rel = toPosixRelative(docsRoot, fullPath);
    onDisk.set(rel, sha256File(fullPath));
  }

  const allPaths = new Set<string>([...onDisk.keys(), ...Object.keys(tracking.docs)]);
  const results: DocStatusSummary[] = [];

  for (const rel of Array.from(allPaths).sort()) {
    const currentHash = onDisk.get(rel) ?? null;
    const prevHash = tracking.docs[rel]?.sha256 ?? null;
    const assoc = config.docs.associations[rel];

    let status: DocStatusSummary['status'] = 'unchanged';
    if (currentHash && !prevHash) status = 'added';
    else if (!currentHash && prevHash) status = 'removed';
    else if (currentHash && prevHash && currentHash !== prevHash) status = 'modified';

    results.push({
      path: rel,
      status,
      sha256: currentHash,
      previousSha256: prevHash,
      repos: assoc?.repos ?? [],
      modelIds: assoc?.modelIds ?? []
    });
  }

  return results;
}

export function snapshotDocToRun(
  workspaceRoot: string,
  config: ArchdiffConfig,
  runId: string,
  relPath: string
): string | null {
  const srcFull = path.join(workspaceRoot, config.docs.dir, relPath);
  if (!fs.existsSync(srcFull)) return null;
  const runDocsDir = path.join(workspacePaths(workspaceRoot).runsDir, runId, 'docs');
  const destFull = path.join(runDocsDir, relPath);
  fs.mkdirSync(path.dirname(destFull), { recursive: true });
  fs.copyFileSync(srcFull, destFull);
  return path.relative(workspaceRoot, destFull).split(path.sep).join('/');
}
