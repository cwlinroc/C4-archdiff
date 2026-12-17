import type {
  ExplorerWorkspaceResponse,
  IntentOverride,
  RunPlan,
  RunState
} from '../../../src/schemas/index';
import type { RawLikeC4Model } from './likec4';

export async function fetchWorkspace(): Promise<ExplorerWorkspaceResponse> {
  const res = await fetch('/api/workspace', { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Failed to load workspace (${res.status})`);
  }
  return (await res.json()) as ExplorerWorkspaceResponse;
}

export async function fetchModel(revision?: string): Promise<RawLikeC4Model> {
  const query = revision ? `?revision=${encodeURIComponent(revision)}` : '';
  const res = await fetch(`/api/model${query}`, { cache: 'no-store' });
  if (!res.ok) {
    throw new Error(`Failed to load model (${res.status})`);
  }
  return (await res.json()) as RawLikeC4Model;
}

export async function saveIntentOverride(
  id: string,
  businessReason: string
): Promise<Record<string, IntentOverride>> {
  const res = await fetch('/api/intent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, businessReason })
  });
  const payload = (await res.json()) as {
    ok?: boolean;
    error?: string;
    overrides?: Record<string, IntentOverride>;
  };
  if (!res.ok || !payload.ok || !payload.overrides) {
    throw new Error(payload.error ?? 'Failed to save intent');
  }
  return payload.overrides;
}

export async function triggerPlanSync(repos?: string[]): Promise<{
  noOp: boolean;
  reason?: string;
  plan?: RunPlan;
  state?: RunState;
}> {
  const res = await fetch('/api/runs/plan', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(repos && repos.length > 0 ? { repos } : {})
  });
  const payload = (await res.json()) as {
    noOp?: boolean;
    reason?: string;
    plan?: RunPlan;
    state?: RunState;
    error?: string;
  };
  if (!res.ok) {
    throw new Error(payload.error ?? `Failed to plan sync (${res.status})`);
  }
  return {
    noOp: Boolean(payload.noOp),
    reason: payload.reason,
    plan: payload.plan,
    state: payload.state
  };
}
