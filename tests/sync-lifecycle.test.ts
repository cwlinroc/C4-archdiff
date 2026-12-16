import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { commitFiles, initGitRepo, makeTempDir, parseCliJson, runCli } from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Step 2: full terminal sync lifecycle, validation, and recovery', () => {
  it('runs bootstrap -> single-repo diff -> cross-repo diff -> docs-only -> no-op -> failure & recovery checks', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const apiRepo = path.join(base, 'api');
    const uiRepo = path.join(base, 'ui');
    const wsDir = path.join(base, 'arch');
    const notePath = path.join(base, 'retries.md');

    const apiSha1 = initGitRepo(apiRepo, { 'src/orders.ts': 'export function createOrder() {}\n' });
    const uiSha1 = initGitRepo(uiRepo, { 'src/retry.ts': 'export function sendCheckout() {}\n' });
    fs.writeFileSync(notePath, '# Retries\nInitial note.\n', 'utf-8');

    expect(runCli(['init', wsDir, '--name', 'payments', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'api', apiRepo, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'ui', uiRepo, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['doc', 'add', notePath, '--json'], wsDir).exitCode).toBe(0);

    // 1. Bootstrap sync (R1)
    const plan1 = parseCliJson<{ plan: { runId: string; draftReportPath: string; docs: Array<{ sha256: string }> } }>(
      runCli(['sync', 'plan', '--json'], wsDir)
    ).data!.plan;
    expect(plan1.runId).toBe('R1');

    // Test pinned read during bootstrap
    const treeRes = runCli(['sync', 'read', 'R1', '--repo', 'api', '--tree', '--json'], wsDir);
    expect(treeRes.exitCode).toBe(0);
    expect(parseCliJson<{ entries: Array<{ path: string }> }>(treeRes).data!.entries[0]!.path).toBe('src/orders.ts');

    const docReadRes = runCli(['sync', 'read', 'R1', '--doc', 'retries.md', '--json'], wsDir);
    expect(docReadRes.exitCode).toBe(0);
    expect(parseCliJson<{ content: string }>(docReadRes).data!.content).toContain('Initial note');

    // Write baseline model
    fs.writeFileSync(
      path.join(wsDir, 'model', 'system.c4'),
      `model {
  shopper = actor 'Shopper'
  payments = system 'Payments System' {
    ui_app = container 'Checkout UI' {
      description 'Web checkout'
    }
    orders_api = container 'Orders API' {
      description 'Order service'
    }
  }
  shopper -> payments.ui_app 'Uses'
  payments.ui_app -> payments.orders_api 'Submits order'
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
    style element.tag = #added { color green }
    style element.tag = #modified { color amber }
    style element.tag = #needs-intent { border dashed }
    autoLayout TopBottom
  }
  view recent_changes {
    title 'Latest Architectural Changes'
    include * where tag is #added or tag is #modified, * <-> * where tag is #added or tag is #modified
    autoLayout LeftRight
  }
}
`,
      'utf-8'
    );

    const docSha1 = plan1.docs[0]!.sha256;
    fs.writeFileSync(
      path.join(wsDir, plan1.draftReportPath),
      JSON.stringify(
        {
          schemaVersion: 1,
          runId: 'R1',
          generatedAt: new Date().toISOString(),
          kind: 'bootstrap',
          headline: 'Initial baseline map of Checkout UI and Orders API',
          summary: 'Checkout UI submits orders to Orders API.',
          inputOutcomes: [
            {
              inputType: 'repo',
              id: 'api',
              status: 'updated',
              reason: 'Mapped Orders API',
              evidence: [{ kind: 'file', repo: 'api', sha: apiSha1, path: 'src/orders.ts' }]
            },
            {
              inputType: 'repo',
              id: 'ui',
              status: 'updated',
              reason: 'Mapped Checkout UI',
              evidence: [{ kind: 'file', repo: 'ui', sha: uiSha1, path: 'src/retry.ts' }]
            },
            {
              inputType: 'doc',
              id: 'retries.md',
              status: 'updated',
              reason: 'Captured initial design context',
              evidence: [{ kind: 'doc', path: 'retries.md', sha256: docSha1 }]
            }
          ],
          findings: [
            {
              id: 'F1',
              title: 'Checkout UI calls Orders API',
              kind: 'architecture-overview',
              observedFacts: ['Both services exist in initial repos.'],
              inferredImpact: [],
              openQuestions: [],
              affectedModelIds: ['payments.ui_app', 'payments.orders_api'],
              evidence: [{ kind: 'commit', repo: 'api', sha: apiSha1 }]
            }
          ],
          changedModelIds: { added: [], modified: [], removed: [] },
          coverage: {
            reviewedPaths: ['src/orders.ts', 'src/retry.ts'],
            limits: ['Only entry point files inspected during bootstrap.']
          },
          unknowns: [],
          blockers: []
        },
        null,
        2
      ),
      'utf-8'
    );

    expect(runCli(['sync', 'check', 'R1', '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['sync', 'finish', 'R1', '--json'], wsDir).exitCode).toBe(0);
    // Idempotent retry
    const retryRes = runCli(['sync', 'finish', 'R1', '--json'], wsDir);
    expect(retryRes.exitCode).toBe(0);
    expect(parseCliJson<{ alreadyFinished: boolean }>(retryRes).data!.alreadyFinished).toBe(true);

    // No-op when nothing changed
    const noopRes = runCli(['sync', 'plan', '--json'], wsDir);
    expect(noopRes.exitCode).toBe(0);
    expect(parseCliJson<{ noOp: boolean }>(noopRes).data!.noOp).toBe(true);

    // 2. Cross-repo change (R2)
    const apiSha2 = commitFiles(apiRepo, { 'src/orders.ts': 'export function createOrder(reqId: string) {}\n' }, 'api: dedupe request ID');
    const uiSha2 = commitFiles(uiRepo, { 'src/retry.ts': 'export function sendCheckout(reqId: string) {}\n' }, 'ui: reuse request ID on retry');

    const plan2Res = runCli(['sync', 'plan', '--json'], wsDir);
    expect(plan2Res.exitCode).toBe(0);
    const plan2 = parseCliJson<{ plan: { runId: string; draftReportPath: string } }>(plan2Res).data!.plan;
    expect(plan2.runId).toBe('R2');

    // Bounded diff patch
    const diffRes = runCli(['sync', 'diff', 'R2', '--repo', 'api', '--patch', '--json'], wsDir);
    expect(diffRes.exitCode).toBe(0);
    expect(parseCliJson<{ patch: string }>(diffRes).data!.patch).toContain('createOrder(reqId: string)');

    // Update model with #modified and #needs-intent
    fs.writeFileSync(
      path.join(wsDir, 'model', 'system.c4'),
      `model {
  shopper = actor 'Shopper'
  payments = system 'Payments System' {
    ui_app = container 'Checkout UI' {
      #modified
      #needs-intent
      description 'Web checkout with idempotent retry'
      metadata {
        commit 'ui@${uiSha2.slice(0, 7)}'
        changeSummary 'Reuses request ID on retry'
        businessReason 'PENDING_USER_INPUT'
      }
    }
    orders_api = container 'Orders API' {
      #modified
      description 'Order service with deduplication'
      metadata {
        commit 'api@${apiSha2.slice(0, 7)}'
        changeSummary 'Recognizes duplicate request IDs'
        businessReason 'Prevents duplicate order creation on network retries'
      }
    }
  }
  shopper -> payments.ui_app 'Uses'
  payments.ui_app -> payments.orders_api 'Submits order'
}
`,
      'utf-8'
    );

    const draft2Path = path.join(wsDir, plan2.draftReportPath);
    const validDraft2 = {
      schemaVersion: 1,
      runId: 'R2',
      generatedAt: new Date().toISOString(),
      kind: 'diff',
      headline: 'Checkout retries now reuse the same request ID',
      summary: 'UI sends request ID on retry; API deduplicates.',
      inputOutcomes: [
        {
          inputType: 'repo',
          id: 'api',
          status: 'updated',
          reason: 'Updated Orders API',
          evidence: [{ kind: 'commit', repo: 'api', sha: apiSha2 }]
        },
        {
          inputType: 'repo',
          id: 'ui',
          status: 'updated',
          reason: 'Updated Checkout UI',
          evidence: [{ kind: 'commit', repo: 'ui', sha: uiSha2 }]
        }
      ],
      findings: [
        {
          id: 'F1',
          title: 'Idempotent checkout retries',
          kind: 'behavior-change',
          observedFacts: ['UI reuses request ID; API deduplicates.'],
          inferredImpact: ['Could prevent duplicate orders.'],
          openQuestions: ['Why did the retry policy change?'],
          affectedModelIds: ['payments.ui_app', 'payments.orders_api'],
          evidence: [
            { kind: 'file', repo: 'ui', sha: uiSha2, path: 'src/retry.ts' },
            { kind: 'file', repo: 'api', sha: apiSha2, path: 'src/orders.ts' }
          ]
        }
      ],
      changedModelIds: {
        added: [],
        modified: ['payments.ui_app', 'payments.orders_api'],
        removed: []
      },
      coverage: { reviewedPaths: ['src/orders.ts', 'src/retry.ts'], limits: [] },
      unknowns: ['Retry backoff policy rationale'],
      blockers: []
    };

    // Bad evidence ref fails check (exit 4)
    fs.writeFileSync(
      draft2Path,
      JSON.stringify({
        ...validDraft2,
        findings: [
          {
            ...validDraft2.findings[0],
            evidence: [{ kind: 'commit', repo: 'api', sha: 'deadbeef1234' }]
          }
        ]
      }),
      'utf-8'
    );
    expect(runCli(['sync', 'check', 'R2', '--json'], wsDir).exitCode).toBe(4);

    // Valid draft2 passes check
    fs.writeFileSync(draft2Path, JSON.stringify(validDraft2, null, 2), 'utf-8');
    expect(runCli(['sync', 'check', 'R2', '--json'], wsDir).exitCode).toBe(0);

    // Editing draft2 after check blocks finish (exit 3)
    fs.writeFileSync(draft2Path, JSON.stringify({ ...validDraft2, headline: 'Edited after check' }), 'utf-8');
    const editedFinish = runCli(['sync', 'finish', 'R2', '--json'], wsDir);
    expect(editedFinish.exitCode).toBe(3);
    expect(parseCliJson(editedFinish).error?.code).toBe('EDITED_AFTER_CHECK');

    // Re-check and finish cleanly
    expect(runCli(['sync', 'check', 'R2', '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['sync', 'finish', 'R2', '--json'], wsDir).exitCode).toBe(0);

    // 3. Docs-only update (R3)
    fs.writeFileSync(path.join(wsDir, 'docs', 'context', 'retries.md'), '# Retries\nPolicy updated for mobile timeouts.\n', 'utf-8');
    const plan3Res = runCli(['sync', 'plan', '--docs', '--json'], wsDir);
    expect(plan3Res.exitCode).toBe(0);
    const plan3 = parseCliJson<{ plan: { runId: string; kind: string; draftReportPath: string; docs: Array<{ sha256: string }> } }>(plan3Res).data!.plan;
    expect(plan3.runId).toBe('R3');
    expect(plan3.kind).toBe('docs-only');

    fs.writeFileSync(
      path.join(wsDir, plan3.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: 'R3',
        generatedAt: new Date().toISOString(),
        kind: 'docs-only',
        headline: 'Design note clarifies mobile timeout rationale',
        summary: 'No code or C4 topology changes.',
        inputOutcomes: [
          {
            inputType: 'doc',
            id: 'retries.md',
            status: 'no-architecture-impact',
            reason: 'Clarifies rationale without changing components.',
            evidence: [{ kind: 'doc', path: 'retries.md', sha256: plan3.docs[0]!.sha256 }]
          }
        ],
        findings: [],
        changedModelIds: { added: [], modified: [], removed: [] },
        coverage: { reviewedPaths: ['docs/context/retries.md'], limits: [] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );
    expect(runCli(['sync', 'check', 'R3', '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['sync', 'finish', 'R3', '--json'], wsDir).exitCode).toBe(0);

    // 4. Moving branch during run + intent mismatch + blocker + lock contention
    const uiSha3 = commitFiles(uiRepo, { 'src/retry.ts': 'export function sendCheckout(reqId: string, attempt: number) {}\n' }, 'ui: track attempt');
    const plan4 = parseCliJson<{ plan: { runId: string; draftReportPath: string } }>(
      runCli(['sync', 'plan', '--repo', 'ui', '--json'], wsDir)
    ).data!.plan;
    expect(plan4.runId).toBe('R4');

    // New commit lands on uiRepo while R4 is active -> R4 stays pinned to uiSha3
    const uiSha4 = commitFiles(uiRepo, { 'src/retry.ts': 'export function sendCheckout(reqId: string, attempt: number, v: number) {}\n' }, 'ui: add v');
    const readPinned = parseCliJson<{ content: string }>(
      runCli(['sync', 'read', 'R4', '--repo', 'ui', '--path', 'src/retry.ts', '--json'], wsDir)
    ).data!;
    expect(readPinned.content).not.toContain('v: number');

    // #needs-intent without PENDING_USER_INPUT fails check
    const systemC4Path = path.join(wsDir, 'model', 'system.c4');
    const prevSystemC4 = fs.readFileSync(systemC4Path, 'utf-8');
    const r4ValidSystemC4 = prevSystemC4
      .replace(`commit 'ui@${uiSha2.slice(0, 7)}'`, `commit 'ui@${uiSha3.slice(0, 7)}'`)
      .replace("changeSummary 'Reuses request ID on retry'", "changeSummary 'Tracks retry attempt count'");
    fs.writeFileSync(
      systemC4Path,
      r4ValidSystemC4.replace("businessReason 'PENDING_USER_INPUT'", "businessReason 'Already known'"),
      'utf-8'
    );
    const draft4Path = path.join(wsDir, plan4.draftReportPath);
    const validDraft4 = {
      schemaVersion: 1,
      runId: 'R4',
      generatedAt: new Date().toISOString(),
      kind: 'diff',
      headline: 'UI tracks retry attempt count',
      summary: 'Attempt count added to checkout retry.',
      inputOutcomes: [
        {
          inputType: 'repo',
          id: 'ui',
          status: 'updated',
          reason: 'Updated retry signature',
          evidence: [{ kind: 'commit', repo: 'ui', sha: uiSha3 }]
        }
      ],
      findings: [],
      changedModelIds: { added: [], modified: ['payments.ui_app'], removed: [] },
      coverage: { reviewedPaths: ['src/retry.ts'], limits: [] },
      unknowns: [],
      blockers: []
    };
    fs.writeFileSync(draft4Path, JSON.stringify(validDraft4, null, 2), 'utf-8');
    const mismatchCheck = runCli(['sync', 'check', 'R4', '--json'], wsDir);
    expect(mismatchCheck.exitCode).toBe(4);
    expect(
      parseCliJson<{ diagnostics: Array<{ code: string }> }>(mismatchCheck).data!.diagnostics.some(
        (d) => d.code === 'INTENT_TAG_MISMATCH'
      )
    ).toBe(true);

    // Restore valid model + test blocker in draft brief
    fs.writeFileSync(systemC4Path, r4ValidSystemC4, 'utf-8');
    fs.writeFileSync(
      draft4Path,
      JSON.stringify({ ...validDraft4, blockers: ['Missing API contract'] }, null, 2),
      'utf-8'
    );
    const blockerCheck = runCli(['sync', 'check', 'R4', '--json'], wsDir);
    expect(blockerCheck.exitCode).toBe(4);
    expect(
      parseCliJson<{ diagnostics: Array<{ code: string }> }>(blockerCheck).data!.diagnostics.some(
        (d) => d.code === 'REPORT_HAS_BLOCKERS'
      )
    ).toBe(true);

    // Pass check, test lock contention, then finish
    fs.writeFileSync(draft4Path, JSON.stringify(validDraft4, null, 2), 'utf-8');
    expect(runCli(['sync', 'check', 'R4', '--json'], wsDir).exitCode).toBe(0);
    const lockPath = path.join(wsDir, '.archdiff', 'finish.lock');
    fs.writeFileSync(lockPath, '{"pid":99999}', 'utf-8');
    const lockedFinish = runCli(['sync', 'finish', 'R4', '--json'], wsDir);
    expect(lockedFinish.exitCode).toBe(3);
    expect(parseCliJson(lockedFinish).error?.code).toBe('FINISH_LOCKED');
    fs.rmSync(lockPath);
    expect(runCli(['sync', 'finish', 'R4', '--json'], wsDir).exitCode).toBe(0);

    // Next plan picks up uiSha4
    const plan5 = parseCliJson<{ plan: { runId: string; repos: Array<{ toSha: string }> } }>(
      runCli(['sync', 'plan', '--repo', 'ui', '--json'], wsDir)
    ).data!.plan;
    expect(plan5.runId).toBe('R5');
    expect(plan5.repos[0]?.toSha).toBe(uiSha4);

    // 5. Stale doc on disk fails check
    fs.writeFileSync(path.join(wsDir, 'docs', 'context', 'retries.md'), '# Retries\nv2\n', 'utf-8');
    const plan6 = parseCliJson<{ plan: { runId: string; draftReportPath: string; docs: Array<{ sha256: string }> } }>(
      runCli(['sync', 'plan', '--docs', '--json'], wsDir)
    ).data!.plan;
    fs.writeFileSync(path.join(wsDir, 'docs', 'context', 'retries.md'), '# Retries\nv3 edited mid-run\n', 'utf-8');
    fs.writeFileSync(
      path.join(wsDir, plan6.draftReportPath),
      JSON.stringify({
        schemaVersion: 1,
        runId: plan6.runId,
        generatedAt: new Date().toISOString(),
        kind: 'docs-only',
        headline: 'Stale doc test',
        summary: 'Test',
        inputOutcomes: [
          {
            inputType: 'doc',
            id: 'retries.md',
            status: 'no-architecture-impact',
            reason: 'Test',
            evidence: [{ kind: 'doc', path: 'retries.md', sha256: plan6.docs[0]!.sha256 }]
          }
        ],
        findings: [],
        changedModelIds: { added: [], modified: [], removed: [] },
        coverage: { reviewedPaths: [], limits: [] },
        unknowns: [],
        blockers: []
      }),
      'utf-8'
    );
    const staleDocCheck = runCli(['sync', 'check', plan6.runId, '--json'], wsDir);
    expect(staleDocCheck.exitCode).toBe(3);
    expect(parseCliJson(staleDocCheck).ok).toBe(false);
    expect(
      parseCliJson<{ diagnostics: Array<{ code: string }> }>(staleDocCheck).data!.diagnostics.some(
        (d) => d.code === 'STALE_DOC'
      )
    ).toBe(true);

    // 6. Blocked tracking-ahead & diverged tests
    execFileSync('git', ['-C', apiRepo, 'reset', '--hard', 'HEAD~1'], { stdio: 'ignore' });
    const blockedStatus = parseCliJson<{ repos: Array<{ alias: string; state: string }> }>(
      runCli(['status', '--json'], wsDir)
    ).data!;
    expect(blockedStatus.repos.find((r) => r.alias === 'api')?.state).toBe('blocked-tracking-ahead');
    expect(runCli(['sync', 'plan', '--repo', 'api', '--json'], wsDir).exitCode).toBe(3);

    // Commit on reset apiRepo -> diverges from apiSha2
    commitFiles(apiRepo, { 'src/orders.ts': 'export const diverged = true;\n' }, 'diverged commit');
    const divergedStatus = parseCliJson<{ repos: Array<{ alias: string; state: string }> }>(
      runCli(['status', '--json'], wsDir)
    ).data!;
    expect(divergedStatus.repos.find((r) => r.alias === 'api')?.state).toBe('blocked-diverged');
    expect(runCli(['sync', 'plan', '--repo', 'api', '--json'], wsDir).exitCode).toBe(3);
  });
});
