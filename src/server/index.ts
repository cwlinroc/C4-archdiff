import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { getWebDistDir } from '../core/assets.js';
import { ArchdiffError } from '../core/errors.js';
import { deleteIntentOverride, readIntentOverrides, writeIntentOverride } from '../core/intent.js';
import {
  exportWorkingModelPreview,
  publishedModelMeta,
  readVerifiedModel
} from '../core/likec4.js';
import {
  checkSync,
  finishSync,
  getWorkspaceStatus,
  listAllRuns,
  listReports,
  planSync,
  restorePublishedModelCache,
  showSync
} from '../core/sync.js';
import { computeModelDirHash, workspacePaths } from '../core/workspace.js';
import {
  DeleteIntentRequestSchema,
  EXIT_CODES,
  PlanRunRequestSchema,
  SaveIntentRequestSchema,
  type CheckDiagnostic,
  type ExplorerWorkspaceResponse,
  type WorkspaceStatus
} from '../schemas/index.js';

const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2'
};

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > 2 * 1024 * 1024) {
      throw new ArchdiffError('BODY_TOO_LARGE', 'Request body exceeds 2MB limit.', EXIT_CODES.INVALID_INPUT);
    }
    chunks.push(buf);
  }
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(raw) as unknown;
  } catch {
    throw new ArchdiffError('INVALID_JSON', 'Request body is not valid JSON.', EXIT_CODES.INVALID_INPUT);
  }
}

function normalizeHostname(raw: string): string {
  const lower = raw.trim().toLowerCase();
  const unbracketed = lower.startsWith('[') && lower.endsWith(']') ? lower.slice(1, -1) : lower;
  if (unbracketed.startsWith('::ffff:')) {
    return unbracketed.slice('::ffff:'.length);
  }
  return unbracketed;
}

function isLoopbackIpOrName(host: string): boolean {
  const normalized = normalizeHostname(host);
  if (normalized === 'localhost' || normalized === '::1') return true;
  if (net.isIPv4(normalized) && normalized.startsWith('127.')) return true;
  return false;
}

function normalizeAndValidateLoopbackHost(rawHost: string): string {
  const normalized = normalizeHostname(rawHost);
  if (!isLoopbackIpOrName(normalized)) {
    throw new ArchdiffError(
      'NON_LOOPBACK_HOST',
      `Refusing to bind Explorer server to non-loopback host "${rawHost}".`,
      EXIT_CODES.INVALID_INPUT,
      'Use a loopback address such as 127.0.0.1, localhost, or ::1.'
    );
  }
  return normalized;
}

function isApiRequestAllowed(req: IncomingMessage, allowedHosts: Set<string>): boolean {
  const host = req.headers.host?.toLowerCase();
  if (!host || !allowedHosts.has(host)) return false;
  if (req.method === 'GET' || req.method === 'HEAD') return true;
  // Non-browser clients may omit Origin. Browser writes must be same-origin.
  return req.headers.origin === undefined || req.headers.origin === `http://${host}`;
}

interface ServerModelState {
  key: string;
  previewModel: unknown | null;
  displayModel: unknown | null;
  diagnostics: CheckDiagnostic[];
  modelRevision: string;
}

export interface ExplorerServerHandle {
  url: string;
  port: number;
  close: () => Promise<void>;
}

export async function startExplorerServer(
  workspaceRoot: string,
  options: { port?: number; host?: string } = {}
): Promise<ExplorerServerHandle> {
  const host = normalizeAndValidateLoopbackHost(options.host ?? '127.0.0.1');
  const requestedPort = options.port ?? 4173;
  const webDistDir = getWebDistDir();
  const paths = workspacePaths(workspaceRoot);

  let modelState: ServerModelState | undefined;

  const refreshModelState = (status: WorkspaceStatus): ServerModelState => {
    const hash = computeModelDirHash(paths.modelDir);
    const run = status.tracking.runs.at(-1);
    const meta = run && publishedModelMeta(workspaceRoot, run);
    const baseline = !run ? status.activeRun?.plan : undefined;
    const expected = meta?.exportSha256 ?? baseline?.hashes.startingModelHash;
    const revision = `${run?.runId ?? (baseline ? `starting-${baseline.runId}` : 'draft')}:${expected ?? hash}`;
    const cacheTime = fs.statSync(paths.modelCache, { throwIfNoEntry: false })?.mtimeMs;
    const key = `${revision}:${hash}:${meta?.modelDirHash ?? ''}:${cacheTime ?? ''}`;
    if (modelState?.key === key) return modelState;

    // tracking.json is the publication marker. During an interrupted finish
    // the shared cache may already contain the *next* run's bytes.
    let displayModel = modelState?.modelRevision === revision ? modelState.displayModel : null;
    if (!displayModel && run && meta && /^R\d+$/.test(run.runId)) {
      displayModel = readVerifiedModel(paths.modelCache, meta.exportSha256)
        ?? readVerifiedModel(path.join(paths.runsDir, run.runId, 'staged-model.json'), meta.exportSha256)
        ?? readVerifiedModel(paths.previousModelCache, meta.exportSha256);
    } else if (!displayModel && baseline) {
      displayModel = readVerifiedModel(
        path.join(workspaceRoot, baseline.startingModelPath), baseline.hashes.startingModelHash
      );
    }

    const diagnostics: CheckDiagnostic[] = [];
    let previewModel = displayModel;
    let modelRevision = revision;
    if (!displayModel || hash !== meta?.modelDirHash) {
      const preview = exportWorkingModelPreview(workspaceRoot);
      previewModel = preview.model;
      if (!run && !baseline) {
        displayModel = previewModel ?? modelState?.displayModel ?? null;
        if (!previewModel && modelState) modelRevision = modelState.modelRevision;
      } else if (run && meta && hash === meta.modelDirHash && preview.exportSha256 === expected && preview.rawJson) {
        displayModel = previewModel;
        restorePublishedModelCache(workspaceRoot, run.runId, preview.rawJson);
      }
      if (!previewModel) {
        diagnostics.push({ severity: 'error', code: 'MODEL_STALE', message: preview.error ?? 'Model export failed.' });
      } else if (displayModel && (run ? hash !== meta?.modelDirHash : baseline && preview.exportSha256 !== expected)) {
        diagnostics.push({
          severity: 'warning',
          code: 'MODEL_UNPUBLISHED_CHANGES',
          message: `Working model has unpublished changes. Showing ${run ? `finished run ${run.runId}` : 'the starting diagram'}.`
        });
      }
    }
    if (!displayModel) {
      diagnostics.unshift({
        severity: 'error',
        code: 'MODEL_UNAVAILABLE',
        message: `No verified diagram available${run ? ` for ${run.runId}` : ''}. Restore the checked model inputs or finish a new sync.`
      });
    }
    modelState = { key, previewModel, displayModel, diagnostics, modelRevision };
    return modelState;
  };

  // Warm model state on startup (non-fatal if model is currently broken)
  refreshModelState(getWorkspaceStatus(workspaceRoot));

  const allowedHosts = new Set<string>();

  const server = http.createServer((req, res) => {
    void (async () => {
      const address = server.address();
      const activePort = typeof address === 'object' && address ? address.port : requestedPort;
      const method = (req.method ?? 'GET').toUpperCase();
      const hostForUrl = host.includes(':') ? `[${host}]` : host;
      const parsedUrl = new URL(req.url ?? '/', `http://${hostForUrl}:${activePort}`);
      const pathname = parsedUrl.pathname;

      if (pathname.startsWith('/api/')) {
        if (!isApiRequestAllowed(req, allowedHosts)) {
          sendJson(res, 403, { error: 'Forbidden Host or cross-origin write request' });
          return;
        }

        if (pathname === '/api/workspace' && method === 'GET') {
          const status = getWorkspaceStatus(workspaceRoot);
          const state = refreshModelState(status);
          const overrides = readIntentOverrides(workspaceRoot).overrides;
          const reports = listReports(workspaceRoot, status.tracking);
          const payload: ExplorerWorkspaceResponse = {
            status,
            overrides,
            reports,
            latestReport: reports.find((r) => r.runId === status.tracking.runs.at(-1)?.runId) ?? null,
            modelStale: state.diagnostics.length > 0,
            modelDiagnostics: state.diagnostics,
            modelRevision: state.modelRevision
          };
          sendJson(res, 200, payload);
          return;
        }

        if (pathname === '/api/model' && method === 'GET') {
          const state = refreshModelState(getWorkspaceStatus(workspaceRoot));
          const mode = parsedUrl.searchParams.get('mode');
          if (mode === 'preview') {
            if (!state.previewModel) {
              sendJson(res, 503, {
                error: state.diagnostics.at(-1)?.message ?? 'Current working model/*.c4 failed validation/export.'
              });
              return;
            }
            sendJson(res, 200, state.previewModel);
            return;
          }

          const revision = parsedUrl.searchParams.get('revision');
          if (revision !== null && revision !== state.modelRevision) {
            sendJson(res, 409, { error: 'Model changed; refresh workspace first.' });
            return;
          }
          const modelToServe = state.displayModel;
          if (!modelToServe) {
            sendJson(res, 503, {
              error: state.diagnostics[0]?.message ?? 'No valid exported LikeC4 model available.'
            });
            return;
          }
          sendJson(res, 200, modelToServe);
          return;
        }

        if (pathname === '/api/reports' && method === 'GET') {
          sendJson(res, 200, { reports: listReports(workspaceRoot) });
          return;
        }

        if (pathname.startsWith('/api/reports/') && method === 'GET') {
          const runId = decodeURIComponent(pathname.slice('/api/reports/'.length));
          if (!/^R\d+$/.test(runId)) {
            sendJson(res, 400, { error: 'Invalid run ID' });
            return;
          }
          const report = listReports(workspaceRoot).find((r) => r.runId === runId);
          if (!report) {
            sendJson(res, 404, { error: `Report ${runId} not found` });
            return;
          }
          sendJson(res, 200, report);
          return;
        }

        if (pathname === '/api/runs' && method === 'GET') {
          sendJson(res, 200, { runs: listAllRuns(workspaceRoot) });
          return;
        }

        if (pathname === '/api/runs/plan' && method === 'POST') {
          const body = await readJsonBody(req);
          const parsed = PlanRunRequestSchema.safeParse(body);
          if (!parsed.success) {
            sendJson(res, 400, { error: parsed.error.message });
            return;
          }
          const result = planSync(workspaceRoot, parsed.data);
          sendJson(res, 200, result);
          return;
        }

        const runActionMatch = pathname.match(/^\/api\/runs\/(R\d+)(?:\/(check|finish))?$/);
        if (runActionMatch) {
          const runId = runActionMatch[1]!;
          const action = runActionMatch[2];
          if (!action && method === 'GET') {
            sendJson(res, 200, showSync(workspaceRoot, runId));
            return;
          }
          if (action === 'check' && method === 'POST') {
            const result = checkSync(workspaceRoot, runId);
            const status = result.ok ? 200 : result.exitCode === EXIT_CODES.BLOCKED_OR_STALE ? 409 : 422;
            sendJson(res, status, result);
            return;
          }
          if (action === 'finish' && method === 'POST') {
            const result = finishSync(workspaceRoot, runId);
            refreshModelState(getWorkspaceStatus(workspaceRoot));
            sendJson(res, 200, result);
            return;
          }
        }

        if (pathname === '/api/intent') {
          if (method === 'GET') {
            sendJson(res, 200, readIntentOverrides(workspaceRoot));
            return;
          }
          if (method === 'POST') {
            const body = await readJsonBody(req);
            const parsed = SaveIntentRequestSchema.safeParse(body);
            if (!parsed.success) {
              sendJson(res, 400, { error: parsed.error.message });
              return;
            }
            const updated = writeIntentOverride(
              workspaceRoot,
              parsed.data.id,
              parsed.data.businessReason,
              parsed.data.updatedBy
            );
            sendJson(res, 200, {
              ok: true,
              id: parsed.data.id,
              override: updated.overrides[parsed.data.id],
              overrides: updated.overrides
            });
            return;
          }
          if (method === 'DELETE') {
            const body = await readJsonBody(req);
            const parsed = DeleteIntentRequestSchema.safeParse(body);
            if (!parsed.success) {
              sendJson(res, 400, { error: parsed.error.message });
              return;
            }
            const updated = deleteIntentOverride(workspaceRoot, parsed.data.id);
            sendJson(res, 200, { ok: true, overrides: updated.overrides });
            return;
          }
        }

        sendJson(res, 404, { error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      // Serve packaged static web assets from dist/web
      if (!fs.existsSync(webDistDir)) {
        res.statusCode = 503;
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end('Packaged web assets not built. Run "pnpm build:web".');
        return;
      }

      const safeRel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const candidate = path.resolve(webDistDir, safeRel);
      if (!candidate.startsWith(webDistDir + path.sep) && candidate !== webDistDir) {
        res.statusCode = 403;
        res.end('Forbidden');
        return;
      }

      const fileToServe =
        fs.existsSync(candidate) && fs.statSync(candidate).isFile()
          ? candidate
          : path.join(webDistDir, 'index.html');

      const ext = path.extname(fileToServe);
      res.statusCode = 200;
      res.setHeader('Content-Type', MIME_TYPES[ext] ?? 'application/octet-stream');
      fs.createReadStream(fileToServe).pipe(res);
    })().catch((err) => {
      if (err instanceof ArchdiffError) {
        sendJson(res, err.exitCode === 3 ? 409 : 400, {
          error: err.message,
          code: err.code,
          nextAction: err.nextAction
        });
        return;
      }
      sendJson(res, 500, {
        error: err instanceof Error ? err.message : 'Internal server error'
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : requestedPort;
  const boundAddress = typeof addr === 'object' && addr ? normalizeHostname(addr.address) : host;
  if (!isLoopbackIpOrName(boundAddress)) {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    throw new ArchdiffError(
      'NON_LOOPBACK_HOST',
      `Explorer server bound to non-loopback address "${boundAddress}".`,
      EXIT_CODES.INVALID_INPUT
    );
  }
  const urlHost = boundAddress.includes(':') ? `[${boundAddress}]` : boundAddress;
  const url = new URL(`http://${urlHost}:${port}`).origin;
  allowedHosts.add(new URL(url).host);
  if (host === 'localhost' || boundAddress === '127.0.0.1' || boundAddress === '::1') {
    allowedHosts.add(new URL(`http://localhost:${port}`).host);
  }

  return {
    url,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}
