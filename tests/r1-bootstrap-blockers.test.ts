import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listTreeAtSha } from '../src/core/git.js';
import { checkSync, planSync, readSync } from '../src/core/sync.js';
import { commitFiles, initGitRepo, makeTempDir, parseCliJson, runCli } from './helpers.js';

const tempDirs: Array<{ dir: string; cleanupPerms?: string[] }> = [];

afterEach(() => {
  for (const entry of tempDirs.splice(0)) {
    for (const p of entry.cleanupPerms ?? []) {
      try {
        if (fs.existsSync(p)) fs.chmodSync(p, 0o755);
      } catch {
        // ignore
      }
    }
    fs.rmSync(entry.dir, { recursive: true, force: true });
  }
});

describe('R1 bootstrap blockers', () => {
  it('Blocker 1: documents ChangeBriefSchema in SKILL.md, provides sync template, and formats Zod validation errors', () => {
    const base = makeTempDir();
    tempDirs.push({ dir: base });

    const repoDir = path.join(base, 'app');
    const wsDir = path.join(base, 'ws');
    const notePath = path.join(base, 'design.md');
    const sha1 = initGitRepo(repoDir, { 'src/index.ts': 'export const app = 1;\n' });
    fs.writeFileSync(notePath, '# Design\nInitial architecture.\n', 'utf-8');

    expect(runCli(['init', wsDir, '--name', 'b1', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'app', repoDir, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['doc', 'add', notePath, '--json'], wsDir).exitCode).toBe(0);

    // Shipped SKILL.md contains exact ChangeBriefSchema fields and template guidance
    const skillText = fs.readFileSync(path.join(wsDir, '.agents', 'skills', 'archdiff-sync', 'SKILL.md'), 'utf-8');
    expect(skillText).toContain('inputType');
    expect(skillText).toContain('architecture-overview');
    expect(skillText).toContain('"kind": "file"');
    expect(skillText).toContain('c4ad sync template');

    const planRes = runCli(['sync', 'plan', '--json'], wsDir);
    expect(planRes.exitCode).toBe(0);
    const docSha = parseCliJson<{ plan: { docs: Array<{ sha256: string }> } }>(planRes).data!.plan.docs[0]!.sha256;

    // Plain stdout `c4ad sync template R1` prints valid JSON skeleton
    const plainTpl = runCli(['sync', 'template', 'R1'], wsDir);
    expect(plainTpl.exitCode).toBe(0);
    const plainJson = JSON.parse(plainTpl.stdout) as {
      runId: string;
      kind: string;
      inputOutcomes: Array<{ inputType: string; id: string; evidence: unknown[] }>;
      findings: Array<{ kind: string }>;
    };
    expect(plainJson.runId).toBe('R1');
    expect(plainJson.kind).toBe('bootstrap');
    expect(plainJson.inputOutcomes).toEqual([
      { inputType: 'repo', id: 'app', status: 'updated', reason: '', evidence: [{ kind: 'commit', repo: 'app', sha: sha1 }] },
      { inputType: 'doc', id: 'design.md', status: 'updated', reason: '', evidence: [{ kind: 'doc', path: 'design.md', sha256: docSha }] }
    ]);
    expect(plainJson.findings[0]?.kind).toBe('architecture-overview');

    // JSON mode + --write writes draft-report.json
    const writeRes = runCli(['sync', 'template', 'R1', '--write', '--json'], wsDir);
    expect(writeRes.exitCode).toBe(0);
    expect(parseCliJson<{ written: boolean }>(writeRes).data?.written).toBe(true);
    const draftPath = path.join(wsDir, '.archdiff', 'runs', 'R1', 'draft-report.json');
    expect(fs.existsSync(draftPath)).toBe(true);

    // Refuses overwrite without --force, succeeds with --force
    const noForceRes = runCli(['sync', 'template', 'R1', '--write', '--json'], wsDir);
    expect(noForceRes.exitCode).toBe(2);
    expect(parseCliJson(noForceRes).error?.code).toBe('DRAFT_REPORT_EXISTS');
    expect(runCli(['sync', 'template', 'R1', '--write', '--force', '--json'], wsDir).exitCode).toBe(0);

    // Unedited template fails sync check with concise Zod path diagnostics + template hint
    const checkFail = runCli(['sync', 'check', 'R1', '--json'], wsDir);
    expect(checkFail.exitCode).toBe(4);
    const checkData = parseCliJson<{ diagnostics: Array<{ code: string; message: string; nextAction?: string }> }>(checkFail).data!;
    const invalidDiag = checkData.diagnostics.find((d) => d.code === 'INVALID_DRAFT_REPORT');
    expect(invalidDiag).toBeDefined();
    expect(invalidDiag?.message).toContain('headline:');
    expect(invalidDiag?.nextAction).toContain('c4ad sync template R1');
  });

  it('Blocker 2: supports --depth, --dirs-only, and raised --max-lines cap on large trees', () => {
    const base = makeTempDir();
    tempDirs.push({ dir: base });

    const repoDir = path.join(base, 'mono');
    const wsDir = path.join(base, 'ws');

    const files: Record<string, string> = {
      'README.md': '# Mono\n',
      'packages/core/src/index.ts': 'export const c = 1;\n',
      'packages/cli/src/index.ts': 'export const cli = 1;\n',
      'services/auth/deep/nested/handler.ts': 'export const auth = 1;\n'
    };
    for (let i = 0; i < 560; i++) {
      files[`packages/bulk/file-${String(i).padStart(3, '0')}.ts`] = `export const n${i} = ${i};\n`;
    }
    const sha1 = initGitRepo(repoDir, files);

    expect(runCli(['init', wsDir, '--name', 'b2', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'mono', repoDir, '--json'], wsDir).exitCode).toBe(0);
    planSync(wsDir);

    // --depth 1 returns only top-level files and directories
    const depth1 = listTreeAtSha(repoDir, sha1, undefined, { depth: 1 });
    expect(depth1.map((e) => `${e.type}:${e.path}`).sort()).toEqual([
      'blob:README.md',
      'tree:packages',
      'tree:services'
    ]);

    // --dirs-only --depth 2 returns only directories up to depth 2
    const dirsDepth2 = listTreeAtSha(repoDir, sha1, undefined, { dirsOnly: true, depth: 2 });
    expect(dirsDepth2.every((e) => e.type === 'tree')).toBe(true);
    expect(dirsDepth2.map((e) => e.path).sort()).toEqual([
      'packages',
      'packages/bulk',
      'packages/cli',
      'packages/core',
      'services',
      'services/auth'
    ]);

    // --path packages --depth 1 lists immediate children of packages (not packages itself)
    const pkgDepth1 = listTreeAtSha(repoDir, sha1, 'packages', { depth: 1 });
    expect(pkgDepth1.map((e) => e.path).sort()).toEqual([
      'packages/bulk',
      'packages/cli',
      'packages/core'
    ]);

    // --path packages --dirs-only lists subdirectories under packages
    const pkgDirs = listTreeAtSha(repoDir, sha1, 'packages', { dirsOnly: true });
    expect(pkgDirs.every((e) => e.type === 'tree')).toBe(true);
    expect(pkgDirs.map((e) => e.path)).not.toContain('packages');
    expect(pkgDirs.map((e) => e.path)).toContain('packages/core/src');

    // Default --tree remains capped at 500 with nextCursor
    const defaultTreeRes = runCli(['sync', 'read', 'R1', '--repo', 'mono', '--tree', '--json'], wsDir);
    expect(defaultTreeRes.exitCode).toBe(0);
    const defaultTree = parseCliJson<{ totalEntries: number; entries: unknown[]; truncated: boolean; nextCursor: string | null }>(defaultTreeRes).data!;
    expect(defaultTree.totalEntries).toBeGreaterThan(560);
    expect(defaultTree.entries).toHaveLength(500);
    expect(defaultTree.truncated).toBe(true);
    expect(defaultTree.nextCursor).toBe('500:0');

    // --max-lines 600 returns all >560 entries in a single call
    const largeTreeRes = runCli(['sync', 'read', 'R1', '--repo', 'mono', '--tree', '--max-lines', '600', '--json'], wsDir);
    expect(largeTreeRes.exitCode).toBe(0);
    const largeTree = parseCliJson<{ totalEntries: number; entries: unknown[]; truncated: boolean; nextCursor: string | null }>(largeTreeRes).data!;
    expect(largeTree.entries).toHaveLength(largeTree.totalEntries);
    expect(largeTree.truncated).toBe(false);
    expect(largeTree.nextCursor).toBeNull();

    // CLI --dirs-only --depth 2 with pagination cursor
    const cliDirsPage1 = runCli(['sync', 'read', 'R1', '--repo', 'mono', '--tree', '--dirs-only', '--depth', '2', '--max-lines', '4', '--json'], wsDir);
    expect(cliDirsPage1.exitCode).toBe(0);
    const page1 = parseCliJson<{ entries: Array<{ path: string }>; truncated: boolean; nextCursor: string | null }>(cliDirsPage1).data!;
    expect(page1.entries).toHaveLength(4);
    expect(page1.truncated).toBe(true);
    const page2 = readSync(wsDir, 'R1', { repo: 'mono', tree: true, dirsOnly: true, depth: 2, cursor: page1.nextCursor! });
    expect('entries' in page2 && page2.entries).toHaveLength(2);
  });

  it('Blocker 3: distinguishes inaccessible checkouts and external sandbox-hidden checkouts from missing links', () => {
    const base = makeTempDir();
    const repoDir = path.join(base, 'ext-repo');
    const wsDir = path.join(base, 'ws');
    tempDirs.push({ dir: base, cleanupPerms: [repoDir] });

    const sha1 = initGitRepo(repoDir, { 'src/index.ts': 'export const ok = true;\n' });
    expect(runCli(['init', wsDir, '--name', 'b3', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'app', repoDir, '--json'], wsDir).exitCode).toBe(0);
    const plan = planSync(wsDir).plan!;

    fs.writeFileSync(
      path.join(wsDir, 'model', 'system.c4'),
      `model {
  user = actor 'User'
  app = system 'App' {
    api = container 'API' { description 'API' }
  }
  user -> app.api 'Uses'
}
`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(wsDir, 'model', 'views.c4'),
      `views {
  view index {
    title 'System Landscape'
    include *, app.*
    autoLayout TopBottom
  }
  view recent_changes {
    title 'Latest Architectural Changes'
    include * where tag is #added or tag is #modified
    autoLayout LeftRight
  }
}
`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(wsDir, plan.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'R1',
        generatedAt: new Date().toISOString(),
        kind: 'bootstrap',
        headline: 'Baseline',
        summary: 'Baseline app.',
        inputOutcomes: [
          {
            inputType: 'repo',
            id: 'app',
            status: 'updated',
            reason: 'Mapped baseline',
            evidence: [{ kind: 'file', repo: 'app', sha: sha1, path: 'src/index.ts' }]
          }
        ],
        findings: [
          {
            id: 'F1',
            title: 'App',
            kind: 'architecture-overview',
            observedFacts: ['App exists'],
            affectedModelIds: ['app.api'],
            evidence: [{ kind: 'commit', repo: 'app', sha: sha1 }]
          }
        ],
        changedModelIds: { added: [], modified: [], removed: [] },
        coverage: { reviewedPaths: ['src/index.ts'], limits: ['Entrypoint only'] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );

    // 1. Permission-denied checkout (skip chmod assertions only if running as root where 0o000 is still readable)
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (!isRoot) {
      fs.chmodSync(repoDir, 0o000);
      try {
        const statusRes = runCli(['status', '--json'], wsDir);
        expect(statusRes.exitCode).toBe(0);
        const statusRepo = parseCliJson<{ repos: Array<{ alias: string; state: string; nextAction: string | null }> }>(statusRes).data!.repos[0]!;
        expect(statusRepo.state).toBe('blocked-inaccessible-repo');
        expect(statusRepo.nextAction).toContain('sandbox');

        const readRes = runCli(['sync', 'read', 'R1', '--repo', 'app', '--tree', '--json'], wsDir);
        expect(readRes.exitCode).toBe(3);
        expect(parseCliJson(readRes).error?.code).toBe('REPO_PATH_INACCESSIBLE');
        expect(parseCliJson(readRes).error?.nextAction).not.toContain('repo relink');

        const checkRes = runCli(['sync', 'check', 'R1', '--json'], wsDir);
        expect(checkRes.exitCode).toBe(3);
        const checkJson = parseCliJson<{ diagnostics: Array<{ code: string }> }>(checkRes);
        expect(checkJson.error?.code).toBe('REPO_CHECKOUT_INACCESSIBLE');
        expect(checkJson.data?.diagnostics.filter((d) => d.code === 'REPO_CHECKOUT_INACCESSIBLE')).toHaveLength(1);
      } finally {
        fs.chmodSync(repoDir, 0o755);
      }

      // Pass check while accessible, then revoke perms before finish
      expect(runCli(['sync', 'check', 'R1', '--json'], wsDir).exitCode).toBe(0);
      fs.chmodSync(repoDir, 0o000);
      try {
        const finishRes = runCli(['sync', 'finish', 'R1', '--json'], wsDir);
        expect(finishRes.exitCode).toBe(3);
        expect(parseCliJson(finishRes).error?.code).toBe('REPO_CHECKOUT_INACCESSIBLE');
      } finally {
        fs.chmodSync(repoDir, 0o755);
      }
    }

    // 2. Missing external checkout gives sandbox-aware guidance and deduplicates diagnostics across evidence refs
    fs.rmSync(repoDir, { recursive: true, force: true });
    const missingRead = runCli(['sync', 'read', 'R1', '--repo', 'app', '--tree', '--json'], wsDir);
    expect(missingRead.exitCode).toBe(3);
    expect(parseCliJson(missingRead).error?.code).toBe('REPO_PATH_NOT_FOUND');
    expect(parseCliJson(missingRead).error?.nextAction).toContain('workspace-scoped sandbox');

    const missingCheck = runCli(['sync', 'check', 'R1', '--json'], wsDir);
    expect(missingCheck.exitCode).toBe(3);
    const missingCheckJson = parseCliJson<{ diagnostics: Array<{ code: string; nextAction?: string }> }>(missingCheck);
    expect(missingCheckJson.error?.code).toBe('MISSING_REPO_CHECKOUT');
    expect(missingCheckJson.data?.diagnostics.filter((d) => d.code === 'MISSING_REPO_CHECKOUT')).toHaveLength(1);
    expect(missingCheckJson.data?.diagnostics[0]?.nextAction).toContain('workspace-scoped sandbox');
  });

  it('Blocker 4: surfaces mixed stale/checkout and validation categories in sync check --json top-level error', () => {
    const base = makeTempDir();
    tempDirs.push({ dir: base });

    const repoDir = path.join(base, 'ext-repo');
    const wsDir = path.join(base, 'ws');
    const notePath = path.join(base, 'note.md');
    initGitRepo(repoDir, { 'src/index.ts': 'export const ok = true;\n' });
    fs.writeFileSync(notePath, '# Note\nInitial.\n', 'utf-8');

    expect(runCli(['init', wsDir, '--name', 'b4', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'app', repoDir, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['doc', 'add', notePath, '--json'], wsDir).exitCode).toBe(0);
    const plan = planSync(wsDir).plan!;

    // Pure validation error -> VALIDATION_FAILED (exit 4)
    fs.writeFileSync(path.join(wsDir, plan.draftReportPath), JSON.stringify({ bad: true }), 'utf-8');
    const pureValidation = runCli(['sync', 'check', 'R1', '--json'], wsDir);
    expect(pureValidation.exitCode).toBe(4);
    expect(parseCliJson(pureValidation).error?.code).toBe('VALIDATION_FAILED');

    // Mixed MISSING_REPO_CHECKOUT + INVALID_DRAFT_REPORT -> CHECK_FAILED_MULTIPLE (exit 3)
    fs.rmSync(repoDir, { recursive: true, force: true });
    const mixedRes = runCli(['sync', 'check', 'R1', '--json'], wsDir);
    expect(mixedRes.exitCode).toBe(3);
    const mixedJson = parseCliJson(mixedRes);
    expect(mixedJson.error?.code).toBe('CHECK_FAILED_MULTIPLE');
    expect(mixedJson.error?.message).toContain('MISSING_REPO_CHECKOUT');
    expect(mixedJson.error?.message).toContain('INVALID_DRAFT_REPORT');
    expect(mixedJson.error?.nextAction).toContain('c4ad repo relink app');
    expect(mixedJson.error?.nextAction).toContain('c4ad sync template R1');

    // Pure stale doc check -> RUN_STALE (exit 3)
    const repo2 = path.join(base, 'repo2');
    const ws2 = path.join(base, 'ws2');
    const sha2 = initGitRepo(repo2, { 'src/index.ts': 'export const x = 1;\n' });
    const note2 = path.join(base, 'note2.md');
    fs.writeFileSync(note2, '# Note 2\n', 'utf-8');
    expect(runCli(['init', ws2, '--name', 'b4-stale', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'app', repo2, '--json'], ws2).exitCode).toBe(0);
    expect(runCli(['doc', 'add', note2, '--json'], ws2).exitCode).toBe(0);
    const plan2 = planSync(ws2).plan!;
    fs.writeFileSync(path.join(ws2, 'docs', 'context', 'note2.md'), '# Edited\n', 'utf-8');
    fs.writeFileSync(
      path.join(ws2, plan2.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'R1',
        generatedAt: new Date().toISOString(),
        kind: 'bootstrap',
        headline: 'H',
        summary: 'S',
        inputOutcomes: [
          { inputType: 'repo', id: 'app', status: 'updated', reason: 'ok', evidence: [{ kind: 'commit', repo: 'app', sha: sha2 }] },
          { inputType: 'doc', id: 'note2.md', status: 'updated', reason: 'ok', evidence: [{ kind: 'doc', path: 'note2.md', sha256: plan2.docs[0]!.sha256! }] }
        ],
        findings: [],
        changedModelIds: { added: [], modified: [], removed: [] },
        coverage: { reviewedPaths: [], limits: ['Entrypoint only'] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );
    const pureStale = checkSync(ws2, 'R1');
    expect(pureStale.exitCode).toBe(3);
    const pureStaleCli = runCli(['sync', 'check', 'R1', '--json'], ws2);
    expect(pureStaleCli.exitCode).toBe(3);
    expect(parseCliJson(pureStaleCli).error?.code).toBe('RUN_STALE');
  });
});
