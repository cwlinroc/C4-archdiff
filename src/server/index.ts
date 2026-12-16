import fs from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import path from 'node:path';
import { getWebDistDir } from '../core/assets.js';
import { ArchdiffError } from '../core/errors.js';
import { deleteIntentOverride, readIntentOverrides, writeIntentOverride } from '../core/intent.js';
import { ensureModelCache } from '../core/likec4.js';
import {
  checkSync,
  finishSync,
  getWorkspaceStatus,
  listAllRuns,
  listReports,
  planSync,
  readRunPlan,
  readRunState
} from '../core/sync.js';
import {
  DeleteIntentRequestSchema,
  PlanRunRequestSchema,
  SaveIntentRequestSchema,
  type CheckDiagnostic,
  type ExplorerWorkspaceResponse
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
      throw new ArchdiffError('BODY_TOO_LARGE', 'Request body exceeds 2MB limit.');
    }
    chunks.push(buf);
  }
  if (chunks.length === 0) return null;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf-8')) as unknown;
  } catch {
    return null;
  }
}

function isWriteOriginAllowed(req: IncomingMessage, serverPort: number): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    const parsed = new URL(origin);
    const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
    const hostHeader = req.headers.host;
    if (hostHeader && parsed.host === hostHeader) return true;
    return isLoopback && parsed.port === String(serverPort);
  } catch {
    return false;
  }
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
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4173;
  const webDistDir = getWebDistDir();

  // Warm model cache on startup (non-fatal if model is currently broken)
  let lastModelResult = ensureModelCache(workspaceRoot);

  const server = http.createServer((req, res) => {
    void (async () => {
      const address = server.address();
      const activePort = typeof address === 'object' && address ? address.port : requestedPort;
      const method = (req.method ?? 'GET').toUpperCase();
      const parsedUrl = new URL(req.url ?? '/', `http://${host}:${activePort}`);
      const pathname = parsedUrl.pathname;

      if (pathname.startsWith('/api/')) {
        if (method !== 'GET' && method !== 'HEAD' && !isWriteOriginAllowed(req, activePort)) {
          sendJson(res, 403, { error: 'Forbidden cross-origin write request' });
          return;
        }

        if (pathname === '/api/workspace' && method === 'GET') {
          lastModelResult = ensureModelCache(workspaceRoot);
          const status = getWorkspaceStatus(workspaceRoot);
          const overrides = readIntentOverrides(workspaceRoot).overrides;
          const reports = listReports(workspaceRoot);
          const modelDiagnostics: CheckDiagnostic[] = lastModelResult.ok
            ? []
            : [
                {
                  severity: 'error',
                  code: 'MODEL_STALE',
                  message: lastModelResult.error ?? 'Current model/*.c4 failed validation/export.'
                }
              ];

          const payload: ExplorerWorkspaceResponse = {
            status,
            overrides,
            reports,
            latestReport: reports[0] ?? null,
            modelStale: lastModelResult.stale,
            modelDiagnostics
          };
          sendJson(res, 200, payload);
          return;
        }

        if (pathname === '/api/model' && method === 'GET') {
          if (!lastModelResult.model) {
            lastModelResult = ensureModelCache(workspaceRoot);
          }
          if (!lastModelResult.model) {
            sendJson(res, 503, {
              error: lastModelResult.error ?? 'No valid exported LikeC4 model available.'
            });
            return;
          }
          sendJson(res, 200, lastModelResult.model);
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
          const parsed = PlanRunRequestSchema.safeParse(body ?? {});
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
            sendJson(res, 200, {
              plan: readRunPlan(workspaceRoot, runId),
              state: readRunState(workspaceRoot, runId)
            });
            return;
          }
          if (action === 'check' && method === 'POST') {
            const result = checkSync(workspaceRoot, runId);
            sendJson(res, result.ok ? 200 : 422, result);
            return;
          }
          if (action === 'finish' && method === 'POST') {
            const result = finishSync(workspaceRoot, runId);
            lastModelResult = ensureModelCache(workspaceRoot);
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
  const url = `http://${host}:${port}`;

  return {
    url,
    port,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}
