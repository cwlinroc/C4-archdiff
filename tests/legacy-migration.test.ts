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

describe('Step 4: legacy information-diff-explorer migration', () => {
  it('imports single checkpoint, commitHistory, COMPONENT_RULES, model, and intent overrides into C4-archdiff', () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const llamaRepo = path.join(base, 'llama.cpp');
    const sha1 = initGitRepo(llamaRepo, { 'src/llama-kv.cpp': '// kv cache v1\n' }, 'initial');
    const sha2 = commitFiles(llamaRepo, { 'src/llama-kv.cpp': '// kv cache v2\n' }, 'kv update');

    const legacyDir = path.join(base, 'legacy-explorer');
    fs.mkdirSync(path.join(legacyDir, 'model'), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, 'scripts'), { recursive: true });

    fs.writeFileSync(
      path.join(legacyDir, 'tracking.json'),
      JSON.stringify(
        {
          repoName: 'llama.cpp',
          localPath: '../llama.cpp',
          branch: 'master',
          lastSyncedSha: sha1,
          headSha: sha1,
          lastSyncedAt: '2026-12-10T11:50:00.000Z',
          commitHistory: [
            { sha: sha1, syncedAt: '2026-12-10T11:50:00.000Z', summary: 'initial' }
          ]
        },
        null,
        2
      ),
      'utf-8'
    );

    fs.writeFileSync(
      path.join(legacyDir, 'intent-overrides.json'),
      JSON.stringify({
        version: 1,
        overrides: {
          'llama_cpp.kv_cache': {
            businessReason: 'Preserved legacy override',
            updatedAt: '2026-12-10T12:00:00.000Z',
            updatedBy: 'architect'
          }
        }
      }),
      'utf-8'
    );

    fs.writeFileSync(
      path.join(legacyDir, 'scripts', 'sync-check.ts'),
      `const COMPONENT_RULES = [
  { pattern: /^src\\/llama-kv/, components: ['llama_cpp.kv_cache'] }
];\n`,
      'utf-8'
    );

    fs.writeFileSync(
      path.join(legacyDir, 'model', 'spec.c4'),
      `specification {
  element system
  element component
  tag added
  tag modified
  tag needs-intent
}\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(legacyDir, 'model', 'system.c4'),
      `model {
  llama_cpp = system 'llama.cpp' {
    kv_cache = component 'KV Cache'
  }
}\n`,
      'utf-8'
    );
    fs.writeFileSync(
      path.join(legacyDir, 'model', 'views.c4'),
      `views {
  view index {
    include *, llama_cpp.*
  }
}\n`,
      'utf-8'
    );

    const destDir = path.join(base, 'migrated-ws');
    const migRes = runCli(['migrate', 'legacy', legacyDir, '--dest', destDir, '--json'], base);
    expect(migRes.exitCode).toBe(0);
    const migData = parseCliJson<{
      alias: string;
      lastSyncedSha: string;
      historyCount: number;
      rulesCount: number;
      overridesCount: number;
      modelValid: boolean;
    }>(migRes).data!;

    expect(migData.alias).toBe('llama-cpp');
    expect(migData.lastSyncedSha).toBe(sha1);
    expect(migData.historyCount).toBe(1);
    expect(migData.rulesCount).toBe(1);
    expect(migData.overridesCount).toBe(1);
    expect(migData.modelValid).toBe(true);

    // localPath must be in .archdiff/local.json, NOT in tracking.json or archdiff.config.json
    const localJson = JSON.parse(fs.readFileSync(path.join(destDir, '.archdiff', 'local.json'), 'utf-8')) as {
      repos: Record<string, { localPath: string }>;
    };
    expect(localJson.repos['llama-cpp']?.localPath).toBe(llamaRepo);

    // Next sync plan detects sha1 -> sha2 and maps src/llama-kv.cpp to llama_cpp.kv_cache
    const planRes = runCli(['sync', 'plan', '--json'], destDir);
    expect(planRes.exitCode).toBe(0);
    const plan = parseCliJson<{
      plan: {
        repos: Array<{
          alias: string;
          mode: string;
          fromSha: string;
          toSha: string;
          changedFiles: Array<{ path: string; components: string[] }>;
        }>;
      };
    }>(planRes).data!.plan;
    expect(plan.repos[0]?.mode).toBe('forward-diff');
    expect(plan.repos[0]?.fromSha).toBe(sha1);
    expect(plan.repos[0]?.toSha).toBe(sha2);
    expect(plan.repos[0]?.changedFiles[0]?.components).toEqual(['llama_cpp.kv_cache']);
  });
});
