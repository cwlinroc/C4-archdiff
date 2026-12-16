import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as likec4 from '../src/core/likec4.js';
import { migrateLegacyWorkspace } from '../src/core/migrate.js';
import { diffExportedModels, type ExportedModel } from '../src/core/model-diff.js';
import { checkSync, finishSync, getWorkspaceStatus, listReports, planSync, readSync } from '../src/core/sync.js';
import { startExplorerServer } from '../src/server/index.js';
import { CLI_BIN, commitFiles, initGitRepo, makeTempDir, parseCliJson, runCli } from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function writeValidModel(wsDir: string, extraBody = ''): void {
  fs.writeFileSync(
    path.join(wsDir, 'model', 'system.c4'),
    `model {
  user = actor 'User'
  app = system 'App' {
    api = container 'API' {
      description 'Primary API'
    }
    ${extraBody}
  }
  user -> app.api 'Calls'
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
}
`,
    'utf-8'
  );
}

function makeBootstrapDraft(runId: string, repoAlias: string, sha: string, doc?: { path: string; sha256: string }) {
  const inputOutcomes: Array<Record<string, unknown>> = [
    {
      inputType: 'repo',
      id: repoAlias,
      status: 'updated',
      reason: 'Mapped baseline',
      evidence: [{ kind: 'commit', repo: repoAlias, sha }]
    }
  ];
  if (doc) {
    inputOutcomes.push({
      inputType: 'doc',
      id: doc.path,
      status: 'no-architecture-impact',
      reason: 'Context only',
      evidence: [{ kind: 'doc', path: doc.path, sha256: doc.sha256 }]
    });
  }
  return {
    schemaVersion: 1,
    runId,
    generatedAt: new Date().toISOString(),
    kind: 'bootstrap',
    headline: 'Baseline model',
    summary: 'Initial baseline.',
    inputOutcomes,
    findings: [
      {
        id: 'F1',
        title: 'API baseline',
        kind: 'architecture-overview',
        observedFacts: ['API exists.'],
        inferredImpact: [],
        openQuestions: [],
        affectedModelIds: ['app.api'],
        evidence: [{ kind: 'commit', repo: repoAlias, sha }]
      }
    ],
    changedModelIds: { added: [], modified: [], removed: [] },
    coverage: { reviewedPaths: ['src/index.ts'], limits: ['Entry point only'] },
    unknowns: [],
    blockers: []
  };
}

describe('Review findings 1-7', () => {
  it('Finding 1: pins from a single probe, rejects moving refs during/before planning, and enforces forward ranges', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'repo');
    const wsDir = path.join(base, 'ws');
    const shaA = initGitRepo(repoDir, { 'src/index.ts': 'export const v = 1;\n' }, 'commit A');
    const shaB = commitFiles(repoDir, { 'src/index.ts': 'export const v = 2;\n' }, 'commit B');

    expect(runCli(['init', wsDir, '--name', 'f1', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', repoDir, '--json'], wsDir).exitCode).toBe(0);

    // Bootstrap at B
    const plan1 = planSync(wsDir).plan!;
    expect(plan1.repos[0]!.toSha).toBe(shaB);
    writeValidModel(wsDir);
    fs.writeFileSync(path.join(wsDir, plan1.draftReportPath), JSON.stringify(makeBootstrapDraft('R1', 'api', shaB)), 'utf-8');
    expect(checkSync(wsDir, 'R1').ok).toBe(true);
    finishSync(wsDir, 'R1');

    // Move to C (A -> B -> C)
    const shaC = commitFiles(repoDir, { 'src/index.ts': 'export const v = 3;\n' }, 'commit C');

    // Simulate ref moving backwards to A during exportModelJson inside planSync
    const origExport = likec4.exportModelJson;
    let moved = false;
    vi.spyOn(likec4, 'exportModelJson').mockImplementation((modelDir, outFile) => {
      const res = origExport(modelDir, outFile);
      if (!moved) {
        moved = true;
        execFileSync('git', ['-C', repoDir, 'reset', '--hard', shaA], { stdio: 'ignore' });
      }
      return res;
    });

    const plan2 = planSync(wsDir).plan!;
    // Must stay pinned to the single probe's B -> C, never B -> A
    expect(plan2.repos[0]!.fromSha).toBe(shaB);
    expect(plan2.repos[0]!.toSha).toBe(shaC);
    expect(plan2.repos[0]!.mode).toBe('forward-diff');

    // Subsequent planning while ref is at A must be blocked
    expect(() => planSync(wsDir)).toThrow(/blocked-tracking-ahead/);

    // Finishing R2 (B -> C) still succeeds because C is in the object DB and B -> C is a valid forward range
    fs.writeFileSync(
      path.join(wsDir, plan2.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'R2',
        generatedAt: new Date().toISOString(),
        kind: 'diff',
        headline: 'Update v3',
        summary: 'No topology change.',
        inputOutcomes: [
          {
            inputType: 'repo',
            id: 'api',
            status: 'no-architecture-impact',
            reason: 'Constant bump only',
            evidence: [{ kind: 'commit', repo: 'api', sha: shaC }]
          }
        ],
        findings: [],
        changedModelIds: { added: [], modified: [], removed: [] },
        coverage: { reviewedPaths: ['src/index.ts'], limits: [] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );
    expect(checkSync(wsDir, 'R2').ok).toBe(true);
    finishSync(wsDir, 'R2');

    const trackingAfter = JSON.parse(fs.readFileSync(path.join(wsDir, 'tracking.json'), 'utf-8')) as {
      repos: { api: { lastSyncedSha: string } };
    };
    expect(trackingAfter.repos.api.lastSyncedSha).toBe(shaC);

    // Tampered non-forward plan.json (C -> A) must be rejected by checkSync
    execFileSync('git', ['-C', repoDir, 'reset', '--hard', shaC], { stdio: 'ignore' });
    const shaD = commitFiles(repoDir, { 'src/index.ts': 'export const v = 4;\n' }, 'commit D');
    expect(shaD).toBeTruthy();
    const plan3 = planSync(wsDir).plan!;
    const plan3Path = path.join(wsDir, '.archdiff', 'runs', 'R3', 'plan.json');
    const tamperedPlan = JSON.parse(fs.readFileSync(plan3Path, 'utf-8')) as {
      repos: Array<{ toSha: string }>;
    };
    tamperedPlan.repos[0]!.toSha = shaA;
    fs.writeFileSync(plan3Path, JSON.stringify(tamperedPlan, null, 2), 'utf-8');
    const tamperedCheck = checkSync(wsDir, 'R3');
    expect(tamperedCheck.ok).toBe(false);
    expect(tamperedCheck.exitCode).toBe(3);
    expect(tamperedCheck.diagnostics.some((d) => d.code === 'NON_FORWARD_RANGE')).toBe(true);
  });

  it('Finding 2: binds plan, nested model files, starting model, and doc snapshots to check/finish', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'repo');
    const wsDir = path.join(base, 'ws');
    const notePath = path.join(base, 'note.md');
    const shaA = initGitRepo(repoDir, { 'src/index.ts': 'export const a = 1;\n' }, 'A');
    const shaB = commitFiles(repoDir, { 'src/index.ts': 'export const a = 2;\n' }, 'B');
    fs.writeFileSync(notePath, '# Design Note\nOriginal snapshot.\n', 'utf-8');

    expect(runCli(['init', wsDir, '--name', 'f2', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', repoDir, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['doc', 'add', notePath, '--json'], wsDir).exitCode).toBe(0);

    const plan1 = planSync(wsDir).plan!;
    writeValidModel(wsDir);
    const docSha = plan1.docs[0]!.sha256!;
    fs.writeFileSync(
      path.join(wsDir, plan1.draftReportPath),
      JSON.stringify(makeBootstrapDraft('R1', 'api', shaB, { path: 'note.md', sha256: docSha })),
      'utf-8'
    );
    expect(checkSync(wsDir, 'R1').ok).toBe(true);

    // 1. Mutate plan.json toSha after check -> finish must reject with EDITED_AFTER_CHECK (exit 3)
    const planPath = path.join(wsDir, '.archdiff', 'runs', 'R1', 'plan.json');
    const origPlanRaw = fs.readFileSync(planPath, 'utf-8');
    const parsedPlan = JSON.parse(origPlanRaw) as { repos: Array<{ toSha: string }> };
    parsedPlan.repos[0]!.toSha = shaA;
    fs.writeFileSync(planPath, JSON.stringify(parsedPlan, null, 2), 'utf-8');
    const planEditFinish = runCli(['sync', 'finish', 'R1', '--json'], wsDir);
    expect(planEditFinish.exitCode).toBe(3);
    expect(parseCliJson(planEditFinish).error?.code).toBe('EDITED_AFTER_CHECK');
    fs.writeFileSync(planPath, origPlanRaw, 'utf-8');

    // 2. Add nested model/nested/extra.c4 after check -> finish must reject with EDITED_AFTER_CHECK
    const nestedDir = path.join(wsDir, 'model', 'nested');
    fs.mkdirSync(nestedDir, { recursive: true });
    fs.writeFileSync(path.join(nestedDir, 'extra.c4'), "model { extra = system 'Extra' }\n", 'utf-8');
    const nestedFinish = runCli(['sync', 'finish', 'R1', '--json'], wsDir);
    expect(nestedFinish.exitCode).toBe(3);
    expect(parseCliJson(nestedFinish).error?.code).toBe('EDITED_AFTER_CHECK');
    fs.rmSync(nestedDir, { recursive: true, force: true });

    // 3. Edit saved doc snapshot -> sync read --doc and sync check must reject with CORRUPT_DOC_SNAPSHOT
    const snapFull = path.join(wsDir, plan1.docs[0]!.snapshotPath!);
    const origSnap = fs.readFileSync(snapFull, 'utf-8');
    fs.writeFileSync(snapFull, '# Tampered snapshot\n', 'utf-8');
    expect(() => readSync(wsDir, 'R1', { doc: 'note.md' })).toThrow(/snapshot/i);
    const snapCheck = checkSync(wsDir, 'R1');
    expect(snapCheck.ok).toBe(false);
    expect(snapCheck.exitCode).toBe(3);
    expect(snapCheck.diagnostics.some((d) => d.code === 'CORRUPT_DOC_SNAPSHOT')).toBe(true);
    fs.writeFileSync(snapFull, origSnap, 'utf-8');

    // 4. Edit starting-model.json -> sync check must reject with STALE_STARTING_MODEL
    const startFull = path.join(wsDir, plan1.startingModelPath);
    const origStart = fs.readFileSync(startFull, 'utf-8');
    fs.writeFileSync(startFull, '{}', 'utf-8');
    const startCheck = checkSync(wsDir, 'R1');
    expect(startCheck.ok).toBe(false);
    expect(startCheck.exitCode).toBe(3);
    expect(startCheck.diagnostics.some((d) => d.code === 'STALE_STARTING_MODEL')).toBe(true);
    fs.writeFileSync(startFull, origStart, 'utf-8');
  });

  it('Finding 3: rejects out-of-range/symbolic/missing evidence, duplicate blocked outcomes, kind mismatch, and persists full IDs', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'repo');
    const wsDir = path.join(base, 'ws');
    const notePath = path.join(base, 'note.md');
    const shaA = initGitRepo(repoDir, { 'src/index.ts': 'export const a = 1;\n' }, 'A');
    fs.writeFileSync(notePath, '# Note\nInitial.\n', 'utf-8');

    expect(runCli(['init', wsDir, '--name', 'f3', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', repoDir, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['doc', 'add', notePath, '--json'], wsDir).exitCode).toBe(0);

    const plan1 = planSync(wsDir).plan!;
    // Create future commit B after planning A
    const shaB = commitFiles(repoDir, { 'src/future.ts': 'export const future = true;\n' }, 'B');
    writeValidModel(wsDir);
    const docSha = plan1.docs[0]!.sha256!;
    const draftPath = path.join(wsDir, plan1.draftReportPath);

    // Out-of-range commit B + empty evidence on doc + duplicate blocked outcome + kind mismatch
    const badDraft = {
      schemaVersion: 1,
      runId: 'R1',
      generatedAt: new Date().toISOString(),
      kind: 'diff',
      headline: 'Bad brief',
      summary: 'Should fail.',
      inputOutcomes: [
        {
          inputType: 'repo',
          id: 'api',
          status: 'updated',
          reason: 'Mapped',
          evidence: [{ kind: 'file', repo: 'api', sha: shaB, path: 'src/future.ts' }]
        },
        {
          inputType: 'doc',
          id: 'note.md',
          status: 'no-architecture-impact',
          reason: 'No impact',
          evidence: []
        },
        {
          inputType: 'doc',
          id: 'note.md',
          status: 'blocked',
          reason: 'Could not read',
          evidence: []
        }
      ],
      findings: [
        {
          id: 'F1',
          title: 'Future file',
          kind: 'architecture-overview',
          observedFacts: ['Future file.'],
          inferredImpact: [],
          openQuestions: [],
          affectedModelIds: ['app.api'],
          evidence: [{ kind: 'commit', repo: 'api', sha: shaB }]
        }
      ],
      changedModelIds: { added: [], modified: [], removed: [] },
      coverage: { reviewedPaths: [], limits: ['Partial'] },
      unknowns: [],
      blockers: []
    };
    fs.writeFileSync(draftPath, JSON.stringify(badDraft, null, 2), 'utf-8');
    const badCheck = checkSync(wsDir, 'R1');
    expect(badCheck.ok).toBe(false);
    const codes = new Set(badCheck.diagnostics.map((d) => d.code));
    expect(codes.has('RUN_KIND_MISMATCH')).toBe(true);
    expect(codes.has('EVIDENCE_OUT_OF_RANGE')).toBe(true);
    expect(codes.has('MISSING_OUTCOME_EVIDENCE')).toBe(true);
    expect(codes.has('DUPLICATE_INPUT_OUTCOME')).toBe(true);
    expect(codes.has('INPUT_OUTCOME_BLOCKED')).toBe(true);

    // Symbolic ref HEAD in evidence must fail schema validation
    fs.writeFileSync(
      draftPath,
      JSON.stringify(makeBootstrapDraft('R1', 'api', 'HEAD', { path: 'note.md', sha256: docSha })),
      'utf-8'
    );
    const symbolicCheck = checkSync(wsDir, 'R1');
    expect(symbolicCheck.ok).toBe(false);
    expect(symbolicCheck.diagnostics.some((d) => d.code === 'INVALID_DRAFT_REPORT')).toBe(true);

    // Unrelated evidence on doc outcome must fail IRRELEVANT_OUTCOME_EVIDENCE
    const irrelevantDraft = makeBootstrapDraft('R1', 'api', shaA, { path: 'note.md', sha256: docSha });
    (irrelevantDraft.inputOutcomes[1] as { evidence: unknown[] }).evidence = [
      { kind: 'commit', repo: 'api', sha: shaA }
    ];
    fs.writeFileSync(draftPath, JSON.stringify(irrelevantDraft), 'utf-8');
    const irrelevantCheck = checkSync(wsDir, 'R1');
    expect(irrelevantCheck.ok).toBe(false);
    expect(irrelevantCheck.diagnostics.some((d) => d.code === 'IRRELEVANT_OUTCOME_EVIDENCE')).toBe(true);

    // Short hex SHA and short doc sha256 prefix must pass and persist as full 40-char SHA & 64-char SHA-256
    const shortDraft = makeBootstrapDraft('R1', 'api', shaA.slice(0, 7), {
      path: 'note.md',
      sha256: docSha.slice(0, 12)
    });
    fs.writeFileSync(draftPath, JSON.stringify(shortDraft), 'utf-8');
    expect(checkSync(wsDir, 'R1').ok).toBe(true);
    const finished = finishSync(wsDir, 'R1');
    expect(finished.brief.inputOutcomes[0]!.evidence[0]).toMatchObject({ kind: 'commit', sha: shaA });
    expect(finished.brief.inputOutcomes[1]!.evidence[0]).toMatchObject({ kind: 'doc', sha256: docSha });

    // Forward diff with out-of-range metadata.commit in model/*.c4 must fail check
    const shaC = commitFiles(repoDir, { 'src/index.ts': 'export const c = 3;\n' }, 'C');
    const plan2 = planSync(wsDir).plan!;
    writeValidModel(
      wsDir,
      `worker = container 'Worker' {
      #added
      description 'New worker'
      metadata {
        commit 'api@${shaB.slice(0, 7)}'
        changeSummary 'Added worker'
        businessReason 'Async jobs'
      }
    }`
    );
    fs.writeFileSync(
      path.join(wsDir, plan2.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'R2',
        generatedAt: new Date().toISOString(),
        kind: 'diff',
        headline: 'Add worker',
        summary: 'Worker added.',
        inputOutcomes: [
          {
            inputType: 'repo',
            id: 'api',
            status: 'updated',
            reason: 'Added worker',
            evidence: [{ kind: 'commit', repo: 'api', sha: shaC }]
          }
        ],
        findings: [],
        changedModelIds: { added: ['app.worker'], modified: [], removed: [] },
        coverage: { reviewedPaths: ['src/index.ts'], limits: [] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );
    // Note: shaB IS in range B..C (which is A..C), so let's test a bogus commit not in A..C
    const bogusSha = 'deadbeef1234';
    fs.writeFileSync(
      path.join(wsDir, 'model', 'system.c4'),
      fs.readFileSync(path.join(wsDir, 'model', 'system.c4'), 'utf-8').replace(shaB.slice(0, 7), bogusSha),
      'utf-8'
    );
    const metaCheck = checkSync(wsDir, 'R2');
    expect(metaCheck.ok).toBe(false);
    expect(metaCheck.diagnostics.some((d) => d.code === 'EVIDENCE_OUT_OF_RANGE')).toBe(true);
  });

  it('Finding 4: handles interrupted publication before/after tracking.json and supports show/listReports without .archdiff/', async () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'repo');
    const wsDir = path.join(base, 'ws');
    const shaA = initGitRepo(repoDir, { 'src/index.ts': 'export const a = 1;\n' }, 'A');

    expect(runCli(['init', wsDir, '--name', 'f4', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', repoDir, '--json'], wsDir).exitCode).toBe(0);

    const plan1 = planSync(wsDir).plan!;
    writeValidModel(wsDir);
    const draft = makeBootstrapDraft('R1', 'api', shaA);
    fs.writeFileSync(path.join(wsDir, plan1.draftReportPath), JSON.stringify(draft), 'utf-8');
    expect(checkSync(wsDir, 'R1').ok).toBe(true);

    // Simulate interruption BEFORE replacing tracking.json: reports/R1.json exists, tracking.json has no runs
    fs.mkdirSync(path.join(wsDir, 'reports'), { recursive: true });
    fs.writeFileSync(path.join(wsDir, 'reports', 'R1.json'), JSON.stringify(draft, null, 2), 'utf-8');
    expect(listReports(wsDir)).toEqual([]);

    const srv = await startExplorerServer(wsDir, { port: 0 });
    try {
      const wsJson = (await (await fetch(`${srv.url}/api/workspace`)).json()) as {
        reports: unknown[];
        latestReport: unknown;
      };
      expect(wsJson.reports).toEqual([]);
      expect(wsJson.latestReport).toBeNull();
    } finally {
      await srv.close();
    }

    // Retry finishSync succeeds
    const fin1 = finishSync(wsDir, 'R1');
    expect(fin1.alreadyFinished).toBe(false);
    expect(listReports(wsDir)).toHaveLength(1);

    // Simulate interruption AFTER replacing tracking.json, BEFORE updating state.json
    const statePath = path.join(wsDir, '.archdiff', 'runs', 'R1', 'state.json');
    const stateObj = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as {
      status: string;
      finishedAt: string | null;
    };
    stateObj.status = 'checked';
    stateObj.finishedAt = null;
    fs.writeFileSync(statePath, JSON.stringify(stateObj, null, 2), 'utf-8');

    expect(getWorkspaceStatus(wsDir).activeRun).toBeNull();
    const retryFin = finishSync(wsDir, 'R1');
    expect(retryFin.alreadyFinished).toBe(true);
    expect(retryFin.brief.runId).toBe('R1');
    const repairedState = JSON.parse(fs.readFileSync(statePath, 'utf-8')) as { status: string };
    expect(repairedState.status).toBe('finished');

    // Remove .archdiff/ (fresh clone) -> c4ad sync show R1 --json still works
    fs.rmSync(path.join(wsDir, '.archdiff'), { recursive: true, force: true });
    const showRes = runCli(['sync', 'show', 'R1', '--json'], wsDir);
    expect(showRes.exitCode).toBe(0);
    const showJson = parseCliJson<{
      source: string;
      brief: { runId: string; headline: string };
      publishedReportPath: string;
    }>(showRes);
    expect(showJson.ok).toBe(true);
    expect(showJson.data!.source).toBe('tracking');
    expect(showJson.data!.brief.runId).toBe('R1');
    expect(showJson.data!.publishedReportPath).toBe('reports/R1.json');
  });

  it('Finding 5: requires explicit --dest or --in-place, preserves existing files, merges .gitignore/package.json, and validates before writing', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const srcRepo = path.join(base, 'src-repo');
    const sha1 = initGitRepo(srcRepo, { 'src/main.ts': 'export const x = 1;\n' }, 'init');

    const makeLegacyDir = (name: string) => {
      const dir = path.join(base, name);
      fs.mkdirSync(path.join(dir, 'model'), { recursive: true });
      fs.writeFileSync(
        path.join(dir, 'tracking.json'),
        JSON.stringify({
          repoName: 'legacy-app',
          localPath: srcRepo,
          lastSyncedSha: sha1,
          lastSyncedAt: '2026-12-10T00:00:00.000Z'
        }),
        'utf-8'
      );
      fs.writeFileSync(
        path.join(dir, 'model', 'spec.c4'),
        'specification {\n  element system\n  tag added\n  tag modified\n  tag needs-intent\n}\n',
        'utf-8'
      );
      fs.writeFileSync(path.join(dir, 'model', 'system.c4'), "model {\n  s = system 'S'\n}\n", 'utf-8');
      fs.writeFileSync(path.join(dir, 'model', 'views.c4'), 'views {\n  view index {\n    include *\n  }\n}\n', 'utf-8');
      return dir;
    };

    // 1. Neither --dest nor --in-place fails
    const legacy1 = makeLegacyDir('legacy-no-target');
    const noTargetRes = runCli(['migrate', 'legacy', legacy1, '--json'], base);
    expect(noTargetRes.exitCode).toBe(2);
    expect(parseCliJson(noTargetRes).error?.code).toBe('MIGRATE_TARGET_REQUIRED');
    expect(fs.existsSync(path.join(legacy1, 'archdiff.config.json'))).toBe(false);

    // 2. Non-empty --dest without archdiff.config.json fails
    const nonEmptyDest = path.join(base, 'non-empty-dest');
    fs.mkdirSync(nonEmptyDest, { recursive: true });
    fs.writeFileSync(path.join(nonEmptyDest, 'keep.txt'), 'important', 'utf-8');
    expect(() => migrateLegacyWorkspace(legacy1, { destDir: nonEmptyDest })).toThrow(/already exists and is not empty/);

    // 3. Late validation failure (invalid model) leaves workspace untouched
    const legacyInvalid = makeLegacyDir('legacy-invalid-model');
    fs.writeFileSync(path.join(legacyInvalid, 'model', 'system.c4'), 'broken {{{', 'utf-8');
    expect(() => migrateLegacyWorkspace(legacyInvalid, { inPlace: true })).toThrow();
    expect(fs.existsSync(path.join(legacyInvalid, 'archdiff.config.json'))).toBe(false);

    // 4. In-place migration preserves AGENTS.md, merges .gitignore and package.json, and ignores .archdiff/local.json
    const legacyInPlace = makeLegacyDir('legacy-in-place');
    fs.writeFileSync(path.join(legacyInPlace, 'AGENTS.md'), '# Custom Instructions\nKeep this section.\n', 'utf-8');
    fs.writeFileSync(path.join(legacyInPlace, '.gitignore'), 'node_modules/\n', 'utf-8');
    fs.writeFileSync(
      path.join(legacyInPlace, 'package.json'),
      JSON.stringify({ name: 'existing-ws', private: true, scripts: { custom: 'echo ok' } }, null, 2),
      'utf-8'
    );

    const migRes = runCli(['migrate', 'legacy', legacyInPlace, '--in-place', '--json'], base);
    expect(migRes.exitCode).toBe(0);

    const agentsText = fs.readFileSync(path.join(legacyInPlace, 'AGENTS.md'), 'utf-8');
    expect(agentsText).toContain('# Custom Instructions');
    expect(agentsText).toContain('archdiff-sync');

    const pkg = JSON.parse(fs.readFileSync(path.join(legacyInPlace, 'package.json'), 'utf-8')) as {
      scripts: Record<string, string>;
      devDependencies: Record<string, string>;
    };
    expect(pkg.scripts.custom).toBe('echo ok');
    expect(pkg.devDependencies['c4-archdiff']).toBeTruthy();

    execFileSync('git', ['-C', legacyInPlace, 'check-ignore', '-q', '.archdiff/local.json']);
    const gitStatus = execFileSync('git', ['-C', legacyInPlace, 'status', '--porcelain', '-uall'], {
      encoding: 'utf-8'
    });
    expect(gitStatus).not.toContain('.archdiff/');
  });

  it('Finding 6: detects description/technology/endpoint changes, requires removal reporting, and enforces rules in mixed runs', () => {
    // Unit check for diffExportedModels on description, technology, kind, and relation endpoints
    const baseModel: ExportedModel = {
      elements: {
        a: { id: 'a', kind: 'container', title: 'A', description: { txt: 'v1' }, technology: 'Node' },
        b: { id: 'b', kind: 'container', title: 'B' }
      },
      relations: {
        r1: { id: 'r1', source: { model: 'a' }, target: { model: 'b' }, title: 'calls' }
      }
    };
    const changedDesc: ExportedModel = {
      elements: {
        a: { id: 'a', kind: 'container', title: 'A', description: { txt: 'v2' }, technology: 'Node' },
        b: { id: 'b', kind: 'container', title: 'B' }
      },
      relations: {
        r1: { id: 'r1', source: { model: 'a' }, target: { model: 'b' }, title: 'calls' }
      }
    };
    expect(diffExportedModels(baseModel, changedDesc).modifiedIds).toEqual(['a']);

    const changedEndpoint: ExportedModel = {
      ...baseModel,
      relations: {
        r1: { id: 'r1', source: { model: 'b' }, target: { model: 'a' }, title: 'calls' }
      }
    };
    expect(diffExportedModels(baseModel, changedEndpoint).modifiedIds).toEqual(['r1']);

    // End-to-end mixed bootstrap + forward-diff run + unreported removal
    const base = makeTempDir();
    tempDirs.push(base);
    const apiRepo = path.join(base, 'api');
    const billingRepo = path.join(base, 'billing');
    const wsDir = path.join(base, 'ws');

    const apiSha1 = initGitRepo(apiRepo, { 'src/api.ts': 'export const api = 1;\n' }, 'api1');
    expect(runCli(['init', wsDir, '--name', 'f6', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', apiRepo, '--json'], wsDir).exitCode).toBe(0);

    // Bootstrap api
    const plan1 = planSync(wsDir).plan!;
    writeValidModel(wsDir);
    fs.writeFileSync(path.join(wsDir, plan1.draftReportPath), JSON.stringify(makeBootstrapDraft('R1', 'api', apiSha1)), 'utf-8');
    expect(checkSync(wsDir, 'R1').ok).toBe(true);
    finishSync(wsDir, 'R1');

    // Add second repo (billing -> bootstrap) while advancing api (apiSha2 -> forward-diff)
    const apiSha2 = commitFiles(apiRepo, { 'src/api.ts': 'export const api = 2;\n' }, 'api2');
    const billSha1 = initGitRepo(billingRepo, { 'src/bill.ts': 'export const bill = 1;\n' }, 'bill1');
    expect(runCli(['repo', 'add', 'billing', billingRepo, '--json'], wsDir).exitCode).toBe(0);

    const plan2 = planSync(wsDir).plan!;
    expect(plan2.kind).toBe('bootstrap');

    // Remove app.api without reporting it in changedModelIds.removed, and add billing baseline without #added
    fs.writeFileSync(
      path.join(wsDir, 'model', 'system.c4'),
      `model {
  user = actor 'User'
  app = system 'App' {
    billing_svc = container 'Billing' {
      description 'Baseline billing'
      metadata {
        commit 'billing@${billSha1.slice(0, 7)}'
      }
    }
  }
  user -> app.billing_svc 'Pays'
}
`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(wsDir, plan2.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'R2',
        generatedAt: new Date().toISOString(),
        kind: 'bootstrap',
        headline: 'Mixed run',
        summary: 'Added billing, removed api.',
        inputOutcomes: [
          {
            inputType: 'repo',
            id: 'api',
            status: 'updated',
            reason: 'API changed',
            evidence: [{ kind: 'commit', repo: 'api', sha: apiSha2 }]
          },
          {
            inputType: 'repo',
            id: 'billing',
            status: 'updated',
            reason: 'Billing bootstrapped',
            evidence: [{ kind: 'commit', repo: 'billing', sha: billSha1 }]
          }
        ],
        findings: [
          {
            id: 'F1',
            title: 'Billing baseline',
            kind: 'architecture-overview',
            observedFacts: ['Billing exists.'],
            inferredImpact: [],
            openQuestions: [],
            affectedModelIds: ['app.billing_svc'],
            evidence: [{ kind: 'commit', repo: 'billing', sha: billSha1 }]
          }
        ],
        changedModelIds: { added: [], modified: [], removed: [] },
        coverage: { reviewedPaths: ['src/bill.ts', 'src/api.ts'], limits: ['Entry points only'] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );

    const mixedBad = checkSync(wsDir, 'R2');
    expect(mixedBad.ok).toBe(false);
    expect(mixedBad.diagnostics.some((d) => d.code === 'UNREPORTED_REMOVED_MODEL_ID' && d.target === 'app.api')).toBe(
      true
    );

    // Now keep app.api modified with #modified & metadata, keep billing_svc as baseline without #added -> passes!
    fs.writeFileSync(
      path.join(wsDir, 'model', 'system.c4'),
      `model {
  user = actor 'User'
  app = system 'App' {
    api = container 'API' {
      #modified
      description 'Updated API v2'
      metadata {
        commit 'api@${apiSha2.slice(0, 7)}'
        changeSummary 'Updated API'
        businessReason 'v2'
      }
    }
    billing_svc = container 'Billing' {
      description 'Baseline billing'
      metadata {
        commit 'billing@${billSha1.slice(0, 7)}'
      }
    }
  }
  user -> app.api 'Calls'
  user -> app.billing_svc 'Pays'
}
`,
      'utf-8'
    );
    const mixedDraft = JSON.parse(fs.readFileSync(path.join(wsDir, plan2.draftReportPath), 'utf-8')) as {
      changedModelIds: { modified: string[] };
    };
    mixedDraft.changedModelIds.modified = ['app.api'];
    fs.writeFileSync(path.join(wsDir, plan2.draftReportPath), JSON.stringify(mixedDraft), 'utf-8');

    const mixedGood = checkSync(wsDir, 'R2');
    expect(mixedGood.ok).toBe(true);
    expect(finishSync(wsDir, 'R2').alreadyFinished).toBe(false);
  });

  it('Finding 7: drains large piped JSON stdout, aligns envelope ok with exitCode, and formats Commander errors as JSON', async () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'repo');
    const wsDir = path.join(base, 'ws');
    const bigNote = path.join(base, 'big.md');
    initGitRepo(repoDir, { 'src/index.ts': 'export const a = 1;\n' }, 'A');
    const bigContent = 'A'.repeat(1_200_000);
    fs.writeFileSync(bigNote, bigContent, 'utf-8');

    expect(runCli(['init', wsDir, '--name', 'f7', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', repoDir, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['doc', 'add', bigNote, '--json'], wsDir).exitCode).toBe(0);

    const planRes = runCli(['sync', 'plan', '--json'], wsDir);
    expect(planRes.exitCode).toBe(0);

    // 1. Large piped JSON response must not truncate
    const piped = await new Promise<{ exitCode: number | null; stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_BIN, 'sync', 'read', 'R1', '--doc', 'big.md', '--json'], {
        cwd: wsDir,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout.on('data', (c: Buffer) => outChunks.push(c));
      child.stderr.on('data', (c: Buffer) => errChunks.push(c));
      child.on('error', reject);
      child.on('close', (code) => {
        resolve({
          exitCode: code,
          stdout: Buffer.concat(outChunks).toString('utf-8'),
          stderr: Buffer.concat(errChunks).toString('utf-8')
        });
      });
    });
    expect(piped.exitCode).toBe(0);
    const parsedLarge = JSON.parse(piped.stdout) as { ok: boolean; data: { content: string } };
    expect(parsedLarge.ok).toBe(true);
    expect(parsedLarge.data.content.length).toBe(1_200_000);

    // 2. Missing draft on sync check --json returns exit 4 with top-level ok: false
    const missingDraft = runCli(['sync', 'check', 'R1', '--json'], wsDir);
    expect(missingDraft.exitCode).toBe(4);
    const missingJson = parseCliJson<{ ok: boolean }>(missingDraft);
    expect(missingJson.ok).toBe(false);
    expect(missingJson.exitCode).toBe(4);
    expect(missingJson.data?.ok).toBe(false);

    // 3. Omitting required --repo on sync diff --json returns exit 2 with JSON error envelope
    const missingFlag = runCli(['sync', 'diff', 'R1', '--json'], wsDir);
    expect(missingFlag.exitCode).toBe(2);
    const flagJson = parseCliJson(missingFlag);
    expect(flagJson.ok).toBe(false);
    expect(flagJson.exitCode).toBe(2);
    expect(flagJson.error?.code).toBe('CLI_INVALID_USAGE');
    expect(missingFlag.stderr).toBe('');
  });
});
