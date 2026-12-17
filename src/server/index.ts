import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { getWebDistDir } from '../core/assets.js';
import { ArchdiffError } from '../core/errors.js';
import { deleteIntentOverride, readIntentOverrides, writeIntentOverride } from '../core/intent.js';
import {
  exportWorkingModelPreview,
  readPublishedModelCache,
  readPublishedModelMeta,
  writePublishedModelCache
} from '../core/likec4.js';
import { diffExportedModels, type ExportedModel } from '../core/model-diff.js';
import {
  checkSync,
  finishSync,
  getWorkspaceStatus,
  listAllRuns,
  listReports,
  planSync,
  showSync
} from '../core/sync.js';
import { computeModelDirHash, sha256String, workspacePaths } from '../core/workspace.js';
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
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return undefined;
  try {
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

function isWriteOriginAllowed(
  req: IncomingMessage,
  actualPort: number,
  allowedHosts: Set<string>
): boolean {
  const hostHeader = req.headers.host;
  if (hostHeader) {
    try {
      const parsedHost = new URL(`http://${hostHeader}`);
      const hostName = normalizeHostname(parsedHost.hostname);
      const hostPort = parsedHost.port ? Number.parseInt(parsedHost.port, 10) : 80;
      if (!allowedHosts.has(hostName) || hostPort !== actualPort) {
        return false;
      }
    } catch {
      return false;
    }
  }

  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== 'http:') return false;
    const originHost = normalizeHostname(parsed.hostname);
    const originPort = parsed.port ? Number.parseInt(parsed.port, 10) : 80;
    return allowedHosts.has(originHost) && originPort === actualPort;
  } catch {
    return false;
  }
}

interface ServerModelState {
  initialized: boolean;
  modelDirHash: string;
  latestPublishedRunId: string | null;
  publishedCacheStat: string | null;
  workingValid: boolean;
  workingError?: string;
  previewModel: unknown | null;
  publishedModel: unknown | null;
  unpublishedDiff: boolean;
  modelRevision: string;
}

function statPublishedCache(cachePath: string): string | null {
  if (!fs.existsSync(cachePath)) return null;
  const st = fs.statSync(cachePath);
  return `${st.mtimeMs}:${st.size}`;
}

function hasModelDiff(publishedModel: unknown, previewModel: unknown): boolean {
  const diff = diffExportedModels(publishedModel as ExportedModel, previewModel as ExportedModel);
  return diff.addedIds.length > 0 || diff.modifiedIds.length > 0 || diff.removedIds.length > 0;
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

  const modelState: ServerModelState = {
    initialized: false,
    modelDirHash: '',
    latestPublishedRunId: null,
    publishedCacheStat: null,
    workingValid: true,
    previewModel: null,
    publishedModel: null,
    unpublishedDiff: false,
    modelRevision: 'init'
  };

  const refreshModelState = (status: WorkspaceStatus): ServerModelState => {
    const curModelDirHash = computeModelDirHash(paths.modelDir);
    const latestPublishedRunId = status.tracking.runs.at(-1)?.runId ?? null;
    const curCacheStat = statPublishedCache(paths.modelCache);

    if (
      modelState.initialized &&
      modelState.modelDirHash === curModelDirHash &&
      modelState.latestPublishedRunId === latestPublishedRunId &&
      modelState.publishedCacheStat === curCacheStat
    ) {
      return modelState;
    }

    let publishedModel = readPublishedModelCache(workspaceRoot);
    const publishedMeta = readPublishedModelMeta(workspaceRoot);

    if (
      latestPublishedRunId !== null &&
      publishedModel &&
      publishedMeta &&
      publishedMeta.runId === latestPublishedRunId &&
      publishedMeta.modelDirHash === curModelDirHash
    ) {
      modelState.initialized = true;
      modelState.modelDirHash = curModelDirHash;
      modelState.latestPublishedRunId = latestPublishedRunId;
      modelState.publishedCacheStat = curCacheStat;
      modelState.workingValid = true;
      modelState.workingError = undefined;
      modelState.previewModel = publishedModel;
      modelState.publishedModel = publishedModel;
      modelState.unpublishedDiff = false;
      modelState.modelRevision = `${latestPublishedRunId}:${curCacheStat ?? 'none'}`;
      return modelState;
    }

    if (!modelState.initialized || modelState.modelDirHash !== curModelDirHash) {
      const preview = exportWorkingModelPreview(workspaceRoot);
      modelState.workingValid = preview.ok;
      modelState.workingError = preview.error;
      if (preview.ok && preview.model) {
        modelState.previewModel = preview.model;
      }

      if (latestPublishedRunId === null) {
        if (preview.ok && preview.rawJson && preview.model) {
          if (!status.activeRun || !publishedModel) {
            writePublishedModelCache(workspaceRoot, preview.rawJson, {
              runId: null,
              modelDirHash: preview.modelDirHash,
              exportSha256: preview.exportSha256 ?? sha256String(preview.rawJson)
            });
            publishedModel = preview.model;
          }
        }
      } else if (!publishedModel && preview.ok && preview.rawJson && preview.model && !status.activeRun) {
        writePublishedModelCache(workspaceRoot, preview.rawJson, {
          runId: latestPublishedRunId,
          modelDirHash: preview.modelDirHash,
          exportSha256: preview.exportSha256 ?? sha256String(preview.rawJson)
        });
        publishedModel = preview.model;
      }
    }

    const updatedMeta = readPublishedModelMeta(workspaceRoot);
    let unpublishedDiff = false;
    if (latestPublishedRunId !== null && modelState.workingValid && publishedModel && modelState.previewModel) {
      if (updatedMeta && updatedMeta.runId === latestPublishedRunId) {
        unpublishedDiff =
          updatedMeta.modelDirHash !== curModelDirHash && hasModelDiff(publishedModel, modelState.previewModel);
      } else {
        unpublishedDiff = hasModelDiff(publishedModel, modelState.previewModel);
      }
    }

    const finalCacheStat = statPublishedCache(paths.modelCache);
    modelState.initialized = true;
    modelState.modelDirHash = curModelDirHash;
    modelState.latestPublishedRunId = latestPublishedRunId;
    modelState.publishedCacheStat = finalCacheStat;
    modelState.publishedModel = publishedModel;
    modelState.unpublishedDiff = unpublishedDiff;
    modelState.modelRevision =
      latestPublishedRunId !== null
        ? `${latestPublishedRunId}:${finalCacheStat ?? 'none'}`
        : `draft:${finalCacheStat ?? curModelDirHash}`;

    return modelState;
  };

  // Warm model state on startup (non-fatal if model is currently broken)
  refreshModelState(getWorkspaceStatus(workspaceRoot));

  const allowedHosts = new Set<string>([host]);
  if (host === 'localhost') {
    allowedHosts.add('127.0.0.1');
    allowedHosts.add('::1');
  } else if (host === '127.0.0.1' || host === '::1') {
    allowedHosts.add('localhost');
  }

  const server = http.createServer((req, res) => {
    void (async () => {
      const address = server.address();
      const activePort = typeof address === 'object' && address ? address.port : requestedPort;
      const method = (req.method ?? 'GET').toUpperCase();
      const hostForUrl = host.includes(':') ? `[${host}]` : host;
      const parsedUrl = new URL(req.url ?? '/', `http://${hostForUrl}:${activePort}`);
      const pathname = parsedUrl.pathname;

      if (pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD' && !isWriteOriginAllowed(req, activePort, allowedHosts)) {
          sendJson(res, 403, { error: 'Forbidden cross-origin or non-loopback write request' });
          return;
        }

        if (pathname === '/api/workspace' && method === 'GET') {
          const status = getWorkspaceStatus(workspaceRoot);
          const state = refreshModelState(status);
          const overrides = readIntentOverrides(workspaceRoot).overrides;
          const reports = listReports(workspaceRoot);
          const modelDiagnostics: CheckDiagnostic[] = !state.workingValid
            ? [
                {
                  severity: 'error',
                  code: 'MODEL_STALE',
                  message: state.workingError ?? 'Current model/*.c4 failed validation/export.'
                }
              ]
            : state.unpublishedDiff
              ? [
                  {
                    severity: 'warning',
                    code: 'MODEL_UNPUBLISHED_CHANGES',
                    message: `Working model/*.c4 has unpublished changes relative to finished run ${state.latestPublishedRunId}; displaying last published diagram.`
                  }
                ]
              : [];

          const payload: ExplorerWorkspaceResponse = {
            status,
            overrides,
            reports,
            latestReport: reports[0] ?? null,
            modelStale: !state.workingValid || state.unpublishedDiff,
            modelDiagnostics,
            modelRevision: state.modelRevision
          };
          sendJson(res, 200, payload);
          return;
        }

        if (pathname === '/api/model' && method === 'GET') {
          const state = refreshModelState(getWorkspaceStatus(workspaceRoot));
          const mode = parsedUrl.searchParams.get('mode');
          if (mode === 'preview') {
            if (!state.workingValid || !state.previewModel) {
              sendJson(res, 503, {
                error: state.workingError ?? 'Current working model/*.c4 failed validation/export.'
              });
              return;
            }
            sendJson(res, 200, state.previewModel);
            return;
          }

          const modelToServe = state.publishedModel ?? (state.workingValid ? state.previewModel : null);
          if (!modelToServe) {
            sendJson(res, 503, {
              error: state.workingError ?? 'No valid exported LikeC4 model available.'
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
          const parsed = PlanRunRequestSchema.safeParse(body === undefined ? {} : body);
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
  allowedHosts.add(boundAddress);
  const urlHost = boundAddress.includes(':') ? `[${boundAddress}]` : boundAddress;
  const url = `http://${urlHost}:${port}`;

  return {
    url,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}
