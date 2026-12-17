# C4-archdiff development

Use Node `>=22.23.3` and pnpm from the repository root. The CLI and React Explorer share one package and the contracts in `src/schemas/`.

## Verification

- Run `pnpm build` before `pnpm test`. Vitest’s `runCli` executes `dist/cli/index.js`, and the server and tarball tests need `dist/web`. Tests never rebuild these files.
- For CLI-only changes, run `pnpm build:core` before a focused test, e.g. `pnpm test tests/review-findings-1-7.test.ts -t 'Finding 7'` for JSON output.
- Run `pnpm typecheck` separately. It checks both TypeScript projects; Vite’s web build skips type checking.

## Local development

- Run from source with `pnpm dev:cli --workspace <dir> status --json`. To create a scratch workspace, use `pnpm dev:cli init <dir> --json`; `init` takes a positional directory and defaults to the current directory.
- `pnpm dev:cli --workspace <dir> ui` serves `dist/web`. For live edits, keep it running on the default port and run `pnpm exec vite --config web/vite.config.ts` separately. Vite proxies `/api` to `127.0.0.1:4173`.
- `web/src/main.tsx` imports `app.css`; `App.tsx` imports a separate `App.css`. Preserve the casing.

## Workspace contracts

- `init` copies `templates/minimal/AGENTS.md` and `skills/archdiff-sync/SKILL.md` into user workspaces. Update those shipped instructions when changing the sync workflow.
- Keep linked repositories read-only and checkout paths in `.archdiff/local.json`. Sync reads use planned Git SHAs and document snapshots.
- In `src/core/sync.ts`, `finishSync` rechecks the hashes recorded by `checkSync`, publishes the report and model cache, then atomically replaces `tracking.json`. That tracking entry is the success marker for retries even if local run state is missing.
