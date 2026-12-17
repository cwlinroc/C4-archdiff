import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { LikeC4Model } from 'likec4/core/model';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as workspace from '../src/core/workspace.js';
import { listTreeAtSha, probeRepo, readDiffPatch, readFileAtSha } from '../src/core/git.js';
import { checkSync, diffSync, finishSync, planSync, readSync } from '../src/core/sync.js';
import { startExplorerServer } from '../src/server/index.js';
import type { ChangeBrief, ExplorerWorkspaceResponse } from '../src/schemas/index.js';
import { getEdgeChangeStatus, getNodeChangeStatus, parseLikeC4Model, type RawLikeC4Model } from '../web/src/lib/likec4.js';
import { CLI_BIN, commitFiles, initGitRepo, makeTempDir, parseCliJson, runCli } from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function writeModelV1(wsDir: string, title = 'Orders API v1', extra = ''): void {
  fs.writeFileSync(
    path.join(wsDir, 'model', 'system.c4'),
    `model {
  shopper = actor 'Shopper'
  payments = system 'Payments System' {
    orders_api = container '${title}' {
${extra}
      description 'Core orders service'
    }
  }
  shopper -> payments.orders_api 'Places order'
}
`,
    'utf-8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'model', 'views.c4'),
    `views {
  view index {
    title 'System Landscape'
    include *, payments.*
    style element.tag = #modified {
      color amber
    }
    autoLayout TopBottom
  }
  view recent_changes {
    title 'Latest Architectural Changes'
    include
      * where tag is #added or tag is #modified,
      * <-> * where tag is #added or tag is #modified
    autoLayout LeftRight
  }
}
`,
    'utf-8'
  );
}

function makeBootstrapDraft(runId: string, repo: string, sha: string, filePath: string): string {
  return JSON.stringify(
    {
      schemaVersion: 1,
      runId,
      generatedAt: new Date().toISOString(),
      kind: 'bootstrap',
      headline: `Bootstrap ${runId}`,
      summary: 'Initial architecture baseline.',
      inputOutcomes: [
        {
          inputType: 'repo',
          id: repo,
          status: 'updated',
          reason: 'Mapped baseline',
          evidence: [{ kind: 'file', repo, sha, path: filePath }]
        }
      ],
      findings: [
        {
          id: 'F1',
          title: 'Baseline',
          kind: 'architecture-overview',
          observedFacts: ['Service exists'],
          inferredImpact: [],
          openQuestions: [],
          affectedModelIds: ['payments.orders_api'],
          evidence: [{ kind: 'commit', repo, sha }]
        }
      ],
      changedModelIds: { added: [], modified: [], removed: [] },
      coverage: { reviewedPaths: [filePath], limits: ['Entrypoint only'] },
      unknowns: [],
      blockers: []
    },
    null,
    2
  );
}

describe('Review findings 8-14', () => {
  it('Finding 8: keeps published model separate from unverified/broken drafts, exposes active-run diagnostics, and caches unchanged polls', async () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'api');
    const wsDir = path.join(base, 'ws');
    const sha1 = initGitRepo(repoDir, { 'src/index.ts': 'export const v = 1;\n' });

    expect(runCli(['init', wsDir, '--name', 'f8', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', repoDir, '--json'], wsDir).exitCode).toBe(0);
    writeModelV1(wsDir, 'Orders API v1');

    const plan1 = planSync(wsDir).plan!;
    fs.writeFileSync(path.join(wsDir, plan1.draftReportPath), makeBootstrapDraft('R1', 'api', sha1, 'src/index.ts'), 'utf-8');
    expect(checkSync(wsDir, 'R1').ok).toBe(true);
    finishSync(wsDir, 'R1');

    const srv = await startExplorerServer(wsDir, { port: 0 });
    try {
      const ws1 = (await (await fetch(`${srv.url}/api/workspace`)).json()) as {
        modelStale: boolean;
        modelRevision?: string;
      };
      expect(ws1.modelStale).toBe(false);

      const m1 = (await (await fetch(`${srv.url}/api/model`)).json()) as {
        elements: Record<string, { title: string }>;
      };
      expect(m1.elements['payments.orders_api']?.title).toBe('Orders API v1');

      // Start R2, edit model to v2 draft, and fail check with DRAFT_REPORT_MISSING
      const sha2 = commitFiles(repoDir, { 'src/index.ts': 'export const v = 2;\n' }, 'feat: v2');
      const plan2 = planSync(wsDir).plan!;
      writeModelV1(
        wsDir,
        'Orders API v2 draft',
        `      #modified
      metadata {
        commit 'api@${sha2.slice(0, 7)}'
        changeSummary 'Updated to v2'
        businessReason 'Version bump'
      }`
      );
      const check2Fail = checkSync(wsDir, 'R2');
      expect(check2Fail.ok).toBe(false);
      expect(check2Fail.diagnostics.some((d) => d.code === 'DRAFT_REPORT_MISSING')).toBe(true);

      // /api/model must STILL return published R1 ("Orders API v1"), never v2 draft
      const ws2 = (await (await fetch(`${srv.url}/api/workspace`)).json()) as {
        modelStale: boolean;
        modelDiagnostics: Array<{ code: string }>;
        status: { activeRun: { state: { diagnostics: Array<{ code: string }> } } | null };
      };
      expect(ws2.modelStale).toBe(true);
      expect(ws2.modelDiagnostics.some((d) => d.code === 'MODEL_UNPUBLISHED_CHANGES')).toBe(true);
      expect(ws2.status.activeRun?.state.diagnostics.some((d) => d.code === 'DRAFT_REPORT_MISSING')).toBe(true);

      const m2 = (await (await fetch(`${srv.url}/api/model`)).json()) as {
        elements: Record<string, { title: string }>;
      };
      expect(m2.elements['payments.orders_api']?.title).toBe('Orders API v1');

      // Preview endpoint explicitly serves v2 draft while valid
      const preview2 = (await (await fetch(`${srv.url}/api/model?mode=preview`)).json()) as {
        elements: Record<string, { title: string }>;
      };
      expect(preview2.elements['payments.orders_api']?.title).toBe('Orders API v2 draft');

      // Repeated /api/workspace polls without model edits must NOT re-export preview cache
      const previewCachePath = path.join(wsDir, '.archdiff', 'preview-model-cache.json');
      const mtimeBefore = fs.statSync(previewCachePath).mtimeMs;
      await fetch(`${srv.url}/api/workspace`);
      await fetch(`${srv.url}/api/workspace`);
      expect(fs.statSync(previewCachePath).mtimeMs).toBe(mtimeBefore);

      // Break model syntax -> /api/model STILL serves published R1 ("Orders API v1"), not v2 draft
      fs.writeFileSync(path.join(wsDir, 'model', 'system.c4'), 'broken syntax {{{', 'utf-8');
      const wsBroken = (await (await fetch(`${srv.url}/api/workspace`)).json()) as {
        modelStale: boolean;
        modelDiagnostics: Array<{ code: string }>;
      };
      expect(wsBroken.modelStale).toBe(true);
      expect(wsBroken.modelDiagnostics.some((d) => d.code === 'MODEL_STALE')).toBe(true);

      const mBroken = (await (await fetch(`${srv.url}/api/model`)).json()) as {
        elements: Record<string, { title: string }>;
      };
      expect(mBroken.elements['payments.orders_api']?.title).toBe('Orders API v1');

      // Restore valid v2 model, check, and finish R2 -> /api/model updates to v2 and modelStale becomes false
      writeModelV1(
        wsDir,
        'Orders API v2',
        `      #modified
      metadata {
        commit 'api@${sha2.slice(0, 7)}'
        changeSummary 'Updated to v2'
        businessReason 'Version bump'
      }`
      );
      fs.writeFileSync(
        path.join(wsDir, plan2.draftReportPath),
        JSON.stringify(
          {
            schemaVersion: 1,
            runId: 'R2',
            generatedAt: new Date().toISOString(),
            kind: 'diff',
            headline: 'R2 v2',
            summary: 'Updated to v2.',
            inputOutcomes: [
              {
                inputType: 'repo',
                id: 'api',
                status: 'updated',
                reason: 'Updated Orders API',
                evidence: [{ kind: 'commit', repo: 'api', sha: sha2 }]
              }
            ],
            findings: [
              {
                id: 'F1',
                title: 'v2',
                kind: 'behavior-change',
                observedFacts: ['Updated'],
                inferredImpact: [],
                openQuestions: [],
                affectedModelIds: ['payments.orders_api'],
                evidence: [{ kind: 'commit', repo: 'api', sha: sha2 }]
              }
            ],
            changedModelIds: { added: [], modified: ['payments.orders_api'], removed: [] },
            coverage: { reviewedPaths: ['src/index.ts'], limits: [] },
            unknowns: [],
            blockers: []
          },
          null,
          2
        ),
        'utf-8'
      );
      expect(checkSync(wsDir, 'R2').ok).toBe(true);
      // As on a fresh clone, R1's local run artifacts are no longer available.
      fs.rmSync(path.join(wsDir, '.archdiff', 'runs', 'R1'), { recursive: true });
      // The cache has been replaced, but R2 isn't published until tracking is replaced.
      const failTracking = vi.spyOn(workspace, 'writeTracking').mockImplementationOnce(() => {
        throw new Error('interrupted publication');
      });
      try {
        expect(() => finishSync(wsDir, 'R2')).toThrow('interrupted publication');
      } finally {
        failTracking.mockRestore();
      }
      const restarted = await startExplorerServer(wsDir, { port: 0 });
      try {
        for (const server of [srv, restarted]) {
          const status = await (await fetch(`${server.url}/api/workspace`)).json();
          expect(status).toMatchObject({ latestReport: { runId: 'R1' }, modelStale: true });
          const model = await (await fetch(`${server.url}/api/model`)).json();
          expect(model).toMatchObject({ elements: { 'payments.orders_api': { title: 'Orders API v1' } } });
        }
      } finally {
        await restarted.close();
      }
      finishSync(wsDir, 'R2');

      const wsFinal = (await (await fetch(`${srv.url}/api/workspace`)).json()) as { modelStale: boolean };
      expect(wsFinal.modelStale).toBe(false);
      const mFinal = (await (await fetch(`${srv.url}/api/model`)).json()) as RawLikeC4Model;
      expect(mFinal.elements['payments.orders_api']?.title).toBe('Orders API v2');
      expect((await fetch(`${srv.url}/api/model?revision=${ws1.modelRevision}`)).status).toBe(409);

      // Finding 9: a real no-impact finish retains historical tags in the source.
      const sha3 = commitFiles(repoDir, { 'README.md': 'Docs only\n' }, 'docs');
      const plan3 = planSync(wsDir).plan!;
      fs.writeFileSync(path.join(wsDir, plan3.draftReportPath), JSON.stringify({
        ...JSON.parse(makeBootstrapDraft('R3', 'api', sha3, 'README.md')),
        kind: 'diff',
        headline: 'Docs only',
        findings: [],
        inputOutcomes: [{
          inputType: 'repo', id: 'api', status: 'no-architecture-impact', reason: 'Docs only',
          evidence: [{ kind: 'commit', repo: 'api', sha: sha3 }]
        }]
      }));
      expect(checkSync(wsDir, 'R3').ok).toBe(true);
      finishSync(wsDir, 'R3');
      const ws3 = await (await fetch(`${srv.url}/api/workspace`)).json() as ExplorerWorkspaceResponse;
      const raw = await (await fetch(`${srv.url}/api/model`)).json() as RawLikeC4Model;
      expect(ws3.latestReport?.runId).toBe('R3');
      expect(raw.views.recent_changes.nodes.length).toBeGreaterThan(0);
      const parsed = parseLikeC4Model(raw, ws3.latestReport);
      expect(parsed.diffItems).toEqual([]);
      const native = LikeC4Model.create(parsed.nativeModel as Parameters<typeof LikeC4Model.create>[0]);
      expect([...native.view('recent_changes').nodes()]).toEqual([]);
      const orders = (model: RawLikeC4Model) => model.views.index.nodes.find((n) => n.modelRef === 'payments.orders_api');
      expect(orders(raw)?.color).toBe('amber');
      expect(orders(parsed.nativeModel)?.color).toBe('primary');
      expect(orders(parsed.nativeModel)?.tags).not.toContain('modified');

      // View-only edits also change the diagram, even if no model element changed.
      const views = path.join(wsDir, 'model', 'views.c4');
      const original = fs.readFileSync(views, 'utf-8');
      fs.writeFileSync(views, original.replace('System Landscape', 'Draft View'));
      expect(await (await fetch(`${srv.url}/api/workspace`)).json()).toMatchObject({
        modelStale: true,
        modelDiagnostics: [{ code: 'MODEL_UNPUBLISHED_CHANGES' }]
      });

      // A clone has no local cache or run state. Only the finished inputs can be rebuilt.
      fs.rmSync(path.join(wsDir, '.archdiff'), { recursive: true });
      const clone = await startExplorerServer(wsDir, { port: 0 });
      try {
        expect((await fetch(`${clone.url}/api/model`)).status).toBe(503);
        expect((await fetch(`${clone.url}/api/model?mode=preview`)).status).toBe(200);
        fs.writeFileSync(views, original);
        expect(await (await fetch(`${clone.url}/api/model`)).json()).toMatchObject({
          views: { index: { title: 'System Landscape' } }
        });
      } finally {
        await clone.close();
      }
    } finally {
      await srv.close();
    }
  });

  it('Finding 9: treats empty latestReport changedModelIds as authoritative over historical #added/#modified tags', () => {
    const rawModel: RawLikeC4Model = {
      elements: {
        'sys.old_added': {
          id: 'sys.old_added',
          kind: 'container',
          title: 'Old Added Service',
          tags: ['added'],
          metadata: { commit: 'api@1111111', changeSummary: 'Old', businessReason: 'Old' }
        },
        'sys.other': {
          id: 'sys.other',
          kind: 'container',
          title: 'Other Service',
          tags: []
        }
      },
      relations: {
        rel1: {
          id: 'rel1',
          source: { model: 'sys.old_added' },
          target: { model: 'sys.other' },
          tags: ['modified'],
          metadata: { commit: 'api@1111111', changeSummary: 'Old rel', businessReason: 'Old' }
        }
      },
      views: {
        recent_changes: {
          id: 'recent_changes',
          _type: 'element',
          bounds: { x: 0, y: 0, width: 400, height: 300 },
          nodes: [
            {
              id: 'n1',
              parent: null,
              level: 0,
              children: [],
              title: 'Old Added Service',
              modelRef: 'sys.old_added',
              tags: ['added'],
              kind: 'container',
              x: 0,
              y: 0,
              width: 100,
              height: 60
            },
            {
              id: 'n2',
              parent: null,
              level: 0,
              children: [],
              title: 'Other Service',
              modelRef: 'sys.other',
              tags: [],
              kind: 'container',
              x: 200,
              y: 0,
              width: 100,
              height: 60
            }
          ],
          edges: [
            {
              id: 'e1',
              source: 'n1',
              target: 'n2',
              points: [
                [100, 30],
                [200, 30]
              ],
              relations: ['rel1'],
              tags: ['modified']
            }
          ]
        }
      }
    };

    const emptyReport: ChangeBrief = {
      schemaVersion: 1,
      runId: 'R2',
      generatedAt: new Date().toISOString(),
      kind: 'diff',
      headline: 'No-impact change',
      summary: 'No architectural changes.',
      inputOutcomes: [
        {
          inputType: 'repo',
          id: 'api',
          status: 'no-architecture-impact',
          reason: 'Comment-only change',
          evidence: [{ kind: 'commit', repo: 'api', sha: '2222222' }]
        }
      ],
      findings: [],
      changedModelIds: { added: [], modified: [], removed: [] },
      suggestedMappings: [],
      coverage: { reviewedPaths: ['README.md'], limits: [] },
      unknowns: [],
      blockers: []
    };

    // With an empty finished report, historical tags must NOT appear as latest changes
    const parsedEmpty = parseLikeC4Model(rawModel, emptyReport);
    expect(parsedEmpty.hasLatestReport).toBe(true);
    expect(parsedEmpty.diffItems).toEqual([]);
    expect(parsedEmpty.latestChangedSet.size).toBe(0);
    const recentEmpty = parsedEmpty.views.find((v) => v.id === 'recent_changes')!;
    expect(recentEmpty.nodes).toHaveLength(0);
    expect(recentEmpty.edges).toHaveLength(0);
    expect(
      getNodeChangeStatus(
        rawModel.views.recent_changes!.nodes[0]!,
        parsedEmpty.latestAddedSet,
        parsedEmpty.latestModifiedSet,
        parsedEmpty.hasLatestReport
      )
    ).toBeNull();
    expect(
      getEdgeChangeStatus(
        rawModel.views.recent_changes!.edges[0]!,
        parsedEmpty.latestAddedSet,
        parsedEmpty.latestModifiedSet,
        parsedEmpty.hasLatestReport
      )
    ).toBeNull();

    // When latestReport names a different ID, old tagged nodes still return null
    const otherReport: ChangeBrief = {
      ...emptyReport,
      runId: 'R3',
      changedModelIds: { added: ['sys.other'], modified: [], removed: [] }
    };
    const parsedOther = parseLikeC4Model(rawModel, otherReport);
    expect(parsedOther.diffItems.map((d) => d.id)).toEqual(['sys.other']);
    expect(parsedOther.nativeModel.views.recent_changes.nodes.map((n) => n.id)).toEqual(['n2']);
    expect(parsedOther.nativeModel.views.recent_changes.edges).toEqual([]);
    expect(parsedOther.nativeModel.elements['sys.old_added'].tags).not.toContain('added');
    expect(parsedOther.nativeModel.relations.rel1.tags).not.toContain('modified');
    expect(parseLikeC4Model(rawModel, null, true).diffItems).toEqual([]);
    expect(
      getNodeChangeStatus(
        rawModel.views.recent_changes!.nodes[0]!,
        parsedOther.latestAddedSet,
        parsedOther.latestModifiedSet,
        parsedOther.hasLatestReport
      )
    ).toBeNull();

    // When no report exists (null), historical tags are used as fallback
    const parsedFallback = parseLikeC4Model(rawModel, null);
    expect(parsedFallback.hasLatestReport).toBe(false);
    expect(parsedFallback.diffItems.map((d) => d.id).sort()).toEqual(['rel1', 'sys.old_added']);
    expect(
      getNodeChangeStatus(
        rawModel.views.recent_changes!.nodes[0]!,
        parsedFallback.latestAddedSet,
        parsedFallback.latestModifiedSet,
        parsedFallback.hasLatestReport
      )
    ).toBe('added');
  });

  it('Finding 10: paginates patches and files accurately with UTF-8 safety, mid-line cursors, and CLI truncation warnings', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'repo');
    const wsDir = path.join(base, 'ws');
    const initialLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}: initial`).join('\n') + '\n';
    const sha1 = initGitRepo(repoDir, { 'src/data.txt': initialLines });

    const longUtf8Line = `prefix-${'café🎉-'.repeat(45)}end\n`;
    const updatedLines =
      Array.from({ length: 30 }, (_, i) => `line ${i + 1}: updated value for pagination test`).join('\n') + '\n';
    const sha2 = commitFiles(
      repoDir,
      {
        'src/data.txt': updatedLines,
        'src/long.txt': `header\n${longUtf8Line}footer`,
        'src/emoji.txt': '🎉'
      },
      'update data and add long utf8 line'
    );

    // 1. Multi-page patch reconstruction with maxBytes: 256
    const fullPatch = readDiffPatch(repoDir, sha1, sha2, { paths: ['src/data.txt'], maxBytes: 1024 * 1024 });
    expect(fullPatch.truncated).toBe(false);
    expect(fullPatch.totalLines).toBeGreaterThan(20);

    let cursor: string | undefined;
    let reconstructedPatch = '';
    let pages = 0;
    while (true) {
      const page = readDiffPatch(repoDir, sha1, sha2, {
        paths: ['src/data.txt'],
        maxBytes: 256,
        cursor
      });
      pages++;
      expect(page.returnedBytes).toBeLessThanOrEqual(256);
      expect(page.returnedLines).toBeGreaterThan(0);
      expect(page.patch).not.toContain('\uFFFD');
      reconstructedPatch += page.patch;
      if (!page.truncated) {
        expect(page.nextCursor).toBeNull();
        break;
      }
      expect(page.nextCursor).toBeTruthy();
      cursor = page.nextCursor!;
    }
    expect(pages).toBeGreaterThan(2);
    expect(reconstructedPatch).toBe(fullPatch.patch);

    // 2. File pagination across a >500-byte single line with multi-byte UTF-8 characters
    const fullFile = readFileAtSha(repoDir, sha2, 'src/long.txt', { maxBytes: 1024 * 1024 });
    let fileCursor: string | undefined;
    let reconstructedFile = '';
    let sawMidLineCursor = false;
    while (true) {
      const page = readFileAtSha(repoDir, sha2, 'src/long.txt', { maxBytes: 120, cursor: fileCursor });
      expect(page.content).not.toContain('\uFFFD');
      reconstructedFile += page.content;
      if (!page.truncated) break;
      if (page.nextStartLine === null) sawMidLineCursor = true;
      fileCursor = page.nextCursor!;
    }
    expect(sawMidLineCursor).toBe(true);
    expect(reconstructedFile).toBe(fullFile.content);
    expect(() => readFileAtSha(repoDir, sha2, 'src/emoji.txt', { maxBytes: 2 })).toThrow(/max-bytes/);
    expect(() => readFileAtSha(repoDir, sha2, 'src/emoji.txt', { cursor: '99:0' })).toThrow(/cursor/);

    // 3. Plain CLI `sync read` prints truncation warning to stderr
    expect(runCli(['init', wsDir, '--name', 'f10', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'app', repoDir, '--json'], wsDir).exitCode).toBe(0);
    const plan = planSync(wsDir).plan!;
    const readCli = spawnSync(
      process.execPath,
      [CLI_BIN, 'sync', 'read', plan.runId, '--repo', 'app', '--path', 'src/long.txt', '--max-bytes', '120'],
      { cwd: wsDir, encoding: 'utf-8' }
    );
    expect(readCli.status).toBe(0);
    expect(readCli.stderr).toContain('truncated');
    expect(readCli.stderr).toContain('--cursor');
    const midLine = spawnSync(
      process.execPath,
      [CLI_BIN, 'sync', 'read', plan.runId, '--repo', 'app', '--path', 'src/long.txt', '--max-bytes', '120', '--cursor', '1:0'],
      { cwd: wsDir, encoding: 'utf-8' }
    );
    const continuation = midLine.stderr.match(/--cursor (\d+:\d+)/)?.[1];
    expect(continuation).toBeTruthy();
    const rest = runCli(['sync', 'read', plan.runId, '--repo', 'app', '--path', 'src/long.txt', '--cursor', continuation!], wsDir);
    expect(readCli.stdout + midLine.stdout + rest.stdout).toBe(fullFile.content);
  });

  it('Finding 11: keeps .git/index untouched on mtime-only changes and handles UTF-8/renamed paths via -z', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'repo');
    const wsDir = path.join(base, 'ws');
    const sha1 = initGitRepo(repoDir, { 'src/old name.txt': 'hello\n' });

    // Timestamp-only touch of tracked file
    const trackedFile = path.join(repoDir, 'src', 'old name.txt');
    const future = new Date(Date.now() + 10_000);
    fs.utimesSync(trackedFile, future, future);

    const indexPath = path.join(repoDir, '.git', 'index');
    const indexBefore = fs.statSync(indexPath);
    const indexHashBefore = crypto.createHash('sha256').update(fs.readFileSync(indexPath)).digest('hex');

    const probe1 = probeRepo(repoDir, 'HEAD', sha1);
    expect(probe1.dirtyFilesCount).toBe(0);

    const indexAfter = fs.statSync(indexPath);
    const indexHashAfter = crypto.createHash('sha256').update(fs.readFileSync(indexPath)).digest('hex');
    expect(indexAfter.mtimeMs).toBe(indexBefore.mtimeMs);
    expect(indexHashAfter).toBe(indexHashBefore);

    // Commit UTF-8 filename and rename with spaces
    fs.renameSync(trackedFile, path.join(repoDir, 'src', 'café-renamed.txt'));
    const sha2 = commitFiles(
      repoDir,
      { 'src/café.txt': 'espresso\n', 'src/[x].txt': 'brackets\n', 'src/x.txt': 'x\n' },
      'add utf8 file and rename'
    );

    const tree = listTreeAtSha(repoDir, sha2);
    expect(tree.map((e) => e.path)).toContain('src/café.txt');
    expect(tree.map((e) => e.path)).toContain('src/café-renamed.txt');
    expect(listTreeAtSha(repoDir, sha2, 'src/[x].txt').map((e) => e.path)).toEqual(['src/[x].txt']);

    const probe2 = probeRepo(repoDir, 'HEAD', sha1);
    const renameEntry = probe2.changedFiles.find((f) => f.path === 'src/café-renamed.txt');
    expect(renameEntry).toBeDefined();
    expect(renameEntry?.status.startsWith('R')).toBe(true);
    expect(renameEntry?.previousPath).toBe('src/old name.txt');

    expect(runCli(['init', wsDir, '--name', 'f11', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'app', repoDir, '--json'], wsDir).exitCode).toBe(0);
    const plan = planSync(wsDir).plan!;
    const readRes = readSync(wsDir, plan.runId, { repo: 'app', path: 'src/café.txt' });
    expect('content' in readRes && readRes.content).toBe('espresso\n');
    const first = readSync(wsDir, plan.runId, { repo: 'app', tree: true, maxLines: 2 });
    expect(first).toMatchObject({ entries: tree.slice(0, 2), truncated: true, nextCursor: '2:0' });
    expect(readSync(wsDir, plan.runId, { repo: 'app', tree: true, cursor: '2:0' })).toMatchObject({
      entries: tree.slice(2), truncated: false, nextCursor: null
    });
  });

  it('Finding 12: keeps --repo selection repo-only unless --docs is passed, and returns empty for unmatched --component', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const apiRepo = path.join(base, 'api');
    const uiRepo = path.join(base, 'ui');
    const wsDir = path.join(base, 'ws');
    const notePath = path.join(base, 'notes.md');

    const apiSha1 = initGitRepo(apiRepo, { 'src/orders.ts': 'export const a = 1;\n' });
    const uiSha1 = initGitRepo(uiRepo, { 'src/app.ts': 'export const u = 1;\n' });
    fs.writeFileSync(notePath, '# Unassociated Note\nInitial.\n', 'utf-8');

    expect(runCli(['init', wsDir, '--name', 'f12', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', apiRepo, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'ui', uiRepo, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['doc', 'add', notePath, '--json'], wsDir).exitCode).toBe(0);

    // Bootstrap all first
    writeModelV1(wsDir, 'Orders API');
    const p1 = planSync(wsDir).plan!;
    fs.writeFileSync(
      path.join(wsDir, p1.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'R1',
        generatedAt: new Date().toISOString(),
        kind: 'bootstrap',
        headline: 'Bootstrap',
        summary: 'Init',
        inputOutcomes: [
          { inputType: 'repo', id: 'api', status: 'updated', reason: 'ok', evidence: [{ kind: 'commit', repo: 'api', sha: apiSha1 }] },
          { inputType: 'repo', id: 'ui', status: 'updated', reason: 'ok', evidence: [{ kind: 'commit', repo: 'ui', sha: uiSha1 }] },
          {
            inputType: 'doc',
            id: 'notes.md',
            status: 'no-architecture-impact',
            reason: 'ok',
            evidence: [{ kind: 'doc', path: 'notes.md', sha256: p1.docs[0]!.sha256! }]
          }
        ],
        findings: [],
        changedModelIds: { added: [], modified: [], removed: [] },
        coverage: { reviewedPaths: ['src/orders.ts'], limits: ['Initial'] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );
    expect(checkSync(wsDir, 'R1').ok).toBe(true);
    finishSync(wsDir, 'R1');

    // Change api, ui, and unassociated notes.md
    fs.renameSync(path.join(apiRepo, 'src/orders.ts'), path.join(apiRepo, 'src/moved.ts'));
    const apiSha2 = commitFiles(apiRepo, { 'src/[x].ts': 'literal\n', 'src/x.ts': 'unrelated\n' }, 'api change');
    commitFiles(uiRepo, { 'src/app.ts': 'export const u = 2;\n' }, 'ui change');
    fs.writeFileSync(path.join(wsDir, 'docs', 'context', 'notes.md'), '# Unassociated Note\nUpdated!\n', 'utf-8');

    // `sync plan --repo api` must NOT include notes.md or ui
    const planApiOnly = runCli(['sync', 'plan', '--repo', 'api', '--json'], wsDir);
    expect(planApiOnly.exitCode).toBe(0);
    const p2 = parseCliJson<{ plan: { runId: string; repos: Array<{ alias: string }>; docs: unknown[]; draftReportPath: string } }>(planApiOnly).data!.plan;
    expect(p2.repos.map((r) => r.alias)).toEqual(['api']);
    expect(p2.docs).toEqual([]);

    // Unmatched --component returns empty changedFiles and empty patch (not full diff)
    const diffSummary = diffSync(wsDir, p2.runId, { repo: 'api', component: 'nonexistent_comp' });
    expect('changedFiles' in diffSummary && diffSummary.changedFiles).toEqual([]);
    const diffPatch = diffSync(wsDir, p2.runId, { repo: 'api', patch: true, component: 'nonexistent_comp' });
    expect('patch' in diffPatch && diffPatch.patch).toBe('');
    expect('returnedLines' in diffPatch && diffPatch.returnedLines).toBe(0);
    expect(diffSummary).toMatchObject({ unmappedFiles: [], diffStat: '' });
    const filtered = (filter: string, patch = true) =>
      diffSync(wsDir, p2.runId, { repo: 'api', paths: [filter], patch });
    expect(filtered('src/*.ts')).toMatchObject({ patch: '' });
    expect(filtered('src/[x].ts')).toMatchObject({ patch: expect.stringContaining('+literal') });
    expect(filtered('src/[x].ts', false)).toMatchObject({
      unmappedFiles: ['src/[x].ts'],
      diffStat: expect.stringContaining('1 file changed')
    });
    expect(filtered('src/orders.ts')).toMatchObject({ patch: expect.stringContaining('rename to src/moved.ts') });
    expect(filtered('src/moved.ts')).toMatchObject({ patch: expect.stringContaining('rename from src/orders.ts') });
    const plain = runCli(['sync', 'diff', p2.runId, '--repo', 'api', '--patch', '--max-bytes', '5'], wsDir);
    expect(plain.stdout).toBe('diff ');

    // Finishing R2 leaves ui and notes.md checkpoints untouched
    const trackingBefore = JSON.parse(fs.readFileSync(path.join(wsDir, 'tracking.json'), 'utf-8')) as {
      docs: Record<string, { sha256: string }>;
      repos: Record<string, { lastSyncedSha: string }>;
    };
    fs.writeFileSync(
      path.join(wsDir, p2.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: p2.runId,
        generatedAt: new Date().toISOString(),
        kind: 'diff',
        headline: 'API no-impact',
        summary: 'No arch impact',
        inputOutcomes: [
          { inputType: 'repo', id: 'api', status: 'no-architecture-impact', reason: 'const change', evidence: [{ kind: 'commit', repo: 'api', sha: apiSha2 }] }
        ],
        findings: [],
        changedModelIds: { added: [], modified: [], removed: [] },
        coverage: { reviewedPaths: ['src/orders.ts'], limits: [] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );
    expect(checkSync(wsDir, p2.runId).ok).toBe(true);
    finishSync(wsDir, p2.runId);

    const trackingAfter = JSON.parse(fs.readFileSync(path.join(wsDir, 'tracking.json'), 'utf-8')) as {
      docs: Record<string, { sha256: string }>;
      repos: Record<string, { lastSyncedSha: string }>;
    };
    expect(trackingAfter.docs['notes.md']?.sha256).toBe(trackingBefore.docs['notes.md']?.sha256);
    expect(trackingAfter.repos.ui?.lastSyncedSha).toBe(uiSha1);

    // `sync plan --repo api --docs` DOES include docs
    const apiSha3 = commitFiles(apiRepo, { 'src/orders.ts': 'export const a = 3;\n' }, 'api change 2');
    expect(apiSha3).toBeTruthy();
    const planWithDocs = runCli(['sync', 'plan', '--repo', 'api', '--docs', '--json'], wsDir);
    expect(planWithDocs.exitCode).toBe(0);
    const p3 = parseCliJson<{ plan: { docs: Array<{ path: string }> } }>(planWithDocs).data!.plan;
    expect(p3.docs.map((d) => d.path)).toEqual(['notes.md']);
  });

  it('Finding 13: rejects malformed planning JSON and enforces loopback binding and Origin/Host validation', async () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'repo');
    const wsDir = path.join(base, 'ws');
    initGitRepo(repoDir, { 'README.md': '# Repo' });
    expect(runCli(['init', wsDir, '--name', 'f13', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', repoDir, '--json'], wsDir).exitCode).toBe(0);

    // Reject non-loopback hosts in server API and CLI
    await expect(startExplorerServer(wsDir, { host: '0.0.0.0', port: 0 })).rejects.toThrow(/non-loopback/i);
    const cliNonLoopback = runCli(['ui', '--host', '0.0.0.0', '--json'], wsDir);
    expect(cliNonLoopback.exitCode).toBe(2);
    expect(parseCliJson(cliNonLoopback).error?.code).toBe('NON_LOOPBACK_HOST');

    const srv = await startExplorerServer(wsDir, { port: 0 });
    try {
      // Malformed JSON -> 400, no run created
      const badJsonRes = await fetch(`${srv.url}/api/runs/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{invalid'
      });
      expect(badJsonRes.status).toBe(400);
      expect(fs.readdirSync(path.join(wsDir, '.archdiff', 'runs'))).toHaveLength(0);

      // JSON `null` -> 400, no run created
      const nullJsonRes = await fetch(`${srv.url}/api/runs/plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: 'null'
      });
      expect(nullJsonRes.status).toBe(400);
      for (const body of ['', '  ', '[]', '{"unknown":true}', '{"repos":[]}']) {
        const response = await fetch(`${srv.url}/api/runs/plan`, { method: 'POST', body });
        expect(response.status, body).toBe(400);
      }
      expect(fs.readdirSync(path.join(wsDir, '.archdiff', 'runs'))).toHaveLength(0);

      // Wrong-port loopback Origin -> 403
      const wrongPortRes = await fetch(`${srv.url}/api/intent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: `http://127.0.0.1:${srv.port + 1}`
        },
        body: JSON.stringify({ id: 'x', businessReason: 'bad' })
      });
      expect(wrongPortRes.status).toBe(403);
      for (const origin of [`http://localhost:${srv.port}`, `${srv.url}/not-an-origin`]) {
        const response = await fetch(`${srv.url}/api/intent`, {
          method: 'POST',
          headers: { Origin: origin },
          body: JSON.stringify({ id: 'x', businessReason: 'bad' })
        });
        expect(response.status, origin).toBe(403);
      }

      // Spoofed matching Host + Origin -> 403 (using node:http since fetch forbids custom Host)
      const spoofStatus = await new Promise<number>((resolve, reject) => {
        const req = http.request(
          {
            hostname: '127.0.0.1',
            port: srv.port,
            path: '/api/intent',
            method: 'POST',
            headers: {
              Host: `evil.example:${srv.port}`,
              Origin: `http://evil.example:${srv.port}`,
              'Content-Type': 'application/json'
            }
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          }
        );
        req.on('error', reject);
        req.end(JSON.stringify({ id: 'x', businessReason: 'bad' }));
      });
      expect(spoofStatus).toBe(403);

      // Valid loopback Origin + valid `{}` body -> 200 and creates R1
      const okPlanRes = await fetch(`${srv.url}/api/runs/plan`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: srv.url
        },
        body: '{}'
      });
      expect(okPlanRes.status).toBe(200);
      expect(fs.readdirSync(path.join(wsDir, '.archdiff', 'runs'))).toEqual(['R1']);
    } finally {
      await srv.close();
    }
  });

  it('Finding 14: renames case-colliding CSS files to distinct global.css and layout.css', () => {
    const repoRoot = path.resolve('.');
    expect(fs.existsSync(path.join(repoRoot, 'web', 'src', 'global.css'))).toBe(true);
    expect(fs.existsSync(path.join(repoRoot, 'web', 'src', 'layout.css'))).toBe(true);
    expect(fs.readdirSync(path.join(repoRoot, 'web', 'src'))).not.toContain('app.css');
    expect(fs.readdirSync(path.join(repoRoot, 'web', 'src'))).not.toContain('App.css');

    // Verify no case-folding collisions across src/ and web/src/
    const collect = (dir: string, acc: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) collect(full, acc);
        else acc.push(full);
      }
      return acc;
    };
    const allFiles = [
      ...collect(path.join(repoRoot, 'src')),
      ...collect(path.join(repoRoot, 'web', 'src'))
    ];
    const lowerSet = new Set(allFiles.map((f) => f.toLowerCase()));
    expect(lowerSet.size).toBe(allFiles.length);
  });
});
