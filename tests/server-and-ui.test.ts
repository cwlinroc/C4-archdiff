import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { startExplorerServer } from '../src/server/index.js';
import { initGitRepo, makeTempDir, runCli } from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Loopback API server and packaged web assets', () => {
  it('serves /api/workspace, /api/model, /api/intent, handles stale model fallback, and blocks cross-origin POST', async () => {
    const base = makeTempDir();
    tempDirs.push(base);

    const repoDir = path.join(base, 'repo');
    const wsDir = path.join(base, 'ws');
    initGitRepo(repoDir, { 'README.md': '# Repo' });
    expect(runCli(['init', wsDir, '--name', 'ui-test', '--json'], base).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'app', repoDir, '--json'], wsDir).exitCode).toBe(0);

    const srv = await startExplorerServer(wsDir, { port: 0 });
    try {
      // Static HTML
      const htmlRes = await fetch(srv.url);
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain('<div id="root">');

      // Workspace & model
      const wsRes = await fetch(`${srv.url}/api/workspace`);
      expect(wsRes.status).toBe(200);
      const wsJson = (await wsRes.json()) as { modelStale: boolean; status: { repos: unknown[] } };
      expect(wsJson.modelStale).toBe(false);
      expect(wsJson.status.repos).toHaveLength(1);

      const modelRes = await fetch(`${srv.url}/api/model`);
      expect(modelRes.status).toBe(200);
      const modelJson = (await modelRes.json()) as { elements: Record<string, unknown> };
      expect(Object.keys(modelJson.elements).length).toBeGreaterThan(0);

      // Save intent override
      const postIntent = await fetch(`${srv.url}/api/intent`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: 'system_core.primary_service', businessReason: 'Core API gateway' })
      });
      expect(postIntent.status).toBe(200);
      const overridesDisk = JSON.parse(
        fs.readFileSync(path.join(wsDir, 'intent-overrides.json'), 'utf-8')
      ) as { overrides: Record<string, { businessReason: string }> };
      expect(overridesDisk.overrides['system_core.primary_service']?.businessReason).toBe('Core API gateway');

      // Cross-origin POST rejected with 403
      const crossOrigin = await fetch(`${srv.url}/api/intent`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example.com'
        },
        body: JSON.stringify({ id: 'x', businessReason: 'bad' })
      });
      expect(crossOrigin.status).toBe(403);

      // Corrupt model -> stale banner true, but /api/model still serves cached model
      fs.writeFileSync(path.join(wsDir, 'model', 'system.c4'), 'invalid likec4 syntax {{{', 'utf-8');
      const staleWs = (await (await fetch(`${srv.url}/api/workspace`)).json()) as {
        modelStale: boolean;
        modelDiagnostics: unknown[];
      };
      expect(staleWs.modelStale).toBe(true);
      expect(staleWs.modelDiagnostics.length).toBeGreaterThan(0);

      const fallbackModelRes = await fetch(`${srv.url}/api/model`);
      expect(fallbackModelRes.status).toBe(200);
    } finally {
      await srv.close();
    }
  });
});
