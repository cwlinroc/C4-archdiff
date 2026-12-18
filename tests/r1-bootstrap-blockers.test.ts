import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { listTreeAtSha } from '../src/core/git.js';
import { buildDraftReportTemplate, checkSync, finishSync, planSync, readSync } from '../src/core/sync.js';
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

    // Authoring guidance covers blocked outcomes, reviewing generated updated statuses, and coverage.limits
    expect(skillText).toContain('"blocked"');
    expect(skillText).toContain('starting placeholder');
    expect(skillText).toContain('MISSING_COVERAGE_LIMITS');
  });

  it('Blocker 1 follow-up: guards template write destination, enforces run state, and uses fromSha for deletions', () => {
    const base = makeTempDir();
    tempDirs.push({ dir: base });

    const repoDir = path.join(base, 'app');
    const wsDir = path.join(base, 'ws');
    const sha1 = initGitRepo(repoDir, {
      'src/index.ts': 'export const app = 1;\n',
      'src/legacy.ts': 'export const legacy = true;\n'
    });

    expect(runCli(['init', wsDir, '--name', 'b1-follow', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'app', repoDir, '--json'], wsDir).exitCode).toBe(0);
    const plan1 = planSync(wsDir).plan!;

    // Invalid runId rejected before lookup
    expect(() => buildDraftReportTemplate(wsDir, '../outside', { write: true })).toThrow(/INVALID_RUN_ID|Invalid run ID/);

    // Tampered plan.draftReportPath rejected in both --write and --write --force without touching unrelated file
    const plan1Path = path.join(wsDir, '.archdiff', 'runs', 'R1', 'plan.json');
    const originalPlanRaw = fs.readFileSync(plan1Path, 'utf-8');
    const unrelatedFile = path.join(base, 'unrelated.json');
    fs.writeFileSync(unrelatedFile, '{"keep":true}\n', 'utf-8');
    const tamperedPlan = { ...JSON.parse(originalPlanRaw), draftReportPath: '../unrelated.json' };
    fs.writeFileSync(plan1Path, JSON.stringify(tamperedPlan, null, 2), 'utf-8');

    const badWrite = runCli(['sync', 'template', 'R1', '--write', '--json'], wsDir);
    expect(badWrite.exitCode).toBe(2);
    expect(parseCliJson(badWrite).error?.code).toBe('INVALID_DRAFT_REPORT_PATH');
    const badForce = runCli(['sync', 'template', 'R1', '--write', '--force', '--json'], wsDir);
    expect(badForce.exitCode).toBe(2);
    expect(parseCliJson(badForce).error?.code).toBe('INVALID_DRAFT_REPORT_PATH');
    expect(fs.readFileSync(unrelatedFile, 'utf-8')).toBe('{"keep":true}\n');

    // Tampered plan.runId rejected
    fs.writeFileSync(plan1Path, JSON.stringify({ ...JSON.parse(originalPlanRaw), runId: 'R2' }, null, 2), 'utf-8');
    expect(runCli(['sync', 'template', 'R1', '--write', '--json'], wsDir).exitCode).toBe(3);
    fs.writeFileSync(plan1Path, originalPlanRaw, 'utf-8');

    // Symlinked draft-report.json rejected in both --write and --write --force
    const draft1Path = path.join(wsDir, plan1.draftReportPath);
    fs.symlinkSync(unrelatedFile, draft1Path);
    expect(runCli(['sync', 'template', 'R1', '--write', '--json'], wsDir).exitCode).toBe(2);
    expect(runCli(['sync', 'template', 'R1', '--write', '--force', '--json'], wsDir).exitCode).toBe(2);
    expect(fs.readFileSync(unrelatedFile, 'utf-8')).toBe('{"keep":true}\n');
    fs.rmSync(draft1Path, { force: true });

    // Complete R1, pass check, then test forced overwrite invalidates checked state
    fs.writeFileSync(
      draft1Path,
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
            affectedModelIds: [],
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
    expect(runCli(['sync', 'check', 'R1', '--json'], wsDir).exitCode).toBe(0);

    // Forced overwrite resets checked state to planned
    expect(runCli(['sync', 'template', 'R1', '--write', '--force', '--json'], wsDir).exitCode).toBe(0);
    const showAfterForce = parseCliJson<{ state: { status: string }; nextAction: string }>(
      runCli(['sync', 'show', 'R1', '--json'], wsDir)
    ).data!;
    expect(showAfterForce.state.status).toBe('planned');
    expect(showAfterForce.nextAction).toContain('sync check R1');
    const finishAfterForce = runCli(['sync', 'finish', 'R1', '--json'], wsDir);
    expect(finishAfterForce.exitCode).toBe(3);
    expect(parseCliJson(finishAfterForce).error?.code).toBe('RUN_NOT_CHECKED');

    // Restore valid draft, check, and finish R1
    fs.writeFileSync(
      draft1Path,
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
            affectedModelIds: [],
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
    expect(runCli(['sync', 'check', 'R1', '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['sync', 'finish', 'R1', '--json'], wsDir).exitCode).toBe(0);

    // Finished run refuses template --write --force, even if local state.json is tampered back to planned
    const state1Path = path.join(wsDir, '.archdiff', 'runs', 'R1', 'state.json');
    const savedDraft1 = fs.readFileSync(draft1Path, 'utf-8');
    fs.writeFileSync(state1Path, JSON.stringify({ ...JSON.parse(fs.readFileSync(state1Path, 'utf-8')), status: 'planned' }, null, 2), 'utf-8');
    const finishedWrite = runCli(['sync', 'template', 'R1', '--write', '--force', '--json'], wsDir);
    expect(finishedWrite.exitCode).toBe(3);
    expect(parseCliJson(finishedWrite).error?.code).toBe('RUN_ALREADY_FINISHED');
    expect(fs.readFileSync(draft1Path, 'utf-8')).toBe(savedDraft1);
    // Stdout preview remains available
    expect(runCli(['sync', 'template', 'R1'], wsDir).exitCode).toBe(0);

    // Deletion-only diff: starter evidence cites fromSha so filling only text fields passes check
    fs.rmSync(path.join(repoDir, 'src', 'legacy.ts'));
    execFileSync('git', ['-C', repoDir, 'add', '-A'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'remove legacy'], { stdio: 'ignore' });
    const plan2 = planSync(wsDir).plan!;
    expect(plan2.runId).toBe('R2');

    const tpl2 = buildDraftReportTemplate(wsDir, 'R2', { write: true }).template;
    expect(tpl2.findings[0]?.evidence[0]).toEqual({
      kind: 'file',
      repo: 'app',
      sha: sha1,
      path: 'src/legacy.ts'
    });
    tpl2.headline = 'Remove legacy module';
    tpl2.summary = 'Deleted unused legacy.ts.';
    tpl2.inputOutcomes[0]!.reason = 'Removed legacy.ts without model impact.';
    tpl2.findings[0]!.title = 'Legacy module removed';
    tpl2.findings[0]!.observedFacts = ['src/legacy.ts was deleted.'];
    fs.writeFileSync(path.join(wsDir, plan2.draftReportPath), JSON.stringify(tpl2, null, 2), 'utf-8');
    expect(runCli(['sync', 'check', 'R2', '--json'], wsDir).exitCode).toBe(0);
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

    // Equivalent path spellings return identical results
    const normA = listTreeAtSha(repoDir, sha1, 'packages', { dirsOnly: true, depth: 1 }).map((e) => e.path);
    const normB = listTreeAtSha(repoDir, sha1, './packages/./', { dirsOnly: true, depth: 1 }).map((e) => e.path);
    const normC = listTreeAtSha(repoDir, sha1, 'packages//.', { dirsOnly: true, depth: 1 }).map((e) => e.path);
    expect(normB).toEqual(normA);
    expect(normC).toEqual(normA);

    // Submodule (160000 commit) is excluded from --dirs-only but included when --dirs-only is false
    execFileSync('git', ['-C', repoDir, 'update-index', '--add', '--cacheinfo', `160000,${sha1},packages/submod`], {
      stdio: 'ignore'
    });
    execFileSync('git', ['-C', repoDir, 'commit', '-m', 'add submodule'], { stdio: 'ignore' });
    const subSha = execFileSync('git', ['-C', repoDir, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
    const dirsBounded = listTreeAtSha(repoDir, subSha, undefined, { dirsOnly: true, depth: 2 });
    expect(dirsBounded.every((e) => e.type === 'tree')).toBe(true);
    expect(dirsBounded.map((e) => e.path)).not.toContain('packages/submod');
    const dirsUnbounded = listTreeAtSha(repoDir, subSha, 'packages', { dirsOnly: true });
    expect(dirsUnbounded.every((e) => e.type === 'tree')).toBe(true);
    expect(dirsUnbounded.map((e) => e.path)).not.toContain('packages/submod');
    const withSubmod = listTreeAtSha(repoDir, subSha, 'packages', { depth: 1 });
    expect(withSubmod.some((e) => e.path === 'packages/submod' && e.type === 'commit')).toBe(true);
  });

  it('Blocker 2 follow-up: walks bounded depth without -r and streams >20 MiB listings without ENOBUFS', () => {
    const base = makeTempDir();
    tempDirs.push({ dir: base });

    const repoDir = path.join(base, 'huge');
    const wsDir = path.join(base, 'ws');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['-C', repoDir, 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'config', 'user.name', 'Test'], { stdio: 'ignore' });

    const blobSha = execFileSync('git', ['-C', repoDir, 'hash-object', '-w', '--stdin'], {
      input: 'x\n',
      encoding: 'utf-8'
    }).trim();
    const leafTreeSha = execFileSync('git', ['-C', repoDir, 'mktree'], {
      input: `100644 blob ${blobSha}\tfile.txt\n`,
      encoding: 'utf-8'
    }).trim();

    const longName = 'd'.repeat(55);
    const midLines = Array.from({ length: 70 }, (_, i) => `040000 tree ${leafTreeSha}\t${longName}-leaf-${String(i).padStart(2, '0')}\n`).join('');
    const midTreeSha = execFileSync('git', ['-C', repoDir, 'mktree'], { input: midLines, encoding: 'utf-8' }).trim();

    const topLines = Array.from({ length: 25 }, (_, i) => `040000 tree ${midTreeSha}\t${longName}-mid-${String(i).padStart(2, '0')}\n`).join('');
    const topTreeSha = execFileSync('git', ['-C', repoDir, 'mktree'], { input: topLines, encoding: 'utf-8' }).trim();

    const rootLines = Array.from({ length: 60 }, (_, i) => `040000 tree ${topTreeSha}\t${longName}-top-${String(i).padStart(2, '0')}\n`).join('');
    const rootTreeSha = execFileSync('git', ['-C', repoDir, 'mktree'], { input: rootLines, encoding: 'utf-8' }).trim();

    const commitSha = execFileSync('git', ['-C', repoDir, 'commit-tree', rootTreeSha, '-m', 'huge tree'], {
      encoding: 'utf-8'
    }).trim();
    execFileSync('git', ['-C', repoDir, 'update-ref', 'refs/heads/main', commitSha], { stdio: 'ignore' });
    execFileSync('git', ['-C', repoDir, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'ignore' });

    expect(runCli(['init', wsDir, '--name', 'huge-ws', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'huge', repoDir, '--json'], wsDir).exitCode).toBe(0);
    planSync(wsDir);

    // Bounded depth 1 returns all 60 top-level directories without hitting the 20 MiB buffer limit
    const depth1Res = runCli(['sync', 'read', 'R1', '--repo', 'huge', '--tree', '--dirs-only', '--depth', '1', '--json'], wsDir);
    expect(depth1Res.exitCode).toBe(0);
    const depth1Data = parseCliJson<{ totalEntries: number; entries: Array<{ path: string }> }>(depth1Res).data!;
    expect(depth1Data.totalEntries).toBe(60);
    expect(depth1Data.entries).toHaveLength(60);

    // Unbounded --dirs-only streams >20 MiB output without ENOBUFS and paginates accurately
    const streamRes = runCli(['sync', 'read', 'R1', '--repo', 'huge', '--tree', '--dirs-only', '--max-lines', '10', '--json'], wsDir);
    expect(streamRes.exitCode).toBe(0);
    const streamData = parseCliJson<{ totalEntries: number; entries: unknown[]; truncated: boolean }>(streamRes).data!;
    expect(streamData.totalEntries).toBe(60 + 60 * 25 + 60 * 25 * 70);
    expect(streamData.entries).toHaveLength(10);
    expect(streamData.truncated).toBe(true);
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

  it('Blocker 3 follow-up: detects inaccessible .git metadata, loose objects, and worktrees, and deduplicates by repo alias', () => {
    const base = makeTempDir();
    const repoDir = path.join(base, 'ext-repo');
    const wsDir = path.join(base, 'ws');
    const dotGit = path.join(repoDir, '.git');
    const objectsDir = path.join(dotGit, 'objects');
    tempDirs.push({ dir: base, cleanupPerms: [repoDir, dotGit, objectsDir] });

    const sha1 = initGitRepo(repoDir, { 'src/index.ts': 'export const ok = true;\n' });
    const objFile = path.join(objectsDir, sha1.slice(0, 2), sha1.slice(2));
    if (fs.existsSync(objFile)) tempDirs[tempDirs.length - 1]!.cleanupPerms!.push(objFile);

    expect(runCli(['init', wsDir, '--name', 'b3-follow', '--json'], base).exitCode).toBe(0);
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

    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (!isRoot) {
      expect(runCli(['sync', 'check', 'R1', '--json'], wsDir).exitCode).toBe(0);

      // 1a. .git mode 0444 (readable but non-traversable)
      fs.chmodSync(dotGit, 0o444);
      try {
        const s = parseCliJson<{ repos: Array<{ state: string }> }>(runCli(['status', '--json'], wsDir)).data!.repos[0]!;
        expect(s.state).toBe('blocked-inaccessible-repo');
        expect(parseCliJson(runCli(['sync', 'read', 'R1', '--repo', 'app', '--tree', '--json'], wsDir)).error?.code).toBe('REPO_PATH_INACCESSIBLE');
        expect(parseCliJson(runCli(['sync', 'finish', 'R1', '--json'], wsDir)).error?.code).toBe('REPO_CHECKOUT_INACCESSIBLE');
        expect(parseCliJson(runCli(['sync', 'check', 'R1', '--json'], wsDir)).error?.code).toBe('REPO_CHECKOUT_INACCESSIBLE');
      } finally {
        fs.chmodSync(dotGit, 0o755);
      }

      // 1b. .git/objects mode 0000
      expect(runCli(['sync', 'check', 'R1', '--json'], wsDir).exitCode).toBe(0);
      fs.chmodSync(objectsDir, 0o000);
      try {
        const s = parseCliJson<{ repos: Array<{ state: string }> }>(runCli(['status', '--json'], wsDir)).data!.repos[0]!;
        expect(s.state).toBe('blocked-inaccessible-repo');
        expect(parseCliJson(runCli(['sync', 'read', 'R1', '--repo', 'app', '--tree', '--json'], wsDir)).error?.code).toBe('REPO_PATH_INACCESSIBLE');
        expect(parseCliJson(runCli(['sync', 'finish', 'R1', '--json'], wsDir)).error?.code).toBe('REPO_CHECKOUT_INACCESSIBLE');
        expect(parseCliJson(runCli(['sync', 'check', 'R1', '--json'], wsDir)).error?.code).toBe('REPO_CHECKOUT_INACCESSIBLE');
      } finally {
        fs.chmodSync(objectsDir, 0o755);
      }

      // 1c. Loose commit object file mode 0000 preserves Git permission failure
      if (fs.existsSync(objFile)) {
        expect(runCli(['sync', 'check', 'R1', '--json'], wsDir).exitCode).toBe(0);
        fs.chmodSync(objFile, 0o000);
        try {
          expect(parseCliJson(runCli(['sync', 'read', 'R1', '--repo', 'app', '--tree', '--json'], wsDir)).error?.code).toBe('REPO_PATH_INACCESSIBLE');
          expect(parseCliJson(runCli(['sync', 'finish', 'R1', '--json'], wsDir)).error?.code).toBe('REPO_CHECKOUT_INACCESSIBLE');
          expect(parseCliJson(runCli(['sync', 'check', 'R1', '--json'], wsDir)).error?.code).toBe('REPO_CHECKOUT_INACCESSIBLE');
        } finally {
          fs.chmodSync(objFile, 0o444);
        }
        expect(runCli(['sync', 'check', 'R1', '--json'], wsDir).exitCode).toBe(0);
      }

      // 1d. Git worktree (.git file) with inaccessible main .git/objects
      const wtDir = path.join(base, 'ext-wt');
      execFileSync('git', ['-C', repoDir, 'worktree', 'add', wtDir, '-b', 'wt-branch'], { stdio: 'ignore' });
      const wsWt = path.join(base, 'ws-wt');
      expect(runCli(['init', wsWt, '--name', 'b3-wt', '--json'], base).exitCode).toBe(0);
      expect(runCli(['repo', 'add', 'app', wtDir, '--json'], wsWt).exitCode).toBe(0);
      const wtPlan = planSync(wsWt).plan!;
      fs.writeFileSync(
        path.join(wsWt, wtPlan.draftReportPath),
        JSON.stringify({
          schemaVersion: 1,
          runId: 'R1',
          generatedAt: new Date().toISOString(),
          kind: 'bootstrap',
          headline: 'Baseline',
          summary: 'Baseline app.',
          inputOutcomes: [{ inputType: 'repo', id: 'app', status: 'updated', reason: 'Mapped', evidence: [{ kind: 'commit', repo: 'app', sha: sha1 }] }],
          findings: [],
          changedModelIds: { added: [], modified: [], removed: [] },
          coverage: { reviewedPaths: [], limits: ['Entrypoint only'] },
          unknowns: [],
          blockers: []
        }),
        'utf-8'
      );
      fs.chmodSync(objectsDir, 0o000);
      try {
        const s = parseCliJson<{ repos: Array<{ state: string }> }>(runCli(['status', '--json'], wsWt)).data!.repos[0]!;
        expect(s.state).toBe('blocked-inaccessible-repo');
        expect(parseCliJson(runCli(['sync', 'check', 'R1', '--json'], wsWt)).error?.code).toBe('REPO_CHECKOUT_INACCESSIBLE');
      } finally {
        fs.chmodSync(objectsDir, 0o755);
      }
    }

    // Genuine missing history still reports PINNED_OBJECT_MISSING / PINNED_COMMIT_MISSING
    const planPath = path.join(wsDir, '.archdiff', 'runs', 'R1', 'plan.json');
    const tamperedPlan = JSON.parse(fs.readFileSync(planPath, 'utf-8')) as { repos: Array<{ toSha: string }> };
    tamperedPlan.repos[0]!.toSha = 'f'.repeat(40);
    fs.writeFileSync(planPath, JSON.stringify(tamperedPlan, null, 2), 'utf-8');
    expect(parseCliJson(runCli(['sync', 'read', 'R1', '--repo', 'app', '--tree', '--json'], wsDir)).error?.code).toBe('PINNED_OBJECT_MISSING');
    const missingCommitCheck = parseCliJson<{ diagnostics: Array<{ code: string }> }>(runCli(['sync', 'check', 'R1', '--json'], wsDir));
    expect(missingCommitCheck.data?.diagnostics.some((d) => d.code === 'PINNED_COMMIT_MISSING')).toBe(true);

    // 2. Checkout deduplication across outcomes, findings, and model metadata
    expect(runCli(['sync', 'check', 'R1', '--json'], wsDir).exitCode).toBe(3); // ensure R1 not finished
    const wsDedup = path.join(base, 'ws-dedup');
    const repoDedup = path.join(base, 'repo-dedup');
    const dSha1 = initGitRepo(repoDedup, { 'src/a.ts': 'export const a = 1;\n' });
    expect(runCli(['init', wsDedup, '--name', 'dedup', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'app', repoDedup, '--json'], wsDedup).exitCode).toBe(0);
    const dPlan1 = planSync(wsDedup).plan!;
    fs.writeFileSync(
      path.join(wsDedup, 'model', 'system.c4'),
      `model {\n  user = actor 'User'\n  app = system 'App'\n  user -> app 'Uses'\n}\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(wsDedup, 'model', 'views.c4'),
      `views {\n  view index {\n    include *\n    autoLayout TopBottom\n  }\n  view recent_changes {\n    include * where tag is #added or tag is #modified\n    autoLayout LeftRight\n  }\n}\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(wsDedup, dPlan1.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'R1',
        generatedAt: new Date().toISOString(),
        kind: 'bootstrap',
        headline: 'H1',
        summary: 'S1',
        inputOutcomes: [{ inputType: 'repo', id: 'app', status: 'updated', reason: 'ok', evidence: [{ kind: 'commit', repo: 'app', sha: dSha1 }] }],
        findings: [],
        changedModelIds: { added: [], modified: [], removed: [] },
        coverage: { reviewedPaths: ['src/a.ts'], limits: ['Entrypoint only'] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );
    expect(checkSync(wsDedup, 'R1').ok).toBe(true);
    finishSync(wsDedup, 'R1');

    const dSha2 = commitFiles(repoDedup, { 'src/b.ts': 'export const b = 2;\n' }, 'add b');
    const dPlan2 = planSync(wsDedup).plan!;
    fs.writeFileSync(
      path.join(wsDedup, 'model', 'system.c4'),
      `model {
  user = actor 'User' {
    #modified
    metadata {
      commit 'app@${dSha2.slice(0, 7)}'
      changeSummary 'User calls new endpoint'
      businessReason 'New capability'
    }
  }
  app = system 'App' {
    #modified
    metadata {
      commit 'app@${dSha2.slice(0, 7)}'
      changeSummary 'Added b.ts'
      businessReason 'New capability'
    }
  }
  user -> app 'Uses'
}
`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(wsDedup, dPlan2.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'R2',
        generatedAt: new Date().toISOString(),
        kind: 'diff',
        headline: 'H2',
        summary: 'S2',
        inputOutcomes: [{ inputType: 'repo', id: 'app', status: 'updated', reason: 'ok', evidence: [{ kind: 'commit', repo: 'app', sha: dSha2 }] }],
        findings: [
          {
            id: 'F1',
            title: 'Added b',
            kind: 'behavior-change',
            observedFacts: ['Added b.ts'],
            affectedModelIds: ['app'],
            evidence: [{ kind: 'commit', repo: 'app', sha: dSha2 }]
          }
        ],
        changedModelIds: { added: [], modified: ['user', 'app'], removed: [] },
        coverage: { reviewedPaths: ['src/b.ts'], limits: [] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );

    fs.rmSync(repoDedup, { recursive: true, force: true });
    const dedupCheck = runCli(['sync', 'check', 'R2', '--json'], wsDedup);
    expect(dedupCheck.exitCode).toBe(3);
    const dedupDiags = parseCliJson<{ diagnostics: Array<{ code: string; target?: string }> }>(dedupCheck).data!.diagnostics;
    expect(dedupDiags.filter((d) => d.code === 'MISSING_REPO_CHECKOUT')).toEqual([
      expect.objectContaining({ code: 'MISSING_REPO_CHECKOUT', target: 'app' })
    ]);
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

    // Three missing external checkouts + invalid draft still reserve a nextAction slot for draft guidance
    const ws3 = path.join(base, 'ws3');
    expect(runCli(['init', ws3, '--name', 'b4-three', '--json'], base).exitCode).toBe(0);
    const rDirs = ['app1', 'app2', 'app3'].map((alias) => {
      const dir = path.join(base, `ext-${alias}`);
      initGitRepo(dir, { 'src/index.ts': 'export const ok = true;\n' });
      expect(runCli(['repo', 'add', alias, dir, '--json'], ws3).exitCode).toBe(0);
      return dir;
    });
    const plan3 = planSync(ws3).plan!;
    fs.writeFileSync(path.join(ws3, plan3.draftReportPath), '{}', 'utf-8');
    for (const dir of rDirs) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    const threeMixed = runCli(['sync', 'check', 'R1', '--json'], ws3);
    expect(threeMixed.exitCode).toBe(3);
    const threeJson = parseCliJson(threeMixed);
    expect(threeJson.error?.code).toBe('CHECK_FAILED_MULTIPLE');
    expect(threeJson.error?.nextAction).toContain('app1');
    expect(threeJson.error?.nextAction).toContain('app2');
    expect(threeJson.error?.nextAction).toContain('app3');
    expect(threeJson.error?.nextAction).toContain('c4ad sync template R1');
  });
});
