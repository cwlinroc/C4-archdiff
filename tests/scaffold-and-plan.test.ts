import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initGitRepo, makeTempDir, parseCliJson, runCli } from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Step 1: scaffold, init, link, docs, doctor, and sync plan', () => {
  it('supports --dry-run, refuses overwrite conflicts, and plans two unmapped repos + design note without writing checkpoints', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const apiRepo = path.join(base, 'payments-api');
    const uiRepo = path.join(base, 'checkout-ui');
    const wsDir = path.join(base, 'payments-arch');
    const notePath = path.join(base, 'retries.md');

    const apiSha = initGitRepo(apiRepo, {
      'README.md': '# Payments API',
      'src/index.ts': 'export const orders = true;\n'
    });
    const uiSha = initGitRepo(uiRepo, {
      'README.md': '# Checkout UI',
      'src/index.ts': 'export const checkout = true;\n'
    });
    fs.writeFileSync(notePath, '# Retries\n\nCheckout retries reuse request IDs.\n', 'utf-8');

    // Dry run creates nothing
    const dryRes = runCli(['init', wsDir, '--name', 'payments-architecture', '--dry-run', '--json'], base);
    expect(dryRes.exitCode).toBe(0);
    expect(fs.existsSync(wsDir)).toBe(false);

    // Real init
    const initRes = runCli(['init', wsDir, '--name', 'payments-architecture', '--json'], base);
    expect(initRes.exitCode).toBe(0);
    expect(fs.existsSync(path.join(wsDir, 'archdiff.config.json'))).toBe(true);
    expect(fs.existsSync(path.join(wsDir, '.agents', 'skills', 'archdiff-sync', 'SKILL.md'))).toBe(true);

    // Second init refuses to overwrite
    const conflictRes = runCli(['init', wsDir, '--name', 'payments-architecture', '--json'], base);
    expect(conflictRes.exitCode).toBe(2);
    expect(parseCliJson(conflictRes).error?.code).toBe('INIT_CONFLICT');

    // Link two repos (overlapping src/index.ts, empty rules) and add doc
    expect(runCli(['repo', 'add', 'api', apiRepo, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'ui', uiRepo, '--json'], wsDir).exitCode).toBe(0);
    expect(runCli(['doc', 'add', notePath, '--json'], wsDir).exitCode).toBe(0);

    // Machine paths must NOT appear in archdiff.config.json or tracking.json
    const configText = fs.readFileSync(path.join(wsDir, 'archdiff.config.json'), 'utf-8');
    expect(configText).not.toContain(apiRepo);
    expect(configText).not.toContain(uiRepo);

    // Doctor passes
    const doctorRes = runCli(['doctor', '--json'], wsDir);
    expect(doctorRes.exitCode).toBe(0);
    expect(parseCliJson<{ ok: boolean }>(doctorRes).data?.ok).toBe(true);

    // Status shows 2 bootstrap repos and 1 added doc
    const statusRes = runCli(['status', '--json'], wsDir);
    expect(statusRes.exitCode).toBe(0);
    const statusData = parseCliJson<{
      repos: Array<{ alias: string; state: string }>;
      docs: Array<{ path: string; status: string }>;
    }>(statusRes).data!;
    expect(statusData.repos.map((r) => [r.alias, r.state])).toEqual([
      ['api', 'bootstrap'],
      ['ui', 'bootstrap']
    ]);
    expect(statusData.docs).toHaveLength(1);
    expect(statusData.docs[0]!.status).toBe('added');

    // Plan creates R1 with 2 bootstrap targets and 1 doc, leaving tracking checkpoints null
    const planRes = runCli(['sync', 'plan', '--json'], wsDir);
    expect(planRes.exitCode).toBe(0);
    const planData = parseCliJson<{
      noOp: boolean;
      plan: {
        runId: string;
        kind: string;
        repos: Array<{ alias: string; mode: string; toSha: string }>;
        docs: Array<{ path: string; status: string }>;
      };
    }>(planRes).data!;

    expect(planData.noOp).toBe(false);
    expect(planData.plan.runId).toBe('R1');
    expect(planData.plan.kind).toBe('bootstrap');
    expect(planData.plan.repos).toEqual([
      expect.objectContaining({ alias: 'api', mode: 'bootstrap', toSha: apiSha }),
      expect.objectContaining({ alias: 'ui', mode: 'bootstrap', toSha: uiSha })
    ]);
    expect(planData.plan.docs).toHaveLength(1);

    // Zero checkpoint writes
    const tracking = JSON.parse(fs.readFileSync(path.join(wsDir, 'tracking.json'), 'utf-8')) as {
      repos: Record<string, { lastSyncedSha: string | null }>;
      runs: unknown[];
    };
    expect(tracking.repos.api.lastSyncedSha).toBeNull();
    expect(tracking.repos.ui.lastSyncedSha).toBeNull();
    expect(tracking.runs).toHaveLength(0);
  });
});
