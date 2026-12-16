import fs from 'node:fs';
import path from 'node:path';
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
  type PlannedDocInput,
  type PlannedRepoInput,
  type RepoStatusSummary,
  type RunPlan,
  type RunState,
  type WorkspaceStatus
} from '../schemas/index.js';
import { scanDocs, snapshotDocToRun } from './docs.js';
import { ArchdiffError } from './errors.js';
import {
  gitObjectExists,
  listTreeAtSha,
  probeRepo,
  readDiffPatch,
  readFileAtSha,
  verifyGitRoot
} from './git.js';
import { ensureModelCache, exportModelJson, resolveLikec4Bin, validateModel } from './likec4.js';
import { mapFilesWithRules } from './mapping.js';
import { lintModelAndBrief, loadExportedModel } from './model-diff.js';
import {
  atomicWriteJson,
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

function getRunDir(workspaceRoot: string, runId: string): string {
  return path.join(workspacePaths(workspaceRoot).runsDir, runId);
}

function getRunPlanPath(workspaceRoot: string, runId: string): string {
  return path.join(getRunDir(workspaceRoot, runId), 'plan.json');
}

function getRunStatePath(workspaceRoot: string, runId: string): string {
  return path.join(getRunDir(workspaceRoot, runId), 'state.json');
}

export function readRunPlan(workspaceRoot: string, runId: string): RunPlan {
  const planPath = getRunPlanPath(workspaceRoot, runId);
  if (!fs.existsSync(planPath)) {
    throw new ArchdiffError(
      'RUN_NOT_FOUND',
      `Run "${runId}" does not exist in this workspace.`,
      EXIT_CODES.INVALID_INPUT,
      'Run "c4ad status" or "c4ad sync plan" to see available runs.'
    );
  }
  return RunPlanSchema.parse(JSON.parse(fs.readFileSync(planPath, 'utf-8')));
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

function computeModelDirHash(modelDir: string): string {
  if (!fs.existsSync(modelDir)) return '';
  const files = fs
    .readdirSync(modelDir)
    .filter((f) => f.endsWith('.c4'))
    .sort();
  const parts = files.map((f) => `${f}:${sha256File(path.join(modelDir, f))}`);
  return sha256String(parts.join('\n'));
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

export function getWorkspaceStatus(workspaceRoot: string): WorkspaceStatus {
  const config = readConfig(workspaceRoot);
  const localState = readLocalState(workspaceRoot);
  const tracking = readTracking(workspaceRoot);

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

    const probe = probeRepo(localLink.localPath, repoCfg.ref, lastSyncedSha);
    const mapped = mapFilesWithRules(probe.changedFiles, repoCfg.componentRules);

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

  const runIds = listRunIds(workspaceRoot);
  let activeRun: WorkspaceStatus['activeRun'] = null;
  for (let i = runIds.length - 1; i >= 0; i--) {
    const id = runIds[i];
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
    workspaceRoot,
    config,
    tracking,
    repos,
    docs,
    activeRun,
    hasPendingChanges
  };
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
    const cache = ensureModelCache(workspaceRoot);
    checks.push({
      name: 'likec4-export',
      ok: cache.ok,
      detail: cache.ok ? 'Exported JSON model cache successfully' : cache.error ?? 'Export failed',
      nextAction: cache.ok ? undefined : 'Fix LikeC4 export issues in model/*.c4.'
    });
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
  options: { repos?: string[]; docsOnly?: boolean } = {}
): PlanSyncResult {
  const status = getWorkspaceStatus(workspaceRoot);
  const config = status.config;
  const tracking = status.tracking;
  const localState = readLocalState(workspaceRoot);
  const paths = workspacePaths(workspaceRoot);

  const explicitRepos = options.repos?.map((r) => AliasSchema.parse(r.trim())) ?? [];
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
    if (options.docsOnly) {
      selectedDocSummaries = status.docs.filter((d) => d.status !== 'unchanged');
    } else {
      selectedDocSummaries = status.docs.filter(
        (d) =>
          d.status !== 'unchanged' &&
          (d.repos.length === 0 || d.repos.some((r) => explicitRepos.includes(r)))
      );
    }
  } else {
    selectedRepoSummaries = status.repos.filter(
      (r) =>
        r.state === 'bootstrap' ||
        r.state === 'forward-diff' ||
        r.state === 'unlinked' ||
        r.state.startsWith('blocked-')
    );
    selectedDocSummaries = status.docs.filter((d) => d.status !== 'unchanged');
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
    const probe = probeRepo(localPath, repoCfg.ref, lastSyncedSha);
    const mapped = mapFilesWithRules(probe.changedFiles, repoCfg.componentRules);

    return {
      alias: r.alias,
      mode: probe.state === 'bootstrap' ? 'bootstrap' : 'forward-diff',
      configuredRef: repoCfg.ref,
      branch: probe.branch ?? 'HEAD',
      fromSha: lastSyncedSha,
      toSha: probe.targetSha!,
      localHeadSha: probe.localHeadSha!,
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
  plan: RunPlan;
  state: RunState;
  draftReportExists: boolean;
  publishedReportPath: string | null;
  nextAction: string;
} {
  const plan = readRunPlan(workspaceRoot, runId);
  const state = readRunState(workspaceRoot, runId);
  const draftFull = path.join(workspaceRoot, plan.draftReportPath);
  const publishedRel = `reports/${runId}.json`;
  const publishedFull = path.join(workspaceRoot, publishedRel);

  let nextAction = '';
  if (state.status === 'planned') {
    nextAction = `Inspect evidence, update model/*.c4, write ${plan.draftReportPath}, then run "c4ad sync check ${runId}".`;
  } else if (state.status === 'checked') {
    nextAction = `Run "c4ad sync finish ${runId}" to publish the brief and advance checkpoints.`;
  } else {
    nextAction = `Run ${runId} is finished. View ${publishedRel} or open "c4ad ui".`;
  }

  return {
    plan,
    state,
    draftReportExists: fs.existsSync(draftFull),
    publishedReportPath: fs.existsSync(publishedFull) ? publishedRel : null,
    nextAction
  };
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
  if (!repoPath || !fs.existsSync(repoPath)) {
    throw new ArchdiffError(
      'REPO_PATH_NOT_FOUND',
      `Local checkout for "${repoPlan.alias}" is not linked or missing.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      `Relink with "c4ad repo relink ${repoPlan.alias} <path>".`
    );
  }

  let filterPaths = options.paths ?? [];
  if (options.component) {
    const componentFiles = repoPlan.changedFiles
      .filter((f) => f.components.includes(options.component!))
      .map((f) => f.path);
    filterPaths = [...filterPaths, ...componentFiles];
  }

  if (!options.patch || repoPlan.mode === 'bootstrap') {
    return {
      runId,
      alias: repoPlan.alias,
      mode: repoPlan.mode,
      fromSha: repoPlan.fromSha,
      toSha: repoPlan.toSha,
      commits: repoPlan.commits,
      changedFiles:
        filterPaths.length > 0
          ? repoPlan.changedFiles.filter((f) => filterPaths.some((p) => f.path.startsWith(p)))
          : repoPlan.changedFiles,
      unmappedFiles: repoPlan.unmappedFiles,
      diffStat: repoPlan.diffStat
    };
  }

  if (!repoPlan.fromSha || !gitObjectExists(repoPath, `${repoPlan.fromSha}^{commit}`) || !gitObjectExists(repoPath, `${repoPlan.toSha}^{commit}`)) {
    throw new ArchdiffError(
      'PINNED_OBJECTS_UNAVAILABLE',
      `Pinned commits for "${repoPlan.alias}" are no longer available in ${repoPath}.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      'Restore Git history or re-plan the sync.'
    );
  }

  const patchResult = readDiffPatch(repoPath, repoPlan.fromSha, repoPlan.toSha, {
    paths: filterPaths.length > 0 ? filterPaths : undefined,
    offset: options.offset,
    maxLines: options.maxLines,
    maxBytes: options.maxBytes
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
    doc?: string;
    startLine?: number;
    maxLines?: number;
    maxBytes?: number;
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
    const content = fs.readFileSync(path.join(workspaceRoot, docPlan.snapshotPath), 'utf-8');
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
  if (!repoPath || !fs.existsSync(repoPath)) {
    throw new ArchdiffError(
      'REPO_PATH_NOT_FOUND',
      `Local checkout for "${repoPlan.alias}" is missing.`,
      EXIT_CODES.BLOCKED_OR_STALE,
      `Relink with "c4ad repo relink ${repoPlan.alias} <path>".`
    );
  }

  if (!gitObjectExists(repoPath, `${repoPlan.toSha}^{commit}`)) {
    throw new ArchdiffError(
      'PINNED_OBJECT_MISSING',
      `Pinned commit ${repoPlan.toSha.slice(0, 9)} is missing in ${repoPath}.`,
      EXIT_CODES.BLOCKED_OR_STALE
    );
  }

  if (options.tree || !options.path) {
    const entries = listTreeAtSha(repoPath, repoPlan.toSha, options.path);
    return {
      runId,
      alias: repoPlan.alias,
      sha: repoPlan.toSha,
      subPath: options.path ?? '',
      totalEntries: entries.length,
      entries: entries.slice(0, 500),
      truncated: entries.length > 500
    };
  }

  return {
    runId,
    alias: repoPlan.alias,
    ...readFileAtSha(repoPath, repoPlan.toSha, options.path, {
      startLine: options.startLine,
      maxLines: options.maxLines,
      maxBytes: options.maxBytes
    })
  };
}

function verifyPlanFreshness(workspaceRoot: string, plan: RunPlan): CheckDiagnostic[] {
  const diagnostics: CheckDiagnostic[] = [];
  const paths = workspacePaths(workspaceRoot);
  const localState = readLocalState(workspaceRoot);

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
    }
  }

  for (const repo of plan.repos) {
    const localPath = localState.repos[repo.alias]?.localPath;
    if (!localPath || !fs.existsSync(localPath)) {
      diagnostics.push({
        severity: 'error',
        code: 'MISSING_REPO_CHECKOUT',
        target: repo.alias,
        message: `Local checkout for "${repo.alias}" is missing.`,
        nextAction: `Relink with "c4ad repo relink ${repo.alias} <path>".`
      });
      continue;
    }
    if (!gitObjectExists(localPath, `${repo.toSha}^{commit}`)) {
      diagnostics.push({
        severity: 'error',
        code: 'PINNED_COMMIT_MISSING',
        target: repo.alias,
        message: `Pinned commit ${repo.toSha.slice(0, 9)} is no longer available in ${repo.alias}.`,
        nextAction: 'Restore history or re-plan with "c4ad sync plan".'
      });
    }
    if (repo.fromSha && !gitObjectExists(localPath, `${repo.fromSha}^{commit}`)) {
      diagnostics.push({
        severity: 'error',
        code: 'PINNED_BASE_MISSING',
        target: repo.alias,
        message: `Pinned base commit ${repo.fromSha.slice(0, 9)} is no longer available in ${repo.alias}.`,
        nextAction: 'Restore history or re-plan with "c4ad sync plan".'
      });
    }
  }

  return diagnostics;
}

function verifyEvidenceRef(
  workspaceRoot: string,
  plan: RunPlan,
  ref: EvidenceRef
): CheckDiagnostic | null {
  const localState = readLocalState(workspaceRoot);
  if (ref.kind === 'commit') {
    const repo = plan.repos.find((r) => r.alias === ref.repo);
    if (!repo) {
      return {
        severity: 'error',
        code: 'EVIDENCE_REPO_NOT_IN_PLAN',
        target: ref.repo,
        message: `Commit evidence references repo "${ref.repo}" which was not in plan ${plan.runId}.`,
        nextAction: 'Only cite repos selected in this run.'
      };
    }
    const localPath = localState.repos[repo.alias]?.localPath;
    if (!localPath || !gitObjectExists(localPath, `${ref.sha}^{commit}`)) {
      return {
        severity: 'error',
        code: 'EVIDENCE_COMMIT_NOT_FOUND',
        target: `${ref.repo}@${ref.sha}`,
        message: `Commit evidence "${ref.repo}@${ref.sha}" does not exist in local Git history.`,
        nextAction: 'Use a valid commit SHA from the planned range.'
      };
    }
    return null;
  }

  if (ref.kind === 'file') {
    const repo = plan.repos.find((r) => r.alias === ref.repo);
    if (!repo) {
      return {
        severity: 'error',
        code: 'EVIDENCE_REPO_NOT_IN_PLAN',
        target: ref.repo,
        message: `File evidence references repo "${ref.repo}" which was not in plan ${plan.runId}.`,
        nextAction: 'Only cite repos selected in this run.'
      };
    }
    const localPath = localState.repos[repo.alias]?.localPath;
    if (!localPath || !gitObjectExists(localPath, `${ref.sha}:${ref.path}`)) {
      return {
        severity: 'error',
        code: 'EVIDENCE_FILE_NOT_FOUND',
        target: `${ref.repo}@${ref.sha}:${ref.path}`,
        message: `File evidence "${ref.repo}@${ref.sha}:${ref.path}" does not exist at that commit.`,
        nextAction: 'Use a valid file path and commit SHA.'
      };
    }
    return null;
  }

  // doc evidence
  const doc = plan.docs.find((d) => d.path === ref.path);
  if (!doc) {
    return {
      severity: 'error',
      code: 'EVIDENCE_DOC_NOT_IN_PLAN',
      target: ref.path,
      message: `Document evidence "${ref.path}" is not part of plan ${plan.runId}.`,
      nextAction: 'Only cite documents selected in this run.'
    };
  }
  const expected = doc.sha256 ?? doc.previousSha256;
  if (expected && !expected.startsWith(ref.sha256)) {
    return {
      severity: 'error',
      code: 'EVIDENCE_DOC_HASH_MISMATCH',
      target: ref.path,
      message: `Document evidence hash "${ref.sha256}" does not match planned hash "${expected.slice(0, 12)}".`,
      nextAction: 'Use the exact SHA-256 from c4ad sync show.'
    };
  }
  return null;
}

export function checkSync(
  workspaceRoot: string,
  runId: string
): {
  ok: boolean;
  state: RunState;
  diagnostics: CheckDiagnostic[];
  brief?: ChangeBrief;
} {
  const plan = readRunPlan(workspaceRoot, runId);
  const state = readRunState(workspaceRoot, runId);
  if (state.status === 'finished') {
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

  // 2. Validate & export staged model
  const stagedModelFull = path.join(getRunDir(workspaceRoot, runId), 'staged-model.json');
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
    }
  }

  // 3. Validate draft report
  const draftFull = path.join(workspaceRoot, plan.draftReportPath);
  let brief: ChangeBrief | undefined;
  if (!fs.existsSync(draftFull)) {
    diagnostics.push({
      severity: 'error',
      code: 'DRAFT_REPORT_MISSING',
      target: plan.draftReportPath,
      message: `Draft report not found at ${plan.draftReportPath}.`,
      nextAction: `Write a valid ChangeBrief JSON file to ${plan.draftReportPath}.`
    });
  } else {
    const rawText = fs.readFileSync(draftFull, 'utf-8');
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
      brief = parsed;

      if (parsed.runId !== runId) {
        diagnostics.push({
          severity: 'error',
          code: 'RUN_ID_MISMATCH',
          message: `Draft report runId "${parsed.runId}" does not match "${runId}".`,
          nextAction: `Set runId to "${runId}".`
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

      // Coverage for every selected repo and doc
      for (const repo of plan.repos) {
        const outcome = parsed.inputOutcomes.find(
          (o) => o.inputType === 'repo' && o.id === repo.alias
        );
        if (!outcome) {
          diagnostics.push({
            severity: 'error',
            code: 'MISSING_INPUT_OUTCOME',
            target: repo.alias,
            message: `inputOutcomes is missing an entry for repo "${repo.alias}".`,
            nextAction: `Add an inputOutcomes entry for repo "${repo.alias}".`
          });
        } else if (outcome.status === 'blocked') {
          diagnostics.push({
            severity: 'error',
            code: 'INPUT_OUTCOME_BLOCKED',
            target: repo.alias,
            message: `Repo "${repo.alias}" outcome is marked blocked: ${outcome.reason}`,
            nextAction: 'Resolve the blocker before finishing.'
          });
        }
      }

      for (const doc of plan.docs) {
        const outcome = parsed.inputOutcomes.find(
          (o) => o.inputType === 'doc' && o.id === doc.path
        );
        if (!outcome) {
          diagnostics.push({
            severity: 'error',
            code: 'MISSING_INPUT_OUTCOME',
            target: doc.path,
            message: `inputOutcomes is missing an entry for doc "${doc.path}".`,
            nextAction: `Add an inputOutcomes entry for doc "${doc.path}".`
          });
        } else if (outcome.status === 'blocked') {
          diagnostics.push({
            severity: 'error',
            code: 'INPUT_OUTCOME_BLOCKED',
            target: doc.path,
            message: `Doc "${doc.path}" outcome is marked blocked: ${outcome.reason}`,
            nextAction: 'Resolve the blocker before finishing.'
          });
        }
      }

      // Evidence verification
      for (const outcome of parsed.inputOutcomes) {
        for (const ev of outcome.evidence) {
          const diag = verifyEvidenceRef(workspaceRoot, plan, ev);
          if (diag) diagnostics.push(diag);
        }
      }
      for (const finding of parsed.findings) {
        for (const ev of finding.evidence) {
          const diag = verifyEvidenceRef(workspaceRoot, plan, ev);
          if (diag) diagnostics.push(diag);
        }
      }

      // Model diff & lint
      if (fs.existsSync(stagedModelFull)) {
        const startingModel = loadExportedModel(path.join(workspaceRoot, plan.startingModelPath));
        const stagedModel = loadExportedModel(stagedModelFull);
        diagnostics.push(...lintModelAndBrief(plan, parsed, startingModel, stagedModel));
      }
    } catch (err) {
      diagnostics.push({
        severity: 'error',
        code: 'INVALID_DRAFT_REPORT',
        target: plan.draftReportPath,
        message: `Draft report failed schema validation: ${err instanceof Error ? err.message : String(err)}`,
        nextAction: 'Fix draft-report.json to match ChangeBriefSchema.'
      });
    }
  }

  const hasErrors = diagnostics.some((d) => d.severity === 'error');
  const now = new Date().toISOString();

  const nextState: RunState = hasErrors
    ? {
        ...state,
        status: 'planned',
        updatedAt: now,
        checkedAt: null,
        hashes: null,
        diagnostics
      }
    : {
        ...state,
        status: 'checked',
        updatedAt: now,
        checkedAt: now,
        hashes: {
          modelHash: computeModelDirHash(paths.modelDir),
          reportHash: sha256File(draftFull),
          stagedExportHash: sha256File(stagedModelFull)
        },
        diagnostics
      };

  atomicWriteJson(getRunStatePath(workspaceRoot, runId), nextState);

  return {
    ok: !hasErrors,
    state: nextState,
    diagnostics,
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

export function finishSync(
  workspaceRoot: string,
  runId: string
): {
  runId: string;
  alreadyFinished: boolean;
  reportPath: string;
  brief: ChangeBrief;
} {
  const plan = readRunPlan(workspaceRoot, runId);
  const state = readRunState(workspaceRoot, runId);
  const paths = workspacePaths(workspaceRoot);
  const publishedRel = `reports/${runId}.json`;
  const publishedFull = path.join(workspaceRoot, publishedRel);

  // Idempotent retry if already finished
  if (state.status === 'finished') {
    if (!fs.existsSync(publishedFull)) {
      throw new ArchdiffError(
        'PUBLISHED_REPORT_MISSING',
        `Run ${runId} is marked finished, but ${publishedRel} is missing.`,
        EXIT_CODES.INTERNAL_ERROR
      );
    }
    const brief = ChangeBriefSchema.parse(JSON.parse(fs.readFileSync(publishedFull, 'utf-8')));
    return {
      runId,
      alreadyFinished: true,
      reportPath: publishedRel,
      brief
    };
  }

  if (state.status !== 'checked' || !state.hashes) {
    throw new ArchdiffError(
      'RUN_NOT_CHECKED',
      `Run ${runId} has not passed "c4ad sync check ${runId}" yet (status: ${state.status}).`,
      EXIT_CODES.BLOCKED_OR_STALE,
      `Run "c4ad sync check ${runId}" first.`
    );
  }

  acquireFinishLock(paths.finishLock);
  try {
    // Re-verify plan freshness & exact checked hashes
    const freshness = verifyPlanFreshness(workspaceRoot, plan);
    if (freshness.length > 0) {
      throw new ArchdiffError(
        'RUN_STALE',
        `Run ${runId} became stale since planning: ${freshness.map((d) => d.message).join('; ')}`,
        EXIT_CODES.BLOCKED_OR_STALE,
        'Re-plan with "c4ad sync plan".'
      );
    }

    const draftFull = path.join(workspaceRoot, plan.draftReportPath);
    const stagedFull = path.join(getRunDir(workspaceRoot, runId), 'staged-model.json');
    if (!fs.existsSync(draftFull) || !fs.existsSync(stagedFull)) {
      throw new ArchdiffError(
        'CHECKED_ARTIFACTS_MISSING',
        'Checked draft report or staged export is missing.',
        EXIT_CODES.BLOCKED_OR_STALE,
        `Re-run "c4ad sync check ${runId}".`
      );
    }

    const curModelHash = computeModelDirHash(paths.modelDir);
    const curReportHash = sha256File(draftFull);
    const curStagedHash = sha256File(stagedFull);

    if (
      curModelHash !== state.hashes.modelHash ||
      curReportHash !== state.hashes.reportHash ||
      curStagedHash !== state.hashes.stagedExportHash
    ) {
      throw new ArchdiffError(
        'EDITED_AFTER_CHECK',
        `Model or draft report changed after "c4ad sync check ${runId}".`,
        EXIT_CODES.BLOCKED_OR_STALE,
        `Re-run "c4ad sync check ${runId}" before finishing.`
      );
    }

    const brief = ChangeBriefSchema.parse(JSON.parse(fs.readFileSync(draftFull, 'utf-8')));
    const now = new Date().toISOString();

    // 1. Publish brief by runId
    atomicWriteJson(publishedFull, brief);

    // 2. Update local model cache
    fs.mkdirSync(paths.localDir, { recursive: true });
    fs.copyFileSync(stagedFull, paths.modelCache);

    // 3. Atomically replace tracking.json LAST as the success marker
    const tracking = readTracking(workspaceRoot);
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

export function listReports(workspaceRoot: string): ChangeBrief[] {
  const reportsDir = workspacePaths(workspaceRoot).reportsDir;
  if (!fs.existsSync(reportsDir)) return [];
  const files = fs
    .readdirSync(reportsDir)
    .filter((f) => /^R\d+\.json$/.test(f))
    .sort((a, b) => Number.parseInt(b.slice(1), 10) - Number.parseInt(a.slice(1), 10));
  const reports: ChangeBrief[] = [];
  for (const file of files) {
    try {
      reports.push(ChangeBriefSchema.parse(JSON.parse(fs.readFileSync(path.join(reportsDir, file), 'utf-8'))));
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
