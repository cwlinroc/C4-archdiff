import fs from 'node:fs';
import path from 'node:path';
import { ZodError } from 'zod';
import {
  AliasSchema,
  ChangeBriefSchema,
  EXIT_CODES,
  RunPlanSchema,
  RunStateSchema,
  type ChangeBrief,
  type CheckDiagnostic,
  type DocStatusSummary,
  type EvidenceRef,
  type ExitCode,
  type PlannedDocInput,
  type PlannedRepoInput,
  type RepoStatusSummary,
  type RunHistoryEntry,
  type RunPlan,
  type RunState,
  type WorkspaceStatus
} from '../schemas/index.js';
import { scanDocs, snapshotDocToRun } from './docs.js';
import { ArchdiffError } from './errors.js';
import {
  checkGitObject,
  checkIsAncestor,
  checkLocalRepoCheckout,
  disambiguateCommitPrefixDetailed,
  isAncestor,
  listTreePageAtSha,
  normalizeGitSubPath,
  probeRepo,
  readDiffPatch,
  readFileAtSha,
  readFilteredSummary,
  verifyGitRoot,
  type RepoProbeResult
} from './git.js';
import { exportModelJson, publishedModelMeta, resolveLikec4Bin, validateModel, writePublishedModelCache } from './likec4.js';
import { mapFilesWithRules } from './mapping.js';
import { lintModelAndBrief, loadExportedModel } from './model-diff.js';
import {
  atomicWriteJson,
  computeModelDirHash,
  readConfig,
  readLocalState,
  readTracking,
  sha256File,
  sha256String,
  workspacePaths,
  writeConfig,
  writeLocalState,
  writeTracking
} from './workspace.js';

function assertValidRunId(runId: string): void {
  if (!/^R\d+$/.test(runId)) {
    throw new ArchdiffError(
      'INVALID_RUN_ID',
      `Invalid run ID "${runId}". Expected format "R<number>" (e.g. "R1").`,
      EXIT_CODES.INVALID_INPUT,
      'Pass a valid run ID such as "R1".'
    );
  }
}

function getRunDir(workspaceRoot: string, runId: string): string {
  assertValidRunId(runId);
  return path.join(workspacePaths(workspaceRoot).runsDir, runId);
}

function getRunPlanPath(workspaceRoot: string, runId: string): string {
  return path.join(getRunDir(workspaceRoot, runId), 'plan.json');
}

function getRunStatePath(workspaceRoot: string, runId: string): string {
  return path.join(getRunDir(workspaceRoot, runId), 'state.json');
}

export function readRunPlanWithHash(
  workspaceRoot: string,
  runId: string
): { plan: RunPlan; sha256: string } {
  const planPath = getRunPlanPath(workspaceRoot, runId);
  if (!fs.existsSync(planPath)) {
    throw new ArchdiffError(
      'RUN_NOT_FOUND',
      `Run "${runId}" does not exist in this workspace.`,
      EXIT_CODES.INVALID_INPUT,
      'Run "c4ad status" or "c4ad sync plan" to see available runs.'
    );
  }
  const rawBuf = fs.readFileSync(planPath);
  return {
    plan: RunPlanSchema.parse(JSON.parse(rawBuf.toString('utf-8'))),
    sha256: sha256String(rawBuf)
  };
}

export function readRunPlan(workspaceRoot: string, runId: string): RunPlan {
  return readRunPlanWithHash(workspaceRoot, runId).plan;
}

export function readRunState(workspaceRoot: string, runId: string): RunState {
  const statePath = getRunStatePath(workspaceRoot, runId);
  if (!fs.existsSync(statePath)) {
    throw new ArchdiffError(
      'RUN_STATE_NOT_FOUND',
      `Run state for "${runId}" is missing.`,
      EXIT_CODES.INTERNAL_ERROR,
      'Re-plan the run with "c4ad sync plan".'
    );
  }
  return RunStateSchema.parse(JSON.parse(fs.readFileSync(statePath, 'utf-8')));
}

function listRunIds(workspaceRoot: string): string[] {
  const runsDir = workspacePaths(workspaceRoot).runsDir;
  if (!fs.existsSync(runsDir)) return [];
  return fs
    .readdirSync(runsDir, { withFileTypes: true })
    .filter((d) => d.isDirectory() && /^R\d+$/.test(d.name))
    .map((d) => d.name)
    .sort((a, b) => Number.parseInt(a.slice(1), 10) - Number.parseInt(b.slice(1), 10));
}

function allocateNextRunId(workspaceRoot: string, trackingRuns: Array<{ runId: string }>): string {
  let maxNum = 0;
  for (const id of listRunIds(workspaceRoot)) {
    const n = Number.parseInt(id.slice(1), 10);
    if (n > maxNum) maxNum = n;
  }
  for (const r of trackingRuns) {
    if (/^R\d+$/.test(r.runId)) {
      const n = Number.parseInt(r.runId.slice(1), 10);
      if (n > maxNum) maxNum = n;
    }
  }
  return `R${maxNum + 1}`;
}

export function addRepo(
  workspaceRoot: string,
  aliasInput: string,
  repoPathInput: string,
  options: { ref?: string } = {}
): { alias: string; localPath: string; ref: string } {
  const alias = AliasSchema.parse(aliasInput.trim());
  const gitRoot = verifyGitRoot(repoPathInput);
  const config = readConfig(workspaceRoot);
  if (config.repos[alias]) {
    throw new ArchdiffError(
      'REPO_ALIAS_EXISTS',
      `Repository alias "${alias}" already exists.`,
      EXIT_CODES.INVALID_INPUT,
      `Use "c4ad repo relink ${alias} <path>" to update its local checkout path.`
    );
  }

  const ref = options.ref?.trim() || 'HEAD';
  config.repos[alias] = {
    alias,
    ref,
    componentRules: []
  };
  writeConfig(workspaceRoot, config);

  const localState = readLocalState(workspaceRoot);
  localState.repos[alias] = {
    localPath: gitRoot,
    linkedAt: new Date().toISOString()
  };
  writeLocalState(workspaceRoot, localState);

  const tracking = readTracking(workspaceRoot);
  if (!tracking.repos[alias]) {
    tracking.repos[alias] = {
      lastSyncedSha: null,
      lastSyncedAt: null
    };
    tracking.updatedAt = new Date().toISOString();
    writeTracking(workspaceRoot, tracking);
  }

  return { alias, localPath: gitRoot, ref };
}

export function relinkRepo(
  workspaceRoot: string,
  aliasInput: string,
  repoPathInput: string,
  options: { ref?: string } = {}
): { alias: string; localPath: string; ref: string } {
  const alias = AliasSchema.parse(aliasInput.trim());
  const gitRoot = verifyGitRoot(repoPathInput);
  const config = readConfig(workspaceRoot);
  if (!config.repos[alias]) {
    throw new ArchdiffError(
      'REPO_ALIAS_NOT_FOUND',
      `Repository alias "${alias}" is not configured.`,
      EXIT_CODES.INVALID_INPUT,
      `Use "c4ad repo add ${alias} ${repoPathInput}" to add it first.`
    );
  }

  if (options.ref?.trim()) {
    config.repos[alias].ref = options.ref.trim();
    writeConfig(workspaceRoot, config);
  }

  const localState = readLocalState(workspaceRoot);
  localState.repos[alias] = {
    localPath: gitRoot,
    linkedAt: new Date().toISOString()
  };
  writeLocalState(workspaceRoot, localState);

  return { alias, localPath: gitRoot, ref: config.repos[alias].ref };
}

export function removeRepo(
  workspaceRoot: string,
  aliasInput: string,
  options: { purgeConfig?: boolean } = {}
): { alias: string; historyRetained: boolean } {
  const alias = AliasSchema.parse(aliasInput.trim());
  const config = readConfig(workspaceRoot);
  if (!config.repos[alias]) {
    throw new ArchdiffError(
      'REPO_ALIAS_NOT_FOUND',
      `Repository alias "${alias}" is not configured.`,
      EXIT_CODES.INVALID_INPUT
    );
  }

  const localState = readLocalState(workspaceRoot);
  delete localState.repos[alias];
  writeLocalState(workspaceRoot, localState);

  if (options.purgeConfig) {
    delete config.repos[alias];
    writeConfig(workspaceRoot, config);
  }

  return { alias, historyRetained: true };
}

function collectWorkspaceStatus(workspaceRoot: string): {
  status: WorkspaceStatus;
  probes: Map<string, RepoProbeResult>;
  mappedByAlias: Map<string, ReturnType<typeof mapFilesWithRules>>;
} {
  const config = readConfig(workspaceRoot);
  const localState = readLocalState(workspaceRoot);
  const tracking = readTracking(workspaceRoot);

  const probes = new Map<string, RepoProbeResult>();
  const mappedByAlias = new Map<string, ReturnType<typeof mapFilesWithRules>>();
  const repos: RepoStatusSummary[] = [];

  for (const alias of Object.keys(config.repos).sort()) {
    const repoCfg = config.repos[alias];
    const localLink = localState.repos[alias];
    const tracked = tracking.repos[alias];
    const lastSyncedSha = tracked?.lastSyncedSha ?? null;
    const lastSyncedAt = tracked?.lastSyncedAt ?? null;

    if (!localLink) {
      repos.push({
        alias,
        linked: false,
        localPath: null,
        configuredRef: repoCfg.ref,
        lastSyncedSha,
        lastSyncedAt,
        state: 'unlinked',
        branch: null,
        localHeadSha: null,
        targetRef: repoCfg.ref,
        targetSha: null,
        upstreamRef: null,
        upstreamSha: null,
        localHeadBehindUpstream: 0,
        dirtyFilesCount: 0,
        commitsBehind: 0,
        changedFilesCount: 0,
        unmappedFilesCount: 0,
        nextAction: `Link checkout with "c4ad repo relink ${alias} <path>".`
      });
      continue;
    }

    const probe = probeRepo(localLink.localPath, repoCfg.ref, lastSyncedSha, workspaceRoot);
    const mapped = mapFilesWithRules(probe.changedFiles, repoCfg.componentRules);
    probes.set(alias, probe);
    mappedByAlias.set(alias, mapped);

    repos.push({
      alias,
      linked: true,
      localPath: localLink.localPath,
      configuredRef: repoCfg.ref,
      lastSyncedSha,
      lastSyncedAt,
      state: probe.state,
      branch: probe.branch,
      localHeadSha: probe.localHeadSha,
      targetRef: probe.targetRef,
      targetSha: probe.targetSha,
      upstreamRef: probe.upstreamRef,
      upstreamSha: probe.upstreamSha,
      localHeadBehindUpstream: probe.localHeadBehindUpstream,
      dirtyFilesCount: probe.dirtyFilesCount,
      commitsBehind: probe.commits.length,
      changedFilesCount: probe.changedFiles.length,
      unmappedFilesCount: mapped.unmappedFiles.length,
      nextAction: probe.nextAction
    });
  }

  const docs = scanDocs(workspaceRoot, config, tracking);

  const finishedRunIds = new Set(tracking.runs.map((r) => r.runId));
  const runIds = listRunIds(workspaceRoot);
  let activeRun: WorkspaceStatus['activeRun'] = null;
  for (let i = runIds.length - 1; i >= 0; i--) {
    const id = runIds[i];
    if (finishedRunIds.has(id)) continue;
    const statePath = getRunStatePath(workspaceRoot, id);
    const planPath = getRunPlanPath(workspaceRoot, id);
    if (fs.existsSync(statePath) && fs.existsSync(planPath)) {
      const state = readRunState(workspaceRoot, id);
      if (state.status !== 'finished') {
        activeRun = { plan: readRunPlan(workspaceRoot, id), state };
        break;
      }
    }
  }

  const hasPendingChanges =
    repos.some((r) => r.state === 'bootstrap' || r.state === 'forward-diff') ||
    docs.some((d) => d.status !== 'unchanged');

  return {
    status: {
      workspaceRoot,
      config,
      tracking,
      repos,
      docs,
      activeRun,
      hasPendingChanges
    },
    probes,
    mappedByAlias
  };
}

export function getWorkspaceStatus(workspaceRoot: string): WorkspaceStatus {
  return collectWorkspaceStatus(workspaceRoot).status;
}

export interface DoctorCheckItem {
  name: string;
  ok: boolean;
  detail: string;
  nextAction?: string;
}

export function runDoctor(workspaceRoot: string): { ok: boolean; checks: DoctorCheckItem[] } {
  const checks: DoctorCheckItem[] = [];
  const paths = workspacePaths(workspaceRoot);

  // 1. Node version
  const nodeOk = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10) >= 22;
  checks.push({
    name: 'node-runtime',
    ok: nodeOk,
    detail: `Node.js ${process.version}`,
    nextAction: nodeOk ? undefined : 'Upgrade to Node.js >=22.23.3 (Node 24 LTS recommended).'
  });

  // 2. LikeC4 binary
  try {
    const bin = resolveLikec4Bin();
    checks.push({
      name: 'likec4-binary',
      ok: true,
      detail: `${bin.cmd} ${bin.baseArgs.join(' ')}`.trim()
    });
  } catch (err) {
    checks.push({
      name: 'likec4-binary',
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
      nextAction: 'Reinstall c4-archdiff so likec4@1.61.1 is available.'
    });
  }

  // 3. Model validation & export
  const val = validateModel(paths.modelDir);
  checks.push({
    name: 'likec4-validate',
    ok: val.ok,
    detail: val.ok ? 'model/*.c4 is valid' : val.error,
    nextAction: val.ok ? undefined : 'Fix syntax or reference errors in model/*.c4.'
  });

  if (val.ok) {
    const tmpDoctorExport = path.join(paths.localDir, `doctor-export-${process.pid}-${Date.now()}.json`);
    try {
      const exp = exportModelJson(paths.modelDir, tmpDoctorExport);
      checks.push({
        name: 'likec4-export',
        ok: exp.ok,
        detail: exp.ok ? 'Exported JSON model successfully' : exp.error ?? 'Export failed',
        nextAction: exp.ok ? undefined : 'Fix LikeC4 export issues in model/*.c4.'
      });
    } finally {
      if (fs.existsSync(tmpDoctorExport)) {
        fs.rmSync(tmpDoctorExport, { force: true });
      }
    }
  }

  // 4. Skill & AGENTS.md
  const skillExists = fs.existsSync(paths.skillFile) && fs.existsSync(paths.agentsMd);
  checks.push({
    name: 'agent-instructions',
    ok: skillExists,
    detail: skillExists
      ? 'AGENTS.md and .agents/skills/archdiff-sync/SKILL.md present'
      : 'Missing AGENTS.md or .agents/skills/archdiff-sync/SKILL.md',
    nextAction: skillExists ? undefined : 'Run "c4ad init" or restore skill files.'
  });

  // 5. Repo links
  const status = getWorkspaceStatus(workspaceRoot);
  for (const repo of status.repos) {
    const blocked = repo.state.startsWith('blocked-') || repo.state === 'unlinked';
    checks.push({
      name: `repo:${repo.alias}`,
      ok: !blocked,
      detail: blocked
        ? `${repo.state}: ${repo.nextAction ?? ''}`
        : `${repo.state} (${repo.branch ?? 'detached'} @ ${repo.targetSha?.slice(0, 9) ?? 'none'})`,
      nextAction: blocked ? repo.nextAction ?? undefined : undefined
    });
  }

  return {
    ok: checks.every((c) => c.ok),
    checks
  };
}

function buildAgentPrompt(workspaceName: string, runId: string, planKind: RunPlan['kind']): string {
  return `Use \`archdiff-sync\` for run ${runId} in workspace "${workspaceName}" (${planKind}). Inspect the pinned sources and design notes via \`c4ad sync show ${runId}\`, \`c4ad sync diff\`, and \`c4ad sync read\`. Explain the system or what changed since the previous sync, update the model, check the result with \`c4ad sync check ${runId}\`, and finish with \`c4ad sync finish ${runId}\` if checks pass. Report evidence, uncertainties, and any blockers.`;
}

export interface PlanSyncResult {
  noOp: boolean;
  reason?: string;
  plan?: RunPlan;
  state?: RunState;
  handoff?: {
    workspaceRoot: string;
    selectedRepos: string[];
    selectedDocs: string[];
    openCodeV2ReferencesPreview: Array<{ alias: string; path: string }>;
    antigravityWorkspaceFolders: string[];
  };
}

export function planSync(
  workspaceRoot: string,
  options: { repos?: string[]; docsOnly?: boolean; includeDocs?: boolean } = {}
): PlanSyncResult {
  const { status, probes, mappedByAlias } = collectWorkspaceStatus(workspaceRoot);
  const config = status.config;
  const tracking = status.tracking;
  const localState = readLocalState(workspaceRoot);
  const paths = workspacePaths(workspaceRoot);

  const explicitRepos = options.repos?.map((r) => AliasSchema.parse(r.trim())) ?? [];
  if (options.repos && explicitRepos.length === 0) {
    throw new ArchdiffError('EMPTY_REPO_SELECTION', 'Select at least one repository or omit repos.', EXIT_CODES.INVALID_INPUT);
  }
  for (const alias of explicitRepos) {
    if (!config.repos[alias]) {
      throw new ArchdiffError(
        'REPO_ALIAS_NOT_FOUND',
        `Unknown repository alias "${alias}".`,
        EXIT_CODES.INVALID_INPUT,
        'Run "c4ad repo list" to view configured aliases.'
      );
    }
  }

  let selectedRepoSummaries: RepoStatusSummary[] = [];
  let selectedDocSummaries: DocStatusSummary[] = [];

  if (options.docsOnly && explicitRepos.length === 0) {
    selectedRepoSummaries = [];
    selectedDocSummaries = status.docs.filter((d) => d.status !== 'unchanged');
  } else if (explicitRepos.length > 0) {
    selectedRepoSummaries = status.repos.filter((r) => explicitRepos.includes(r.alias));
    if (options.docsOnly || options.includeDocs) {
      selectedDocSummaries = status.docs.filter(
        (d) =>
          d.status !== 'unchanged' &&
          (d.repos.length === 0 || d.repos.some((r) => explicitRepos.includes(r)))
      );
    } else {
      selectedDocSummaries = [];
    }
  } else {
    selectedRepoSummaries = status.repos.filter(
      (r) =>
        r.state === 'bootstrap' ||
        r.state === 'forward-diff' ||
        r.state === 'unlinked' ||
        r.state.startsWith('blocked-')
    );
    if (options.includeDocs !== false) {
      selectedDocSummaries = status.docs.filter((d) => d.status !== 'unchanged');
    }
  }

  // Check if any selected repo is blocked or unlinked
  const blockedRepo = selectedRepoSummaries.find(
    (r) => r.state === 'unlinked' || r.state.startsWith('blocked-')
  );
  if (blockedRepo) {
    throw new ArchdiffError(
      'REPO_BLOCKED',
      `Repository "${blockedRepo.alias}" is ${blockedRepo.state}.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      blockedRepo.nextAction ?? 'Resolve the repository state and re-run "c4ad sync plan".'
    );
  }

  // Filter out in-sync repos if explicitly selected alongside changed ones, or report no-op
  const actionableRepos = selectedRepoSummaries.filter(
    (r) => r.state === 'bootstrap' || r.state === 'forward-diff'
  );

  if (actionableRepos.length === 0 && selectedDocSummaries.length === 0) {
    return {
      noOp: true,
      reason: 'All selected repositories and design notes are already in sync.'
    };
  }

  const runId = allocateNextRunId(workspaceRoot, tracking.runs);
  const runDir = getRunDir(workspaceRoot, runId);
  fs.mkdirSync(runDir, { recursive: true });

  // Export starting model snapshot
  const startingModelRel = `.archdiff/runs/${runId}/starting-model.json`;
  const startingModelFull = path.join(workspaceRoot, startingModelRel);
  const exp = exportModelJson(paths.modelDir, startingModelFull);
  if (!exp.ok) {
    fs.rmSync(runDir, { recursive: true, force: true });
    throw new ArchdiffError(
      'STARTING_MODEL_INVALID',
      `Cannot plan sync because current model/*.c4 failed to export:\n${exp.error}`,
      EXIT_CODES.VALIDATION_FAILED,
      'Fix model/*.c4 and run "c4ad doctor".'
    );
  }

  const plannedRepos: PlannedRepoInput[] = actionableRepos.map((r) => {
    const localPath = localState.repos[r.alias]!.localPath;
    const repoCfg = config.repos[r.alias]!;
    const lastSyncedSha = tracking.repos[r.alias]?.lastSyncedSha ?? null;
    const probe = probes.get(r.alias);
    const mapped = mappedByAlias.get(r.alias);
    if (!probe || !mapped || (probe.state !== 'bootstrap' && probe.state !== 'forward-diff')) {
      fs.rmSync(runDir, { recursive: true, force: true });
      throw new ArchdiffError(
        'REPO_BLOCKED',
        `Repository "${r.alias}" is not in a plannable state (${probe?.state ?? 'unknown'}).`,
        EXIT_CODES.BLOCKED_OR_STALE,
        probe?.nextAction ?? 'Resolve repository state and re-run "c4ad sync plan".'
      );
    }
    if (!probe.targetSha || !probe.localHeadSha) {
      fs.rmSync(runDir, { recursive: true, force: true });
      throw new ArchdiffError(
        'REPO_BLOCKED',
        `Repository "${r.alias}" has no pinned target commit.`,
        EXIT_CODES.BLOCKED_OR_STALE
      );
    }
    if (
      probe.state === 'forward-diff' &&
      (!lastSyncedSha || lastSyncedSha === probe.targetSha || !isAncestor(localPath, lastSyncedSha, probe.targetSha))
    ) {
      fs.rmSync(runDir, { recursive: true, force: true });
      throw new ArchdiffError(
        'NON_FORWARD_RANGE',
        `Repository "${r.alias}" does not form a valid forward range from ${lastSyncedSha?.slice(0, 9) ?? 'none'} to ${probe.targetSha.slice(0, 9)}.`,
        EXIT_CODES.BLOCKED_OR_STALE,
        'Ensure the target ref is a strict descendant of the tracked checkpoint.'
      );
    }

    return {
      alias: r.alias,
      mode: probe.state === 'bootstrap' ? 'bootstrap' : 'forward-diff',
      configuredRef: repoCfg.ref,
      branch: probe.branch ?? 'HEAD',
      fromSha: lastSyncedSha,
      toSha: probe.targetSha,
      localHeadSha: probe.localHeadSha,
      upstreamRef: probe.upstreamRef,
      upstreamSha: probe.upstreamSha,
      localHeadBehindUpstream: probe.localHeadBehindUpstream,
      commits: probe.commits,
      changedFiles: mapped.changedFiles,
      unmappedFiles: mapped.unmappedFiles,
      diffStat: probe.diffStat
    };
  });

  const plannedDocs: PlannedDocInput[] = selectedDocSummaries.map((d) => {
    const snapshotPath = d.status === 'removed' ? null : snapshotDocToRun(workspaceRoot, config, runId, d.path);
    if (d.status !== 'removed') {
      if (!snapshotPath || !fs.existsSync(path.join(workspaceRoot, snapshotPath)) || sha256File(path.join(workspaceRoot, snapshotPath)) !== d.sha256) {
        fs.rmSync(runDir, { recursive: true, force: true });
        throw new ArchdiffError(
          'STALE_DOC',
          `Document "${d.path}" changed on disk while planning.`,
          EXIT_CODES.BLOCKED_OR_STALE,
          'Re-run "c4ad sync plan".'
        );
      }
    }
    return {
      path: d.path,
      status: d.status as 'added' | 'modified' | 'removed',
      sha256: d.sha256,
      previousSha256: d.previousSha256,
      snapshotPath,
      repos: d.repos,
      modelIds: d.modelIds
    };
  });

  const hasBootstrap = plannedRepos.some((r) => r.mode === 'bootstrap');
  const kind: RunPlan['kind'] =
    plannedRepos.length === 0 ? 'docs-only' : hasBootstrap ? 'bootstrap' : 'diff';

  const now = new Date().toISOString();
  const draftReportRel = `.archdiff/runs/${runId}/draft-report.json`;
  const plan: RunPlan = {
    schemaVersion: 1,
    runId,
    createdAt: now,
    kind,
    repos: plannedRepos,
    docs: plannedDocs,
    hashes: {
      configHash: sha256File(paths.config),
      trackingHash: sha256File(paths.tracking),
      overridesHash: fs.existsSync(paths.overrides) ? sha256File(paths.overrides) : sha256String(''),
      startingModelHash: exp.sha256
    },
    draftReportPath: draftReportRel,
    startingModelPath: startingModelRel,
    prompt: buildAgentPrompt(config.projectName, runId, kind)
  };

  const state: RunState = {
    schemaVersion: 1,
    runId,
    status: 'planned',
    updatedAt: now,
    checkedAt: null,
    finishedAt: null,
    hashes: null,
    diagnostics: []
  };

  atomicWriteJson(getRunPlanPath(workspaceRoot, runId), plan);
  atomicWriteJson(getRunStatePath(workspaceRoot, runId), state);

  const openCodeV2ReferencesPreview = plannedRepos.map((r) => ({
    alias: r.alias,
    path: localState.repos[r.alias]!.localPath
  }));
  const antigravityWorkspaceFolders = [
    workspaceRoot,
    ...openCodeV2ReferencesPreview.map((r) => r.path)
  ];

  return {
    noOp: false,
    plan,
    state,
    handoff: {
      workspaceRoot,
      selectedRepos: plannedRepos.map((r) => r.alias),
      selectedDocs: plannedDocs.map((d) => d.path),
      openCodeV2ReferencesPreview,
      antigravityWorkspaceFolders
    }
  };
}

export function showSync(
  workspaceRoot: string,
  runId: string
): {
  runId: string;
  source: 'local' | 'tracking';
  plan: RunPlan | null;
  state: RunState;
  trackedRun: RunHistoryEntry | null;
  draftReportExists: boolean;
  publishedReportPath: string | null;
  brief: ChangeBrief | null;
  nextAction: string;
} {
  const tracking = readTracking(workspaceRoot);
  const trackedRun = tracking.runs.find((r) => r.runId === runId) ?? null;
  const planPath = getRunPlanPath(workspaceRoot, runId);
  const statePath = getRunStatePath(workspaceRoot, runId);
  const hasLocalRun = fs.existsSync(planPath) && fs.existsSync(statePath);

  if (!hasLocalRun && !trackedRun) {
    throw new ArchdiffError(
      'RUN_NOT_FOUND',
      `Run "${runId}" does not exist in this workspace.`,
      EXIT_CODES.INVALID_INPUT,
      'Run "c4ad status" or "c4ad sync plan" to see available runs.'
    );
  }

  let brief: ChangeBrief | null = null;
  if (trackedRun) {
    const publishedFull = path.join(workspaceRoot, trackedRun.reportPath);
    if (!fs.existsSync(publishedFull)) {
      throw new ArchdiffError(
        'PUBLISHED_REPORT_MISSING',
        `Run ${runId} is recorded in tracking.json, but ${trackedRun.reportPath} is missing.`,
        EXIT_CODES.INTERNAL_ERROR
      );
    }
    brief = ChangeBriefSchema.parse(JSON.parse(fs.readFileSync(publishedFull, 'utf-8')));
  }

  if (hasLocalRun) {
    const plan = readRunPlan(workspaceRoot, runId);
    let state = readRunState(workspaceRoot, runId);
    if (trackedRun && state.status !== 'finished') {
      state = {
        ...state,
        status: 'finished',
        updatedAt: trackedRun.finishedAt,
        finishedAt: trackedRun.finishedAt
      };
    }

    const draftFull = path.join(workspaceRoot, plan.draftReportPath);
    const publishedReportPath = trackedRun ? trackedRun.reportPath : null;

    let nextAction = '';
    if (state.status === 'planned') {
      nextAction = `Inspect evidence, update model/*.c4, write ${plan.draftReportPath}, then run "c4ad sync check ${runId}".`;
    } else if (state.status === 'checked') {
      nextAction = `Run "c4ad sync finish ${runId}" to publish the brief and advance checkpoints.`;
    } else {
      nextAction = `Run ${runId} is finished. View ${publishedReportPath ?? `reports/${runId}.json`} or open "c4ad ui".`;
    }

    return {
      runId,
      source: 'local',
      plan,
      state,
      trackedRun,
      draftReportExists: fs.existsSync(draftFull),
      publishedReportPath,
      brief,
      nextAction
    };
  }

  const tr = trackedRun!;
  return {
    runId,
    source: 'tracking',
    plan: null,
    state: {
      schemaVersion: 1,
      runId,
      status: 'finished',
      updatedAt: tr.finishedAt,
      checkedAt: null,
      finishedAt: tr.finishedAt,
      hashes: null,
      diagnostics: []
    },
    trackedRun: tr,
    draftReportExists: false,
    publishedReportPath: tr.reportPath,
    brief,
    nextAction: `Run ${runId} is finished. View ${tr.reportPath} or open "c4ad ui".`
  };
}

function describeUnavailableCheckout(
  alias: string,
  repoPath: string | undefined,
  workspaceRoot: string
): {
  code: 'REPO_PATH_INACCESSIBLE' | 'REPO_PATH_NOT_FOUND';
  checkCode: 'REPO_CHECKOUT_INACCESSIBLE' | 'MISSING_REPO_CHECKOUT';
  message: string;
  nextAction: string;
} | null {
  const access = checkLocalRepoCheckout(repoPath, workspaceRoot);
  if (access.ok) return null;
  if (access.kind === 'inaccessible') {
    return {
      code: 'REPO_PATH_INACCESSIBLE',
      checkCode: 'REPO_CHECKOUT_INACCESSIBLE',
      message: `Local checkout for "${alias}" is not accessible (${access.errno}). This may be caused by filesystem permissions or a workspace-scoped sandbox.`,
      nextAction: 'Check filesystem permissions or re-run outside the sandbox with access to the linked checkout.'
    };
  }
  if (access.kind === 'missing' && access.outsideWorkspace) {
    return {
      code: 'REPO_PATH_NOT_FOUND',
      checkCode: 'MISSING_REPO_CHECKOUT',
      message: `Local checkout for "${alias}" is missing or hidden from this environment (path is outside the workspace).`,
      nextAction: `If running inside a workspace-scoped sandbox, re-run with access to the linked checkout; otherwise relink with "c4ad repo relink ${alias} <path>".`
    };
  }
  return {
    code: 'REPO_PATH_NOT_FOUND',
    checkCode: 'MISSING_REPO_CHECKOUT',
    message: `Local checkout for "${alias}" is not linked or missing.`,
    nextAction: `Relink with "c4ad repo relink ${alias} <path>".`
  };
}

function makeInaccessibleCheckDiagnostic(alias: string, errno?: string): CheckDiagnostic {
  return {
    severity: 'error',
    code: 'REPO_CHECKOUT_INACCESSIBLE',
    target: alias,
    message: `Local checkout for "${alias}" is not accessible (${errno ?? 'EACCES'}). This may be caused by filesystem permissions or a workspace-scoped sandbox.`,
    nextAction: 'Check filesystem permissions or re-run outside the sandbox with access to the linked checkout.'
  };
}

function matchesPathFilter(filePath: string, filter: string): boolean {
  const normFile = filePath.replace(/^\/+/, '').replace(/\/+$/, '');
  let normFilter: string | undefined;
  try {
    normFilter = normalizeGitSubPath(filter);
  } catch {
    normFilter = filter.replace(/^(\.\/|\/)+/, '').replace(/\/+$/, '');
  }
  if (!normFilter) return true;
  return normFile === normFilter || normFile.startsWith(`${normFilter}/`);
}

export function diffSync(
  workspaceRoot: string,
  runId: string,
  options: {
    repo: string;
    patch?: boolean;
    paths?: string[];
    component?: string;
    offset?: number;
    maxLines?: number;
    maxBytes?: number;
    cursor?: string;
  }
) {
  const plan = readRunPlan(workspaceRoot, runId);
  const repoPlan = plan.repos.find((r) => r.alias === options.repo);
  if (!repoPlan) {
    throw new ArchdiffError(
      'REPO_NOT_IN_RUN',
      `Repository "${options.repo}" is not part of run ${runId}.`,
      EXIT_CODES.INVALID_INPUT,
      `Available repos in ${runId}: ${plan.repos.map((r) => r.alias).join(', ') || 'none'}`
    );
  }

  const localState = readLocalState(workspaceRoot);
  const repoPath = localState.repos[repoPlan.alias]?.localPath;
  const unavailable = describeUnavailableCheckout(repoPlan.alias, repoPath, workspaceRoot);
  if (unavailable || !repoPath) {
    throw new ArchdiffError(
      unavailable?.code ?? 'REPO_PATH_NOT_FOUND',
      unavailable?.message ?? `Local checkout for "${repoPlan.alias}" is not linked or missing.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      unavailable?.nextAction ?? `Relink with "c4ad repo relink ${repoPlan.alias} <path>".`
    );
  }

  if (options.component === '' || options.paths?.includes('')) {
    throw new ArchdiffError('EMPTY_DIFF_FILTER', 'Diff filters cannot be empty strings.', EXIT_CODES.INVALID_INPUT);
  }
  const hasPathFilter = options.paths !== undefined;
  const hasComponentFilter = options.component !== undefined;
  const hasFilter = hasPathFilter || hasComponentFilter;

  let matchedChangedFiles = repoPlan.changedFiles;
  if (hasComponentFilter) {
    matchedChangedFiles = matchedChangedFiles.filter((f) => f.components.includes(options.component!));
  }
  if (hasPathFilter) {
    matchedChangedFiles = matchedChangedFiles.filter((f) =>
      options.paths!.some(
        (p) => matchesPathFilter(f.path, p) || (f.previousPath ? matchesPathFilter(f.previousPath, p) : false)
      )
    );
  }

  const selectedPaths = hasFilter
    ? [...new Set(matchedChangedFiles.flatMap((f) => f.previousPath ? [f.previousPath, f.path] : [f.path]))]
    : undefined;

  if (!options.patch || repoPlan.mode === 'bootstrap') {
    const summary = selectedPaths && repoPlan.fromSha
      ? readFilteredSummary(repoPath, `${repoPlan.fromSha}..${repoPlan.toSha}`, selectedPaths, repoPlan.commits)
      : { commits: repoPlan.commits, diffStat: repoPlan.diffStat };
    return {
      runId,
      alias: repoPlan.alias,
      mode: repoPlan.mode,
      fromSha: repoPlan.fromSha,
      toSha: repoPlan.toSha,
      ...summary,
      changedFiles: matchedChangedFiles,
      unmappedFiles: matchedChangedFiles.filter((f) => f.components.length === 0).map((f) => f.path)
    };
  }

  const fromCheck = repoPlan.fromSha ? checkGitObject(repoPath, `${repoPlan.fromSha}^{commit}`) : null;
  const toCheck = checkGitObject(repoPath, `${repoPlan.toSha}^{commit}`);
  if (fromCheck?.status === 'inaccessible' || toCheck.status === 'inaccessible') {
    throw new ArchdiffError(
      'REPO_PATH_INACCESSIBLE',
      `Local checkout for "${repoPlan.alias}" is not accessible (${fromCheck?.errno ?? toCheck.errno ?? 'EACCES'}). This may be caused by filesystem permissions or a workspace-scoped sandbox.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      'Check filesystem permissions or re-run outside the sandbox with access to the linked checkout.'
    );
  }
  if (!repoPlan.fromSha || fromCheck?.status !== 'exists' || toCheck.status !== 'exists') {
    throw new ArchdiffError(
      'PINNED_OBJECTS_UNAVAILABLE',
      `Pinned commits for "${repoPlan.alias}" are no longer available in ${repoPath}.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      'Restore Git history or re-plan the sync.'
    );
  }

  const patchResult = readDiffPatch(repoPath, repoPlan.fromSha, repoPlan.toSha, {
    paths: selectedPaths,
    offset: options.offset,
    maxLines: options.maxLines,
    maxBytes: options.maxBytes,
    cursor: options.cursor
  });

  return {
    runId,
    alias: repoPlan.alias,
    mode: repoPlan.mode,
    ...patchResult
  };
}

export function readSync(
  workspaceRoot: string,
  runId: string,
  options: {
    repo?: string;
    path?: string;
    tree?: boolean;
    depth?: number;
    dirsOnly?: boolean;
    doc?: string;
    startLine?: number;
    maxLines?: number;
    maxBytes?: number;
    cursor?: string;
  }
) {
  const plan = readRunPlan(workspaceRoot, runId);

  if (options.doc) {
    const docPlan = plan.docs.find((d) => d.path === options.doc);
    if (!docPlan) {
      throw new ArchdiffError(
        'DOC_NOT_IN_RUN',
        `Document "${options.doc}" is not part of run ${runId}.`,
        EXIT_CODES.INVALID_INPUT,
        `Available docs in ${runId}: ${plan.docs.map((d) => d.path).join(', ') || 'none'}`
      );
    }
    if (!docPlan.snapshotPath) {
      return {
        runId,
        doc: docPlan.path,
        status: docPlan.status,
        sha256: null,
        previousSha256: docPlan.previousSha256,
        content: ''
      };
    }
    const snapshotFull = path.join(workspaceRoot, docPlan.snapshotPath);
    if (!fs.existsSync(snapshotFull)) {
      throw new ArchdiffError(
        'CORRUPT_DOC_SNAPSHOT',
        `Saved snapshot for "${docPlan.path}" is missing.`,
        EXIT_CODES.BLOCKED_OR_STALE,
        'Re-plan with "c4ad sync plan".'
      );
    }
    const rawBuf = fs.readFileSync(snapshotFull);
    if (!docPlan.sha256 || sha256String(rawBuf) !== docPlan.sha256) {
      throw new ArchdiffError(
        'CORRUPT_DOC_SNAPSHOT',
        `Saved snapshot for "${docPlan.path}" does not match planned SHA-256.`,
        EXIT_CODES.BLOCKED_OR_STALE,
        'Re-plan with "c4ad sync plan".'
      );
    }
    const content = rawBuf.toString('utf-8');
    return {
      runId,
      doc: docPlan.path,
      status: docPlan.status,
      sha256: docPlan.sha256,
      previousSha256: docPlan.previousSha256,
      content
    };
  }

  if (!options.repo) {
    throw new ArchdiffError(
      'MISSING_TARGET',
      'Specify either --repo <alias> or --doc <path>.',
      EXIT_CODES.INVALID_INPUT
    );
  }

  const repoPlan = plan.repos.find((r) => r.alias === options.repo);
  if (!repoPlan) {
    throw new ArchdiffError(
      'REPO_NOT_IN_RUN',
      `Repository "${options.repo}" is not part of run ${runId}.`,
      EXIT_CODES.INVALID_INPUT
    );
  }

  const localState = readLocalState(workspaceRoot);
  const repoPath = localState.repos[repoPlan.alias]?.localPath;
  const unavailable = describeUnavailableCheckout(repoPlan.alias, repoPath, workspaceRoot);
  if (unavailable || !repoPath) {
    throw new ArchdiffError(
      unavailable?.code ?? 'REPO_PATH_NOT_FOUND',
      unavailable?.message ?? `Local checkout for "${repoPlan.alias}" is missing.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      unavailable?.nextAction ?? `Relink with "c4ad repo relink ${repoPlan.alias} <path>".`
    );
  }

  const toObjCheck = checkGitObject(repoPath, `${repoPlan.toSha}^{commit}`);
  if (toObjCheck.status === 'inaccessible') {
    throw new ArchdiffError(
      'REPO_PATH_INACCESSIBLE',
      `Local checkout for "${repoPlan.alias}" is not accessible (${toObjCheck.errno ?? 'EACCES'}). This may be caused by filesystem permissions or a workspace-scoped sandbox.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      'Check filesystem permissions or re-run outside the sandbox with access to the linked checkout.'
    );
  }
  if (toObjCheck.status !== 'exists') {
    throw new ArchdiffError(
      'PINNED_OBJECT_MISSING',
      `Pinned commit ${repoPlan.toSha.slice(0, 9)} is missing in ${repoPath}.`,
      EXIT_CODES.BLOCKED_OR_STALE
    );
  }

  if (options.tree || options.dirsOnly || options.depth !== undefined || !options.path) {
    const start = options.cursor === undefined ? 0 : Number(/^(\d+):0$/.exec(options.cursor)?.[1]);
    if (options.cursor !== undefined && !Number.isSafeInteger(start)) {
      throw new ArchdiffError('INVALID_CURSOR', 'Invalid tree pagination cursor.', EXIT_CODES.INVALID_INPUT);
    }
    const pageSize = Math.min(5000, Math.max(1, options.maxLines ?? 500));
    const { totalEntries, entries } = listTreePageAtSha(repoPath, repoPlan.toSha, options.path, {
      depth: options.depth,
      dirsOnly: options.dirsOnly,
      start,
      pageSize
    });
    if (options.cursor !== undefined && start >= totalEntries) {
      throw new ArchdiffError('INVALID_CURSOR', 'Invalid tree pagination cursor.', EXIT_CODES.INVALID_INPUT);
    }
    const end = start + pageSize;
    return {
      runId,
      alias: repoPlan.alias,
      sha: repoPlan.toSha,
      subPath: options.path ?? '',
      ...(options.depth !== undefined ? { depth: options.depth } : {}),
      ...(options.dirsOnly ? { dirsOnly: true } : {}),
      totalEntries,
      entries,
      truncated: totalEntries > end,
      nextCursor: totalEntries > end ? `${end}:0` : null
    };
  }

  return {
    runId,
    alias: repoPlan.alias,
    ...readFileAtSha(repoPath, repoPlan.toSha, options.path, {
      startLine: options.startLine,
      maxLines: options.maxLines,
      maxBytes: options.maxBytes,
      cursor: options.cursor
    })
  };
}

function verifyPlanFreshness(workspaceRoot: string, plan: RunPlan): CheckDiagnostic[] {
  const diagnostics: CheckDiagnostic[] = [];
  const paths = workspacePaths(workspaceRoot);
  const localState = readLocalState(workspaceRoot);
  const tracking = readTracking(workspaceRoot);

  const curConfigHash = sha256File(paths.config);
  if (curConfigHash !== plan.hashes.configHash) {
    diagnostics.push({
      severity: 'error',
      code: 'STALE_CONFIG',
      message: 'archdiff.config.json changed after this run was planned.',
      nextAction: 'Re-plan with "c4ad sync plan".'
    });
  }

  const curTrackingHash = sha256File(paths.tracking);
  if (curTrackingHash !== plan.hashes.trackingHash) {
    diagnostics.push({
      severity: 'error',
      code: 'STALE_TRACKING',
      message: 'tracking.json changed after this run was planned.',
      nextAction: 'Re-plan with "c4ad sync plan".'
    });
  }

  const curOverridesHash = fs.existsSync(paths.overrides) ? sha256File(paths.overrides) : sha256String('');
  if (curOverridesHash !== plan.hashes.overridesHash) {
    diagnostics.push({
      severity: 'error',
      code: 'STALE_OVERRIDES',
      message: 'intent-overrides.json changed after this run was planned.',
      nextAction: 'Re-plan with "c4ad sync plan" so overrides are included in the baseline.'
    });
  }

  const startingModelFull = path.join(workspaceRoot, plan.startingModelPath);
  if (!fs.existsSync(startingModelFull) || sha256File(startingModelFull) !== plan.hashes.startingModelHash) {
    diagnostics.push({
      severity: 'error',
      code: 'STALE_STARTING_MODEL',
      target: plan.startingModelPath,
      message: `Starting model snapshot ${plan.startingModelPath} is missing or modified.`,
      nextAction: 'Re-plan with "c4ad sync plan".'
    });
  }

  const config = readConfig(workspaceRoot);
  for (const doc of plan.docs) {
    const diskPath = path.join(workspaceRoot, config.docs.dir, doc.path);
    if (doc.status === 'removed') {
      if (fs.existsSync(diskPath)) {
        diagnostics.push({
          severity: 'error',
          code: 'STALE_DOC',
          target: doc.path,
          message: `Document "${doc.path}" was planned as removed, but now exists on disk.`,
          nextAction: 'Re-plan with "c4ad sync plan".'
        });
      }
    } else {
      if (!fs.existsSync(diskPath) || sha256File(diskPath) !== doc.sha256) {
        diagnostics.push({
          severity: 'error',
          code: 'STALE_DOC',
          target: doc.path,
          message: `Document "${doc.path}" changed on disk after this run was planned.`,
          nextAction: 'Re-plan with "c4ad sync plan".'
        });
      }
      const snapshotFull = doc.snapshotPath ? path.join(workspaceRoot, doc.snapshotPath) : null;
      if (!snapshotFull || !fs.existsSync(snapshotFull) || sha256File(snapshotFull) !== doc.sha256) {
        diagnostics.push({
          severity: 'error',
          code: 'CORRUPT_DOC_SNAPSHOT',
          target: doc.path,
          message: `Saved snapshot for document "${doc.path}" is missing or corrupted.`,
          nextAction: 'Re-plan with "c4ad sync plan".'
        });
      }
    }
  }

  for (const repo of plan.repos) {
    const localPath = localState.repos[repo.alias]?.localPath;
    const unavailable = describeUnavailableCheckout(repo.alias, localPath, workspaceRoot);
    if (unavailable || !localPath) {
      diagnostics.push({
        severity: 'error',
        code: unavailable?.checkCode ?? 'MISSING_REPO_CHECKOUT',
        target: repo.alias,
        message: unavailable?.message ?? `Local checkout for "${repo.alias}" is missing.`,
        nextAction: unavailable?.nextAction ?? `Relink with "c4ad repo relink ${repo.alias} <path>".`
      });
      continue;
    }

    const toIsFullHex = /^[0-9a-f]{40,64}$/i.test(repo.toSha);
    const toCheck = toIsFullHex ? checkGitObject(localPath, `${repo.toSha}^{commit}`) : null;
    if (toCheck?.status === 'inaccessible') {
      diagnostics.push(makeInaccessibleCheckDiagnostic(repo.alias, toCheck.errno));
      continue;
    }
    if (!toIsFullHex || toCheck?.status !== 'exists') {
      diagnostics.push({
        severity: 'error',
        code: 'PINNED_COMMIT_MISSING',
        target: repo.alias,
        message: `Pinned commit ${repo.toSha.slice(0, 9)} is no longer available in ${repo.alias}.`,
        nextAction: 'Restore history or re-plan with "c4ad sync plan".'
      });
      continue;
    }

    if (repo.fromSha) {
      const fromCheck = checkGitObject(localPath, `${repo.fromSha}^{commit}`);
      if (fromCheck.status === 'inaccessible') {
        diagnostics.push(makeInaccessibleCheckDiagnostic(repo.alias, fromCheck.errno));
        continue;
      }
      if (fromCheck.status !== 'exists') {
        diagnostics.push({
          severity: 'error',
          code: 'PINNED_BASE_MISSING',
          target: repo.alias,
          message: `Pinned base commit ${repo.fromSha.slice(0, 9)} is no longer available in ${repo.alias}.`,
          nextAction: 'Restore history or re-plan with "c4ad sync plan".'
        });
        continue;
      }
    }

    const trackedSha = tracking.repos[repo.alias]?.lastSyncedSha ?? null;
    if (repo.mode === 'bootstrap') {
      if (repo.fromSha !== null || trackedSha !== null) {
        diagnostics.push({
          severity: 'error',
          code: 'NON_FORWARD_RANGE',
          target: repo.alias,
          message: `Bootstrap plan for "${repo.alias}" conflicts with tracked checkpoint.`,
          nextAction: 'Re-plan with "c4ad sync plan".'
        });
      }
    } else {
      const ancStatus =
        repo.fromSha && repo.fromSha === trackedSha && repo.fromSha !== repo.toSha
          ? checkIsAncestor(localPath, repo.fromSha, repo.toSha)
          : null;
      if (ancStatus === 'inaccessible') {
        diagnostics.push(makeInaccessibleCheckDiagnostic(repo.alias));
      } else if (
        !repo.fromSha ||
        repo.fromSha !== trackedSha ||
        repo.fromSha === repo.toSha ||
        ancStatus !== 'yes'
      ) {
        diagnostics.push({
          severity: 'error',
          code: 'NON_FORWARD_RANGE',
          target: repo.alias,
          message: `Planned range for "${repo.alias}" (${repo.fromSha?.slice(0, 9) ?? 'none'} -> ${repo.toSha.slice(0, 9)}) is not a valid forward range from the tracked checkpoint.`,
          nextAction: 'Re-plan with "c4ad sync plan".'
        });
      }
    }
  }

  return diagnostics;
}

function resolveCommitAgainstAllowed(
  localPath: string,
  repoAlias: string,
  rawSha: string,
  allowedShas: string[]
): { resolvedSha?: string; diagnostic?: CheckDiagnostic } {
  if (!/^[0-9a-f]{4,64}$/i.test(rawSha)) {
    return {
      diagnostic: {
        severity: 'error',
        code: 'EVIDENCE_INVALID_SHA',
        target: `${repoAlias}@${rawSha}`,
        message: `Evidence SHA "${rawSha}" is not a valid hexadecimal commit ID.`,
        nextAction: 'Use a hexadecimal commit SHA from the planned snapshot or range.'
      }
    };
  }

  const lower = rawSha.toLowerCase();
  const rangeMatches = Array.from(new Set(allowedShas)).filter((s) => s.toLowerCase().startsWith(lower));
  if (rangeMatches.length === 0) {
    return {
      diagnostic: {
        severity: 'error',
        code: 'EVIDENCE_OUT_OF_RANGE',
        target: `${repoAlias}@${rawSha}`,
        message: `Commit "${repoAlias}@${rawSha}" is outside the pinned snapshot or commit range for this run.`,
        nextAction: 'Cite a commit within the planned run range (or the pinned SHA for bootstrap).'
      }
    };
  }
  if (rangeMatches.length > 1) {
    return {
      diagnostic: {
        severity: 'error',
        code: 'EVIDENCE_SHA_AMBIGUOUS',
        target: `${repoAlias}@${rawSha}`,
        message: `Commit prefix "${repoAlias}@${rawSha}" matches multiple commits in the planned range.`,
        nextAction: 'Use a longer commit SHA prefix.'
      }
    };
  }

  const resolvedSha = rangeMatches[0]!;
  if (rawSha.length < resolvedSha.length) {
    const dbRes = disambiguateCommitPrefixDetailed(localPath, rawSha);
    if (!dbRes.ok) {
      return { diagnostic: makeInaccessibleCheckDiagnostic(repoAlias, dbRes.errno) };
    }
    const dbMatches = dbRes.matches;
    if (dbMatches.length > 1 || (dbMatches.length === 1 && dbMatches[0]!.toLowerCase() !== resolvedSha.toLowerCase())) {
      return {
        diagnostic: {
          severity: 'error',
          code: 'EVIDENCE_SHA_AMBIGUOUS',
          target: `${repoAlias}@${rawSha}`,
          message: `Commit prefix "${repoAlias}@${rawSha}" is ambiguous in repository "${repoAlias}".`,
          nextAction: 'Use a longer or full 40-character commit SHA.'
        }
      };
    }
  }

  const commitObjCheck = checkGitObject(localPath, `${resolvedSha}^{commit}`);
  if (commitObjCheck.status === 'inaccessible') {
    return { diagnostic: makeInaccessibleCheckDiagnostic(repoAlias, commitObjCheck.errno) };
  }
  if (commitObjCheck.status !== 'exists') {
    return {
      diagnostic: {
        severity: 'error',
        code: 'EVIDENCE_COMMIT_NOT_FOUND',
        target: `${repoAlias}@${rawSha}`,
        message: `Commit evidence "${repoAlias}@${rawSha}" does not exist in local Git history.`,
        nextAction: 'Use a valid commit SHA from the planned range.'
      }
    };
  }

  return { resolvedSha };
}

function resolveAndVerifyEvidenceRef(
  workspaceRoot: string,
  plan: RunPlan,
  ref: EvidenceRef
): { normalized?: EvidenceRef; diagnostic?: CheckDiagnostic } {
  const localState = readLocalState(workspaceRoot);
  if (ref.kind === 'commit') {
    const repo = plan.repos.find((r) => r.alias === ref.repo);
    if (!repo) {
      return {
        diagnostic: {
          severity: 'error',
          code: 'EVIDENCE_REPO_NOT_IN_PLAN',
          target: ref.repo,
          message: `Commit evidence references repo "${ref.repo}" which was not in plan ${plan.runId}.`,
          nextAction: 'Only cite repos selected in this run.'
        }
      };
    }
    const localPath = localState.repos[repo.alias]?.localPath;
    const unavailable = describeUnavailableCheckout(repo.alias, localPath, workspaceRoot);
    if (unavailable || !localPath) {
      return {
        diagnostic: {
          severity: 'error',
          code: unavailable?.checkCode ?? 'MISSING_REPO_CHECKOUT',
          target: repo.alias,
          message: unavailable?.message ?? `Local checkout for "${repo.alias}" is missing.`,
          nextAction: unavailable?.nextAction ?? `Relink with "c4ad repo relink ${repo.alias} <path>".`
        }
      };
    }
    const allowedShas = repo.mode === 'bootstrap' ? [repo.toSha] : repo.commits.map((c) => c.sha);
    const res = resolveCommitAgainstAllowed(localPath, repo.alias, ref.sha, allowedShas);
    if (res.diagnostic || !res.resolvedSha) return { diagnostic: res.diagnostic };
    return { normalized: { ...ref, sha: res.resolvedSha } };
  }

  if (ref.kind === 'file') {
    const repo = plan.repos.find((r) => r.alias === ref.repo);
    if (!repo) {
      return {
        diagnostic: {
          severity: 'error',
          code: 'EVIDENCE_REPO_NOT_IN_PLAN',
          target: ref.repo,
          message: `File evidence references repo "${ref.repo}" which was not in plan ${plan.runId}.`,
          nextAction: 'Only cite repos selected in this run.'
        }
      };
    }
    if (ref.path.startsWith('/') || ref.path.split('/').includes('..')) {
      return {
        diagnostic: {
          severity: 'error',
          code: 'EVIDENCE_INVALID_PATH',
          target: ref.path,
          message: `File evidence path "${ref.path}" must be a relative path inside the repository.`,
          nextAction: 'Remove leading slashes or ".." segments.'
        }
      };
    }
    const localPath = localState.repos[repo.alias]?.localPath;
    const unavailable = describeUnavailableCheckout(repo.alias, localPath, workspaceRoot);
    if (unavailable || !localPath) {
      return {
        diagnostic: {
          severity: 'error',
          code: unavailable?.checkCode ?? 'MISSING_REPO_CHECKOUT',
          target: repo.alias,
          message: unavailable?.message ?? `Local checkout for "${repo.alias}" is missing.`,
          nextAction: unavailable?.nextAction ?? `Relink with "c4ad repo relink ${repo.alias} <path>".`
        }
      };
    }
    const allowedShas =
      repo.mode === 'bootstrap'
        ? [repo.toSha]
        : [...repo.commits.map((c) => c.sha), ...(repo.fromSha ? [repo.fromSha] : [])];
    const res = resolveCommitAgainstAllowed(localPath, repo.alias, ref.sha, allowedShas);
    if (res.diagnostic || !res.resolvedSha) return { diagnostic: res.diagnostic };

    const fileCheck = checkGitObject(localPath, `${res.resolvedSha}:${ref.path}`);
    if (fileCheck.status === 'inaccessible') {
      return { diagnostic: makeInaccessibleCheckDiagnostic(repo.alias, fileCheck.errno) };
    }
    if (fileCheck.status !== 'exists') {
      return {
        diagnostic: {
          severity: 'error',
          code: 'EVIDENCE_FILE_NOT_FOUND',
          target: `${ref.repo}@${res.resolvedSha}:${ref.path}`,
          message: `File evidence "${ref.repo}@${ref.sha}:${ref.path}" does not exist at that commit.`,
          nextAction: 'Use a valid file path and commit SHA.'
        }
      };
    }
    return { normalized: { ...ref, sha: res.resolvedSha } };
  }

  // doc evidence
  const doc = plan.docs.find((d) => d.path === ref.path);
  if (!doc) {
    return {
      diagnostic: {
        severity: 'error',
        code: 'EVIDENCE_DOC_NOT_IN_PLAN',
        target: ref.path,
        message: `Document evidence "${ref.path}" is not part of plan ${plan.runId}.`,
        nextAction: 'Only cite documents selected in this run.'
      }
    };
  }
  if (!/^[0-9a-f]{8,64}$/i.test(ref.sha256)) {
    return {
      diagnostic: {
        severity: 'error',
        code: 'EVIDENCE_DOC_HASH_MISMATCH',
        target: ref.path,
        message: `Document evidence hash "${ref.sha256}" is not a valid hexadecimal SHA-256 prefix.`,
        nextAction: 'Use the hexadecimal SHA-256 from c4ad sync show.'
      }
    };
  }
  const expected = doc.sha256 ?? doc.previousSha256;
  if (!expected || !expected.toLowerCase().startsWith(ref.sha256.toLowerCase())) {
    return {
      diagnostic: {
        severity: 'error',
        code: 'EVIDENCE_DOC_HASH_MISMATCH',
        target: ref.path,
        message: `Document evidence hash "${ref.sha256}" does not match planned hash "${expected?.slice(0, 12) ?? 'none'}".`,
        nextAction: 'Use the exact SHA-256 from c4ad sync show.'
      }
    };
  }
  return { normalized: { ...ref, sha256: expected } };
}

function normalizeBriefEvidence(
  workspaceRoot: string,
  plan: RunPlan,
  brief: ChangeBrief
): { brief: ChangeBrief; diagnostics: CheckDiagnostic[] } {
  const diagnostics: CheckDiagnostic[] = [];
  const inputOutcomes = brief.inputOutcomes.map((outcome) => {
    const normalizedEvidence: EvidenceRef[] = [];
    for (const ev of outcome.evidence) {
      const res = resolveAndVerifyEvidenceRef(workspaceRoot, plan, ev);
      if (res.diagnostic) diagnostics.push(res.diagnostic);
      normalizedEvidence.push(res.normalized ?? ev);
    }
    return { ...outcome, evidence: normalizedEvidence };
  });

  const findings = brief.findings.map((finding) => {
    const normalizedEvidence: EvidenceRef[] = [];
    for (const ev of finding.evidence) {
      const res = resolveAndVerifyEvidenceRef(workspaceRoot, plan, ev);
      if (res.diagnostic) diagnostics.push(res.diagnostic);
      normalizedEvidence.push(res.normalized ?? ev);
    }
    return { ...finding, evidence: normalizedEvidence };
  });

  return {
    brief: {
      ...brief,
      inputOutcomes,
      findings
    },
    diagnostics
  };
}

const STALE_DIAGNOSTIC_CODES = new Set([
  'STALE_CONFIG',
  'STALE_TRACKING',
  'STALE_OVERRIDES',
  'STALE_DOC',
  'CORRUPT_DOC_SNAPSHOT',
  'STALE_STARTING_MODEL',
  'MISSING_REPO_CHECKOUT',
  'REPO_CHECKOUT_INACCESSIBLE',
  'PINNED_COMMIT_MISSING',
  'PINNED_BASE_MISSING',
  'NON_FORWARD_RANGE',
  'MODEL_CHANGED_DURING_CHECK'
]);

const CHECKOUT_DIAGNOSTIC_CODES = new Set([
  'MISSING_REPO_CHECKOUT',
  'REPO_CHECKOUT_INACCESSIBLE'
]);

function resolveCanonicalDraftWriteTarget(workspaceRoot: string, runId: string): string {
  const realWorkspaceRoot = fs.realpathSync(workspaceRoot);
  const paths = workspacePaths(workspaceRoot);
  const expectedRunDir = path.join(realWorkspaceRoot, '.archdiff', 'runs', runId);

  for (const dirPath of [paths.localDir, paths.runsDir, getRunDir(workspaceRoot, runId)]) {
    if (!fs.existsSync(dirPath)) {
      throw new ArchdiffError(
        'INVALID_DRAFT_REPORT_PATH',
        `Run directory for "${runId}" is missing.`,
        EXIT_CODES.INVALID_INPUT,
        'Re-plan the run with "c4ad sync plan".'
      );
    }
    const stat = fs.lstatSync(dirPath);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new ArchdiffError(
        'INVALID_DRAFT_REPORT_PATH',
        `Refusing to write through non-directory or symlinked path: ${dirPath}`,
        EXIT_CODES.INVALID_INPUT
      );
    }
  }

  const realRunDir = fs.realpathSync(getRunDir(workspaceRoot, runId));
  if (realRunDir !== expectedRunDir) {
    throw new ArchdiffError(
      'INVALID_DRAFT_REPORT_PATH',
      `Run directory for "${runId}" escapes the workspace.`,
      EXIT_CODES.INVALID_INPUT
    );
  }

  return path.join(realRunDir, 'draft-report.json');
}

export function buildDraftReportTemplate(
  workspaceRoot: string,
  runId: string,
  options: { write?: boolean; force?: boolean } = {}
): {
  runId: string;
  draftReportPath: string;
  written: boolean;
  template: ChangeBrief;
} {
  assertValidRunId(runId);
  const plan = readRunPlan(workspaceRoot, runId);
  if (plan.runId !== runId) {
    throw new ArchdiffError(
      'INVALID_RUN_PLAN',
      `Run plan runId "${plan.runId}" does not match requested run "${runId}".`,
      EXIT_CODES.BLOCKED_OR_STALE,
      'Re-plan the run with "c4ad sync plan".'
    );
  }
  const canonicalDraftRel = `.archdiff/runs/${runId}/draft-report.json`;
  if (plan.draftReportPath !== canonicalDraftRel) {
    throw new ArchdiffError(
      'INVALID_DRAFT_REPORT_PATH',
      `Run plan draftReportPath "${plan.draftReportPath}" does not match canonical path "${canonicalDraftRel}".`,
      EXIT_CODES.INVALID_INPUT,
      'Restore the canonical run plan or re-plan with "c4ad sync plan".'
    );
  }

  const inputOutcomes: ChangeBrief['inputOutcomes'] = [
    ...plan.repos.map((repo) => ({
      inputType: 'repo' as const,
      id: repo.alias,
      status: 'updated' as const,
      reason: '',
      evidence: [{ kind: 'commit' as const, repo: repo.alias, sha: repo.toSha }]
    })),
    ...plan.docs.map((doc) => ({
      inputType: 'doc' as const,
      id: doc.path,
      status: 'updated' as const,
      reason: '',
      evidence: [
        {
          kind: 'doc' as const,
          path: doc.path,
          sha256: doc.sha256 ?? doc.previousSha256 ?? ''
        }
      ]
    }))
  ];

  const firstRepo = plan.repos[0];
  const firstDoc = plan.docs[0];
  const firstChange = firstRepo?.changedFiles[0];
  const starterEvidence: EvidenceRef[] = firstRepo
    ? firstChange
      ? firstChange.status.startsWith('D')
        ? firstRepo.fromSha
          ? [{ kind: 'file', repo: firstRepo.alias, sha: firstRepo.fromSha, path: firstChange.path }]
          : [{ kind: 'commit', repo: firstRepo.alias, sha: firstRepo.toSha }]
        : [{ kind: 'file', repo: firstRepo.alias, sha: firstRepo.toSha, path: firstChange.path }]
      : [{ kind: 'commit', repo: firstRepo.alias, sha: firstRepo.toSha }]
    : firstDoc
      ? [{ kind: 'doc', path: firstDoc.path, sha256: firstDoc.sha256 ?? firstDoc.previousSha256 ?? '' }]
      : [];

  const template: ChangeBrief = {
    schemaVersion: 1,
    runId: plan.runId,
    generatedAt: new Date().toISOString(),
    kind: plan.kind,
    headline: '',
    summary: '',
    inputOutcomes,
    findings: [
      {
        id: 'F1',
        title: '',
        kind:
          plan.kind === 'bootstrap'
            ? 'architecture-overview'
            : plan.kind === 'docs-only'
              ? 'rationale-update'
              : 'behavior-change',
        observedFacts: [''],
        inferredImpact: [],
        openQuestions: [],
        affectedModelIds: [],
        removedModelIds: [],
        evidence: starterEvidence,
        inspectTargets: []
      }
    ],
    changedModelIds: {
      added: [],
      modified: [],
      removed: []
    },
    suggestedMappings: [],
    coverage: {
      reviewedPaths: [],
      limits: []
    },
    unknowns: [],
    blockers: []
  };

  if (options.write) {
    const tracking = readTracking(workspaceRoot);
    if (tracking.runs.some((r) => r.runId === runId)) {
      throw new ArchdiffError(
        'RUN_ALREADY_FINISHED',
        `Run ${runId} is already finished and its draft report cannot be modified.`,
        EXIT_CODES.BLOCKED_OR_STALE,
        'Plan a new sync with "c4ad sync plan".'
      );
    }
    const state = readRunState(workspaceRoot, runId);
    if (state.status === 'finished') {
      throw new ArchdiffError(
        'RUN_ALREADY_FINISHED',
        `Run ${runId} is already finished and its draft report cannot be modified.`,
        EXIT_CODES.BLOCKED_OR_STALE,
        'Plan a new sync with "c4ad sync plan".'
      );
    }

    const draftFull = resolveCanonicalDraftWriteTarget(workspaceRoot, runId);
    let existingDraftStat: fs.Stats | null = null;
    try {
      existingDraftStat = fs.lstatSync(draftFull);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    if (existingDraftStat) {
      if (existingDraftStat.isSymbolicLink() || !existingDraftStat.isFile()) {
        throw new ArchdiffError(
          'INVALID_DRAFT_REPORT_PATH',
          `Refusing to write to symlinked or non-regular draft report at ${canonicalDraftRel}.`,
          EXIT_CODES.INVALID_INPUT
        );
      }
      if (!options.force) {
        throw new ArchdiffError(
          'DRAFT_REPORT_EXISTS',
          `Draft report already exists at ${canonicalDraftRel}.`,
          EXIT_CODES.INVALID_INPUT,
          'Pass --force to overwrite the existing draft report.'
        );
      }
    }

    if (state.status === 'checked') {
      atomicWriteJson(getRunStatePath(workspaceRoot, runId), {
        ...state,
        status: 'planned',
        updatedAt: new Date().toISOString(),
        checkedAt: null,
        hashes: null,
        diagnostics: []
      });
    }
    atomicWriteJson(draftFull, template);
  }

  return {
    runId: plan.runId,
    draftReportPath: canonicalDraftRel,
    written: Boolean(options.write),
    template
  };
}

export function summarizeCheckError(
  runId: string,
  diagnostics: CheckDiagnostic[],
  exitCode: ExitCode
): { code: string; message: string; nextAction?: string } {
  const errorDiags = diagnostics.filter((d) => d.severity === 'error');
  const checkoutDiags = errorDiags.filter((d) => CHECKOUT_DIAGNOSTIC_CODES.has(d.code));
  const staleDiags = errorDiags.filter((d) => STALE_DIAGNOSTIC_CODES.has(d.code) && !CHECKOUT_DIAGNOSTIC_CODES.has(d.code));
  const validationDiags = errorDiags.filter((d) => !STALE_DIAGNOSTIC_CODES.has(d.code));

  const hasCheckout = checkoutDiags.length > 0;
  const hasStale = staleDiags.length > 0;
  const hasValidation = validationDiags.length > 0;

  let code: string;
  if ((hasCheckout || hasStale) && hasValidation) {
    code = 'CHECK_FAILED_MULTIPLE';
  } else if (hasCheckout && !hasStale) {
    code = checkoutDiags.every((d) => d.code === 'REPO_CHECKOUT_INACCESSIBLE')
      ? 'REPO_CHECKOUT_INACCESSIBLE'
      : 'MISSING_REPO_CHECKOUT';
  } else if (exitCode === EXIT_CODES.BLOCKED_OR_STALE) {
    code = 'RUN_STALE';
  } else {
    code = 'VALIDATION_FAILED';
  }

  const uniqueCodes = [...new Set(errorDiags.map((d) => d.code))];
  const shownCodes = uniqueCodes.slice(0, 5);
  const codeSummary =
    uniqueCodes.length > 5
      ? `${shownCodes.join(', ')}, +${uniqueCodes.length - 5} more`
      : shownCodes.join(', ');
  const message = codeSummary
    ? `Check failed for run ${runId} with ${diagnostics.length} diagnostic(s) [${codeSummary}].`
    : `Check failed for run ${runId} with ${diagnostics.length} diagnostic(s).`;

  const checkoutActions: string[] = [];
  const inaccessibleActions = [
    ...new Set(
      checkoutDiags
        .filter((d) => d.code === 'REPO_CHECKOUT_INACCESSIBLE')
        .map((d) => d.nextAction)
        .filter((a): a is string => Boolean(a))
    )
  ];
  checkoutActions.push(...inaccessibleActions);

  const missingDiags = checkoutDiags.filter((d) => d.code === 'MISSING_REPO_CHECKOUT');
  const sandboxMissing = missingDiags.filter((d) => d.nextAction?.includes('workspace-scoped sandbox'));
  const localMissing = missingDiags.filter((d) => !d.nextAction?.includes('workspace-scoped sandbox'));

  if (sandboxMissing.length === 1) {
    if (sandboxMissing[0]!.nextAction) checkoutActions.push(sandboxMissing[0]!.nextAction);
  } else if (sandboxMissing.length > 1) {
    const aliases = [...new Set(sandboxMissing.map((d) => d.target).filter((t): t is string => Boolean(t)))];
    checkoutActions.push(
      `If running inside a workspace-scoped sandbox, re-run with access to the linked checkouts (${aliases.join(', ')}); otherwise relink them with "c4ad repo relink <alias> <path>".`
    );
  }

  if (localMissing.length === 1) {
    if (localMissing[0]!.nextAction) checkoutActions.push(localMissing[0]!.nextAction);
  } else if (localMissing.length > 1) {
    const aliases = [...new Set(localMissing.map((d) => d.target).filter((t): t is string => Boolean(t)))];
    checkoutActions.push(`Relink missing local checkouts (${aliases.join(', ')}) with "c4ad repo relink <alias> <path>".`);
  }

  const staleActions = [...new Set(staleDiags.map((d) => d.nextAction).filter((a): a is string => Boolean(a)))];
  const validationActions = [...new Set(validationDiags.map((d) => d.nextAction).filter((a): a is string => Boolean(a)))];

  const categoryLists = [checkoutActions, staleActions, validationActions].filter((list) => list.length > 0);
  const selectedActions: string[] = [];
  const seenSelected = new Set<string>();

  for (const list of categoryLists) {
    if (selectedActions.length >= 3) break;
    const first = list[0]!;
    if (!seenSelected.has(first)) {
      selectedActions.push(first);
      seenSelected.add(first);
    }
  }

  for (const list of categoryLists) {
    for (const action of list.slice(1)) {
      if (selectedActions.length >= 3) break;
      if (!seenSelected.has(action)) {
        selectedActions.push(action);
        seenSelected.add(action);
      }
    }
  }

  const totalUniqueActions = new Set([...checkoutActions, ...staleActions, ...validationActions]).size;
  let nextAction: string | undefined;
  if (selectedActions.length > 0) {
    const shownActions = selectedActions.join(' ');
    nextAction =
      totalUniqueActions > selectedActions.length
        ? `${shownActions} (See data.diagnostics for all ${diagnostics.length} diagnostics.)`
        : shownActions;
  }

  return {
    code,
    message,
    ...(nextAction ? { nextAction } : {})
  };
}

export function classifyCheckExitCode(ok: boolean, diagnostics: CheckDiagnostic[]): ExitCode {
  if (ok) return EXIT_CODES.OK;
  if (diagnostics.some((d) => d.severity === 'error' && STALE_DIAGNOSTIC_CODES.has(d.code))) {
    return EXIT_CODES.BLOCKED_OR_STALE;
  }
  return EXIT_CODES.VALIDATION_FAILED;
}

export function checkSync(
  workspaceRoot: string,
  runId: string
): {
  ok: boolean;
  exitCode: ExitCode;
  state: RunState;
  diagnostics: CheckDiagnostic[];
  brief?: ChangeBrief;
} {
  const tracking = readTracking(workspaceRoot);
  const { plan, sha256: planHash } = readRunPlanWithHash(workspaceRoot, runId);
  const state = readRunState(workspaceRoot, runId);
  if (state.status === 'finished' || tracking.runs.some((r) => r.runId === runId)) {
    throw new ArchdiffError(
      'RUN_ALREADY_FINISHED',
      `Run ${runId} is already finished and cannot be re-checked.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      'Plan a new sync with "c4ad sync plan".'
    );
  }

  const paths = workspacePaths(workspaceRoot);
  const localState = readLocalState(workspaceRoot);
  const diagnostics: CheckDiagnostic[] = [];

  // 1. Freshness checks
  diagnostics.push(...verifyPlanFreshness(workspaceRoot, plan));

  // 2. Hash model inputs before validation & export, then validate & export staged model
  const modelHashBefore = computeModelDirHash(paths.modelDir);
  const stagedModelFull = path.join(getRunDir(workspaceRoot, runId), 'staged-model.json');
  let stagedModelHash = '';
  let stagedModelRaw: Buffer | null = null;
  const val = validateModel(paths.modelDir);
  if (!val.ok) {
    diagnostics.push({
      severity: 'error',
      code: 'LIKEC4_VALIDATE_FAILED',
      message: `LikeC4 validation failed:\n${val.error}`,
      nextAction: 'Fix syntax or reference errors in model/*.c4.'
    });
  } else {
    const exp = exportModelJson(paths.modelDir, stagedModelFull);
    if (!exp.ok) {
      diagnostics.push({
        severity: 'error',
        code: 'LIKEC4_EXPORT_FAILED',
        message: `LikeC4 JSON export failed:\n${exp.error}`,
        nextAction: 'Fix export errors in model/*.c4.'
      });
    } else if (computeModelDirHash(paths.modelDir) !== modelHashBefore) {
      diagnostics.push({
        severity: 'error',
        code: 'MODEL_CHANGED_DURING_CHECK',
        message: 'model/*.c4 changed while LikeC4 validation/export was running.',
        nextAction: 'Re-run "c4ad sync check".'
      });
    } else if (fs.existsSync(stagedModelFull)) {
      stagedModelRaw = fs.readFileSync(stagedModelFull);
      stagedModelHash = sha256String(stagedModelRaw);
    }
  }

  // 3. Validate draft report
  const draftFull = path.join(workspaceRoot, plan.draftReportPath);
  let brief: ChangeBrief | undefined;
  let draftHash = '';
  if (!fs.existsSync(draftFull)) {
    diagnostics.push({
      severity: 'error',
      code: 'DRAFT_REPORT_MISSING',
      target: plan.draftReportPath,
      message: `Draft report not found at ${plan.draftReportPath}.`,
      nextAction: `Write a valid ChangeBrief JSON file to ${plan.draftReportPath}.`
    });
  } else {
    const draftRawBuf = fs.readFileSync(draftFull);
    draftHash = sha256String(draftRawBuf);
    const rawText = draftRawBuf.toString('utf-8');
    // Check for leaked local checkout paths
    for (const [alias, link] of Object.entries(localState.repos)) {
      if (rawText.includes(link.localPath)) {
        diagnostics.push({
          severity: 'error',
          code: 'MACHINE_PATH_LEAK',
          target: alias,
          message: `Draft report contains local machine path "${link.localPath}".`,
          nextAction: 'Remove machine-specific filesystem paths from the brief.'
        });
      }
    }

    try {
      const parsed = ChangeBriefSchema.parse(JSON.parse(rawText));

      if (parsed.runId !== runId) {
        diagnostics.push({
          severity: 'error',
          code: 'RUN_ID_MISMATCH',
          message: `Draft report runId "${parsed.runId}" does not match "${runId}".`,
          nextAction: `Set runId to "${runId}".`
        });
      }

      if (parsed.kind !== plan.kind) {
        diagnostics.push({
          severity: 'error',
          code: 'RUN_KIND_MISMATCH',
          message: `Draft report kind "${parsed.kind}" does not match planned kind "${plan.kind}".`,
          nextAction: `Set kind to "${plan.kind}".`
        });
      }

      if (parsed.blockers.length > 0) {
        diagnostics.push({
          severity: 'error',
          code: 'REPORT_HAS_BLOCKERS',
          message: `Draft report declares ${parsed.blockers.length} blocker(s): ${parsed.blockers.join('; ')}`,
          nextAction: 'Resolve blockers before finishing.'
        });
      }

      // Exact 1-to-1 coverage for every selected repo and doc
      const expectedInputs = new Map<string, { inputType: 'repo' | 'doc'; id: string }>();
      for (const repo of plan.repos) {
        expectedInputs.set(`repo:${repo.alias}`, { inputType: 'repo', id: repo.alias });
      }
      for (const doc of plan.docs) {
        expectedInputs.set(`doc:${doc.path}`, { inputType: 'doc', id: doc.path });
      }

      const seenInputs = new Set<string>();
      for (const outcome of parsed.inputOutcomes) {
        const key = `${outcome.inputType}:${outcome.id}`;
        if (outcome.status === 'blocked') {
          diagnostics.push({
            severity: 'error',
            code: 'INPUT_OUTCOME_BLOCKED',
            target: outcome.id,
            message: `${outcome.inputType === 'repo' ? 'Repo' : 'Doc'} "${outcome.id}" outcome is marked blocked: ${outcome.reason}`,
            nextAction: 'Resolve the blocker before finishing.'
          });
        }

        if (!expectedInputs.has(key)) {
          diagnostics.push({
            severity: 'error',
            code: 'UNEXPECTED_INPUT_OUTCOME',
            target: outcome.id,
            message: `inputOutcomes includes unexpected ${outcome.inputType} "${outcome.id}" not in plan ${runId}.`,
            nextAction: 'Include outcomes only for repos and docs selected in this run.'
          });
          continue;
        }

        if (seenInputs.has(key)) {
          diagnostics.push({
            severity: 'error',
            code: 'DUPLICATE_INPUT_OUTCOME',
            target: outcome.id,
            message: `inputOutcomes contains duplicate entries for ${outcome.inputType} "${outcome.id}".`,
            nextAction: `Keep exactly one inputOutcomes entry for "${outcome.id}".`
          });
          continue;
        }
        seenInputs.add(key);

        if (outcome.status !== 'blocked') {
          if (outcome.evidence.length === 0) {
            diagnostics.push({
              severity: 'error',
              code: 'MISSING_OUTCOME_EVIDENCE',
              target: outcome.id,
              message: `inputOutcomes entry for ${outcome.inputType} "${outcome.id}" (${outcome.status}) requires at least one evidence reference.`,
              nextAction: `Add relevant evidence for "${outcome.id}".`
            });
          } else {
            const hasRelevant =
              outcome.inputType === 'repo'
                ? outcome.evidence.some((ev) => (ev.kind === 'commit' || ev.kind === 'file') && ev.repo === outcome.id)
                : outcome.evidence.some((ev) => ev.kind === 'doc' && ev.path === outcome.id);
            if (!hasRelevant) {
              diagnostics.push({
                severity: 'error',
                code: 'IRRELEVANT_OUTCOME_EVIDENCE',
                target: outcome.id,
                message: `inputOutcomes entry for ${outcome.inputType} "${outcome.id}" has no evidence referencing "${outcome.id}".`,
                nextAction: `Add ${outcome.inputType === 'repo' ? 'commit/file' : 'doc'} evidence for "${outcome.id}".`
              });
            }
          }
        }
      }

      for (const [key, expected] of expectedInputs.entries()) {
        if (!seenInputs.has(key)) {
          diagnostics.push({
            severity: 'error',
            code: 'MISSING_INPUT_OUTCOME',
            target: expected.id,
            message: `inputOutcomes is missing an entry for ${expected.inputType} "${expected.id}".`,
            nextAction: `Add an inputOutcomes entry for ${expected.inputType} "${expected.id}".`
          });
        }
      }

      // Evidence verification & normalization
      const evidenceRes = normalizeBriefEvidence(workspaceRoot, plan, parsed);
      diagnostics.push(...evidenceRes.diagnostics);
      const normalizedBrief = evidenceRes.brief;
      brief = normalizedBrief;

      // Model diff & lint
      const startingModelFull = path.join(workspaceRoot, plan.startingModelPath);
      if (stagedModelRaw && fs.existsSync(startingModelFull)) {
        const startingRawBuf = fs.readFileSync(startingModelFull);
        if (sha256String(startingRawBuf) === plan.hashes.startingModelHash) {
          const startingModel = JSON.parse(startingRawBuf.toString('utf-8')) as ReturnType<typeof loadExportedModel>;
          const stagedModel = JSON.parse(stagedModelRaw.toString('utf-8')) as ReturnType<typeof loadExportedModel>;
          diagnostics.push(
            ...lintModelAndBrief(
              plan,
              normalizedBrief,
              startingModel,
              stagedModel,
              (ref) => resolveAndVerifyEvidenceRef(workspaceRoot, plan, ref).diagnostic ?? null
            )
          );
        }
      }
    } catch (err) {
      const detail =
        err instanceof ZodError
          ? err.errors.map((e) => `${e.path.join('.') || 'root'}: ${e.message}`).join('; ')
          : err instanceof Error
            ? err.message
            : String(err);
      diagnostics.push({
        severity: 'error',
        code: 'INVALID_DRAFT_REPORT',
        target: plan.draftReportPath,
        message: `Draft report failed schema validation: ${detail}`,
        nextAction: `Fix draft-report.json to match ChangeBriefSchema (run "c4ad sync template ${runId}" for a starter skeleton).`
      });
    }
  }

  // Deduplicate repeated checkout availability diagnostics for the same repo across freshness + evidence checks.
  const seenCheckoutKeys = new Set<string>();
  const dedupedDiagnostics = diagnostics.filter((d) => {
    if (!CHECKOUT_DIAGNOSTIC_CODES.has(d.code)) return true;
    const key = `${d.code}:${d.target ?? ''}`;
    if (seenCheckoutKeys.has(key)) return false;
    seenCheckoutKeys.add(key);
    return true;
  });

  const hasErrors = dedupedDiagnostics.some((d) => d.severity === 'error');
  const exitCode = classifyCheckExitCode(!hasErrors, dedupedDiagnostics);
  const now = new Date().toISOString();

  const nextState: RunState = hasErrors
    ? {
        ...state,
        status: 'planned',
        updatedAt: now,
        checkedAt: null,
        hashes: null,
        diagnostics: dedupedDiagnostics
      }
    : {
        ...state,
        status: 'checked',
        updatedAt: now,
        checkedAt: now,
        hashes: {
          planHash,
          startingModelHash: plan.hashes.startingModelHash,
          modelHash: modelHashBefore,
          reportHash: draftHash,
          stagedExportHash: stagedModelHash
        },
        diagnostics: dedupedDiagnostics
      };

  atomicWriteJson(getRunStatePath(workspaceRoot, runId), nextState);

  return {
    ok: !hasErrors,
    exitCode,
    state: nextState,
    diagnostics: dedupedDiagnostics,
    brief: hasErrors ? undefined : brief
  };
}

function acquireFinishLock(lockPath: string): void {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    const fd = fs.openSync(lockPath, 'wx');
    fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
    fs.closeSync(fd);
  } catch (err: unknown) {
    const code = (err as { code?: string }).code;
    if (code === 'EEXIST') {
      throw new ArchdiffError(
        'FINISH_LOCKED',
        'Another sync finish operation is currently in progress (.archdiff/finish.lock exists).',
        EXIT_CODES.BLOCKED_OR_STALE,
        'Wait for the other process to complete or remove stale .archdiff/finish.lock if no process is running.'
      );
    }
    throw err;
  }
}

function releaseFinishLock(lockPath: string): void {
  if (fs.existsSync(lockPath)) {
    fs.rmSync(lockPath, { force: true });
  }
}

// A clean clone can rebuild the checked export. Never race a concurrent finish
// or let an export for an older tracking snapshot replace a newer cache.
export function restorePublishedModelCache(workspaceRoot: string, runId: string, rawJson: string): void {
  const paths = workspacePaths(workspaceRoot);
  try {
    acquireFinishLock(paths.finishLock);
  } catch (err) {
    if (err instanceof ArchdiffError && err.code === 'FINISH_LOCKED') return;
    throw err;
  }
  try {
    const latest = readTracking(workspaceRoot).runs.at(-1);
    if (latest?.runId !== runId) return;
    const meta = publishedModelMeta(workspaceRoot, latest);
    if (meta && meta.exportSha256 === sha256String(rawJson)) {
      writePublishedModelCache(workspaceRoot, rawJson, meta);
    }
  } finally {
    releaseFinishLock(paths.finishLock);
  }
}

export function finishSync(
  workspaceRoot: string,
  runId: string
): {
  runId: string;
  alreadyFinished: boolean;
  reportPath: string;
  brief: ChangeBrief;
} {
  const paths = workspacePaths(workspaceRoot);
  acquireFinishLock(paths.finishLock);
  try {
    const tracking = readTracking(workspaceRoot);
    const trackedRun = tracking.runs.find((r) => r.runId === runId);

    // 1. Consult tracked history first as the authoritative success marker
    if (trackedRun) {
      const publishedFull = path.join(workspaceRoot, trackedRun.reportPath);
      if (!fs.existsSync(publishedFull)) {
        throw new ArchdiffError(
          'PUBLISHED_REPORT_MISSING',
          `Run ${runId} is marked finished in tracking.json, but ${trackedRun.reportPath} is missing.`,
          EXIT_CODES.INTERNAL_ERROR
        );
      }
      let brief: ChangeBrief;
      try {
        brief = ChangeBriefSchema.parse(JSON.parse(fs.readFileSync(publishedFull, 'utf-8')));
      } catch (err) {
        throw new ArchdiffError(
          'PUBLISHED_REPORT_INVALID',
          `Published report ${trackedRun.reportPath} is invalid: ${err instanceof Error ? err.message : String(err)}`,
          EXIT_CODES.INTERNAL_ERROR
        );
      }
      if (brief.runId !== runId) {
        throw new ArchdiffError(
          'PUBLISHED_REPORT_INVALID',
          `Published report ${trackedRun.reportPath} has mismatched runId "${brief.runId}".`,
          EXIT_CODES.INTERNAL_ERROR
        );
      }

      // Repair local state.json and model cache if interrupted after tracking replacement
      const statePath = getRunStatePath(workspaceRoot, runId);
      if (fs.existsSync(statePath)) {
        const localStateObj = readRunState(workspaceRoot, runId);
        if (localStateObj.status !== 'finished') {
          atomicWriteJson(statePath, {
            ...localStateObj,
            status: 'finished',
            updatedAt: trackedRun.finishedAt,
            finishedAt: trackedRun.finishedAt
          });
        }
      }
      const stagedFull = path.join(getRunDir(workspaceRoot, runId), 'staged-model.json');
      if (tracking.runs.at(-1) === trackedRun && !fs.existsSync(paths.modelCache) && fs.existsSync(stagedFull)) {
        const meta = publishedModelMeta(workspaceRoot, trackedRun);
        const stagedText = fs.readFileSync(stagedFull, 'utf-8');
        if (meta && sha256String(stagedText) === meta.exportSha256) {
          writePublishedModelCache(workspaceRoot, stagedText, meta);
        }
      }

      return {
        runId,
        alreadyFinished: true,
        reportPath: trackedRun.reportPath,
        brief
      };
    }

    const { plan, sha256: planHash } = readRunPlanWithHash(workspaceRoot, runId);
    const state = readRunState(workspaceRoot, runId);
    const publishedRel = `reports/${runId}.json`;
    const publishedFull = path.join(workspaceRoot, publishedRel);

    if (state.status !== 'checked' || !state.hashes || !state.hashes.planHash || !state.hashes.startingModelHash) {
      throw new ArchdiffError(
        'RUN_NOT_CHECKED',
        `Run ${runId} has not passed "c4ad sync check ${runId}" yet (status: ${state.status}).`,
        EXIT_CODES.BLOCKED_OR_STALE,
        `Run "c4ad sync check ${runId}" first.`
      );
    }

    // Re-verify plan freshness & exact checked hashes
    const freshness = verifyPlanFreshness(workspaceRoot, plan);
    if (freshness.length > 0) {
      const errorCode = freshness.every((d) => d.code === 'REPO_CHECKOUT_INACCESSIBLE')
        ? 'REPO_CHECKOUT_INACCESSIBLE'
        : freshness.every((d) => CHECKOUT_DIAGNOSTIC_CODES.has(d.code))
          ? 'MISSING_REPO_CHECKOUT'
          : 'RUN_STALE';
      const uniqueActions = [...new Set(freshness.map((d) => d.nextAction).filter((a): a is string => Boolean(a)))];
      const nextAction =
        uniqueActions.length > 0 ? uniqueActions.join(' ') : 'Re-plan with "c4ad sync plan".';
      throw new ArchdiffError(
        errorCode,
        `Run ${runId} cannot be finished: ${freshness.map((d) => d.message).join('; ')}`,
        EXIT_CODES.BLOCKED_OR_STALE,
        nextAction
      );
    }

    const draftFull = path.join(workspaceRoot, plan.draftReportPath);
    const stagedFull = path.join(getRunDir(workspaceRoot, runId), 'staged-model.json');
    const startingFull = path.join(workspaceRoot, plan.startingModelPath);
    if (!fs.existsSync(draftFull) || !fs.existsSync(stagedFull) || !fs.existsSync(startingFull)) {
      throw new ArchdiffError(
        'CHECKED_ARTIFACTS_MISSING',
        'Checked draft report, starting model, or staged export is missing.',
        EXIT_CODES.BLOCKED_OR_STALE,
        `Re-run "c4ad sync check ${runId}".`
      );
    }

    const draftRawBuf = fs.readFileSync(draftFull);
    const stagedRawBuf = fs.readFileSync(stagedFull);
    const startingRawBuf = fs.readFileSync(startingFull);

    const curModelHash = computeModelDirHash(paths.modelDir);
    const curReportHash = sha256String(draftRawBuf);
    const curStagedHash = sha256String(stagedRawBuf);
    const curStartingHash = sha256String(startingRawBuf);

    if (
      planHash !== state.hashes.planHash ||
      plan.hashes.startingModelHash !== state.hashes.startingModelHash ||
      curStartingHash !== state.hashes.startingModelHash ||
      curModelHash !== state.hashes.modelHash ||
      curReportHash !== state.hashes.reportHash ||
      curStagedHash !== state.hashes.stagedExportHash
    ) {
      throw new ArchdiffError(
        'EDITED_AFTER_CHECK',
        `Plan, model, or draft report changed after "c4ad sync check ${runId}".`,
        EXIT_CODES.BLOCKED_OR_STALE,
        `Re-run "c4ad sync check ${runId}" before finishing.`
      );
    }

    const parsedBrief = ChangeBriefSchema.parse(JSON.parse(draftRawBuf.toString('utf-8')));
    const evidenceRes = normalizeBriefEvidence(workspaceRoot, plan, parsedBrief);
    if (evidenceRes.diagnostics.length > 0) {
      throw new ArchdiffError(
        'EDITED_AFTER_CHECK',
        `Brief evidence is no longer valid: ${evidenceRes.diagnostics.map((d) => d.message).join('; ')}`,
        EXIT_CODES.BLOCKED_OR_STALE,
        `Re-run "c4ad sync check ${runId}" before finishing.`
      );
    }
    const brief = evidenceRes.brief;
    const now = new Date().toISOString();

    // 1. Publish brief by runId
    atomicWriteJson(publishedFull, brief);

    // 2. A fresh clone may have only the rebuilt cache and no staged export.
    // Keep one verified fallback until tracking advances, including on retries.
    const previous = tracking.runs.at(-1);
    const previousMeta = previous && publishedModelMeta(workspaceRoot, previous);
    if (previousMeta && previousMeta.exportSha256 !== curStagedHash && fs.existsSync(paths.modelCache)
        && sha256File(paths.modelCache) === previousMeta.exportSha256) {
      fs.copyFileSync(paths.modelCache, paths.previousModelCache);
    }
    writePublishedModelCache(workspaceRoot, stagedRawBuf.toString('utf-8'), {
      runId,
      modelDirHash: curModelHash,
      exportSha256: curStagedHash
    });

    // 3. Atomically replace tracking.json LAST as the success marker
    const repoRanges: Record<string, { fromSha: string | null; toSha: string }> = {};
    for (const r of plan.repos) {
      tracking.repos[r.alias] = {
        ...tracking.repos[r.alias],
        lastSyncedSha: r.toSha,
        lastSyncedAt: now,
        lastSyncedRef: r.configuredRef
      };
      repoRanges[r.alias] = { fromSha: r.fromSha, toSha: r.toSha };
    }

    for (const d of plan.docs) {
      if (d.status === 'removed') {
        delete tracking.docs[d.path];
      } else if (d.sha256) {
        tracking.docs[d.path] = {
          sha256: d.sha256,
          lastSyncedAt: now
        };
      }
    }

    const dedupedRuns = tracking.runs.filter((r) => r.runId !== runId);
    dedupedRuns.push({
      runId,
      finishedAt: now,
      kind: plan.kind,
      headline: brief.headline,
      reportPath: publishedRel,
      modelDirHash: curModelHash,
      exportSha256: curStagedHash,
      repoRanges,
      docPaths: plan.docs.map((d) => d.path)
    });

    tracking.runs = dedupedRuns;
    tracking.updatedAt = now;
    writeTracking(workspaceRoot, tracking);

    // 4. Mark run state finished
    atomicWriteJson(getRunStatePath(workspaceRoot, runId), {
      ...state,
      status: 'finished',
      updatedAt: now,
      finishedAt: now
    });

    return {
      runId,
      alreadyFinished: false,
      reportPath: publishedRel,
      brief
    };
  } finally {
    releaseFinishLock(paths.finishLock);
  }
}

export function listReports(workspaceRoot: string, tracking = readTracking(workspaceRoot)): ChangeBrief[] {
  const reports: ChangeBrief[] = [];
  for (const entry of [...tracking.runs].reverse()) {
    const reportFull = path.join(workspaceRoot, entry.reportPath);
    if (!fs.existsSync(reportFull)) continue;
    try {
      const brief = ChangeBriefSchema.parse(JSON.parse(fs.readFileSync(reportFull, 'utf-8')));
      if (brief.runId === entry.runId) {
        reports.push(brief);
      }
    } catch {
      // Skip malformed report files
    }
  }
  return reports;
}

export function listAllRuns(workspaceRoot: string): Array<{ plan: RunPlan; state: RunState }> {
  return listRunIds(workspaceRoot)
    .reverse()
    .map((id) => ({
      plan: readRunPlan(workspaceRoot, id),
      state: readRunState(workspaceRoot, id)
    }));
}
