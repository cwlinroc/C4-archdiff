import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { initGitRepo, makeTempDir, PROJECT_ROOT, runCli } from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const d of tempDirs.splice(0)) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

describe('Step 3: packaged tarball works outside tooling repo across multiple workspaces', () => {
  it('packs c4-archdiff, installs offline into a temp prefix, and serves two independent workspaces', async () => {
    const base = makeTempDir('c4ad-pack-');
    tempDirs.push(base);

    const packOut = execFileSync('pnpm', ['pack', '--pack-destination', base], {
      cwd: PROJECT_ROOT,
      encoding: 'utf-8'
    }).trim();
    const tarballName = packOut.split('\n').pop()!.trim();
    const tarballPath = path.isAbsolute(tarballName) ? tarballName : path.join(base, tarballName);
    expect(fs.existsSync(tarballPath)).toBe(true);

    const installDir = path.join(base, 'consumer');
    fs.mkdirSync(installDir, { recursive: true });
    execFileSync('tar', ['-xzf', tarballPath, '-C', installDir], { stdio: 'pipe' });

    const unpackedPkgDir = path.join(installDir, 'package');
    fs.symlinkSync(path.join(PROJECT_ROOT, 'node_modules'), path.join(unpackedPkgDir, 'node_modules'), 'dir');

    const installedBin = path.join(unpackedPkgDir, 'dist', 'cli', 'index.js');
    expect(fs.existsSync(installedBin)).toBe(true);
    expect(fs.existsSync(path.join(unpackedPkgDir, 'dist', 'web', 'index.html'))).toBe(true);
    expect(fs.existsSync(path.join(unpackedPkgDir, 'templates', 'minimal', 'model', 'spec.c4'))).toBe(true);
    expect(fs.existsSync(path.join(unpackedPkgDir, 'skills', 'archdiff-sync', 'SKILL.md'))).toBe(true);

    const wsA = path.join(base, 'ws-a');
    const wsB = path.join(base, 'ws-b');
    const repoA = path.join(base, 'repo-a');
    const repoB = path.join(base, 'repo-b');
    initGitRepo(repoA, { 'a.ts': 'export const a = 1;' });
    initGitRepo(repoB, { 'b.ts': 'export const b = 2;' });

    expect(runCli(['init', wsA, '--name', 'alpha', '--json'], base, installedBin).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'svc-a', repoA, '--json'], wsA, installedBin).exitCode).toBe(0);

    expect(runCli(['init', wsB, '--name', 'beta', '--json'], base, installedBin).exitCode).toBe(0);
    expect(runCli(['repo', 'add', 'svc-b', repoB, '--json'], wsB, installedBin).exitCode).toBe(0);

    const startAndVerifyUi = async (wsDir: string, expectedProject: string) => {
      const child = spawn(process.execPath, [installedBin, 'ui', '--port', '0', '--json', '--workspace', wsDir], {
        cwd: base,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      try {
        const info = await new Promise<{ url: string }>((resolve, reject) => {
          let buf = '';
          const timer = setTimeout(() => reject(new Error('Timed out waiting for c4ad ui')), 15_000);
          child.stdout.on('data', (chunk) => {
            buf += chunk.toString();
            const line = buf.trim().split('\n')[0];
            if (line && line.startsWith('{')) {
              clearTimeout(timer);
              resolve(JSON.parse(line) as { url: string });
            }
          });
          child.stderr.on('data', (chunk) => {
            buf += chunk.toString();
          });
          child.once('exit', (code) => {
            clearTimeout(timer);
            reject(new Error(`c4ad ui exited early (${code}): ${buf}`));
          });
        });

        const html = await (await fetch(info.url)).text();
        expect(html).toContain('<div id="root">');
        const wsJson = (await (await fetch(`${info.url}/api/workspace`)).json()) as {
          status: { config: { projectName: string } };
        };
        expect(wsJson.status.config.projectName).toBe(expectedProject);

        const modelJson = (await (await fetch(`${info.url}/api/model`)).json()) as {
          elements: Record<string, unknown>;
        };
        expect(Object.keys(modelJson.elements).length).toBeGreaterThan(0);
      } finally {
        child.kill('SIGTERM');
      }
    };

    await startAndVerifyUi(wsA, 'alpha');
    await startAndVerifyUi(wsB, 'beta');
  });
});
