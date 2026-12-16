import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');
export const CLI_BIN = path.join(PROJECT_ROOT, 'dist', 'cli', 'index.js');

export function makeTempDir(prefix = 'c4ad-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function initGitRepo(dir: string, files: Record<string, string>, message = 'initial commit'): string {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['-C', dir, 'init'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
  return commitFiles(dir, files, message);
}

export function commitFiles(dir: string, files: Record<string, string>, message: string): string {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf-8');
  }
  execFileSync('git', ['-C', dir, 'add', '-A'], { stdio: 'ignore' });
  execFileSync('git', ['-C', dir, 'commit', '-m', message], { stdio: 'ignore' });
  return execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf-8' }).trim();
}

export function runCli(
  args: string[],
  cwd: string,
  binPath: string = CLI_BIN
): { exitCode: number; stdout: string; stderr: string } {
  try {
    const stdout = execFileSync(process.execPath, [binPath, ...args], {
      cwd,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { exitCode: 0, stdout, stderr: '' };
  } catch (err: unknown) {
    const e = err as { status?: number; stdout?: string; stderr?: string };
    return {
      exitCode: e.status ?? 1,
      stdout: e.stdout ?? '',
      stderr: e.stderr ?? ''
    };
  }
}

export function parseCliJson<T = unknown>(res: { stdout: string }): {
  ok: boolean;
  exitCode: number;
  command: string;
  data?: T;
  error?: { code: string; message: string; nextAction?: string };
} {
  return JSON.parse(res.stdout) as {
    ok: boolean;
    exitCode: number;
    command: string;
    data?: T;
    error?: { code: string; message: string; nextAction?: string };
  };
}
