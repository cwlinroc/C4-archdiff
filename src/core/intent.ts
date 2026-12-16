import fs from 'node:fs';
import {
  IntentOverridesSchema,
  type IntentOverridesFile
} from '../schemas/index.js';
import { atomicWriteJson, workspacePaths } from './workspace.js';

export function readIntentOverrides(workspaceRoot: string): IntentOverridesFile {
  const filePath = workspacePaths(workspaceRoot).overrides;
  if (!fs.existsSync(filePath)) {
    return { version: 1, overrides: {} };
  }
  const raw = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as unknown;
  return IntentOverridesSchema.parse(raw);
}

export function writeIntentOverride(
  workspaceRoot: string,
  id: string,
  businessReason: string,
  updatedBy = 'architect'
): IntentOverridesFile {
  const current = readIntentOverrides(workspaceRoot);
  const next: IntentOverridesFile = {
    version: current.version ?? 1,
    overrides: {
      ...current.overrides,
      [id]: {
        businessReason: businessReason.trim(),
        updatedAt: new Date().toISOString(),
        updatedBy: updatedBy.trim() || 'architect'
      }
    }
  };
  atomicWriteJson(workspacePaths(workspaceRoot).overrides, next);
  return next;
}

export function deleteIntentOverride(workspaceRoot: string, id: string): IntentOverridesFile {
  const current = readIntentOverrides(workspaceRoot);
  const nextOverrides = { ...current.overrides };
  delete nextOverrides[id];
  const next: IntentOverridesFile = {
    version: current.version ?? 1,
    overrides: nextOverrides
  };
  atomicWriteJson(workspacePaths(workspaceRoot).overrides, next);
  return next;
}
