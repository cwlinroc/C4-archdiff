import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function findPackageRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  let cur = here;
  for (let i = 0; i < 6; i++) {
    if (fs.existsSync(path.join(cur, 'package.json'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return path.resolve(here, '../..');
}

export const PACKAGE_ROOT = findPackageRoot();

export function getMinimalTemplateDir(): string {
  return path.join(PACKAGE_ROOT, 'templates', 'minimal');
}

export function getSkillSourcePath(): string {
  return path.join(PACKAGE_ROOT, 'skills', 'archdiff-sync', 'SKILL.md');
}

export function getWebDistDir(): string {
  return path.join(PACKAGE_ROOT, 'dist', 'web');
}

export function getPackageVersion(): string {
  const pkg = JSON.parse(fs.readFileSync(path.join(PACKAGE_ROOT, 'package.json'), 'utf-8')) as {
    version?: string;
  };
  return pkg.version ?? '0.1.0';
}
