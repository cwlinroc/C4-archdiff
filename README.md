# C4-archdiff (`c4ad`)

Reusable CLI and packaged React Explorer for understanding architecture changes across Git repositories and design notes with LikeC4.

## Quick Start

```sh
c4ad init my-architecture
cd my-architecture
c4ad repo add api ../my-api
c4ad repo add ui ../my-ui
c4ad doc add ../decisions/retries.md
c4ad doctor
c4ad status
c4ad sync plan
c4ad ui
```

## Core Commands

- `c4ad init [dir] [--name <name>] [--dry-run]`
- `c4ad repo add <alias> <path> [--ref <ref>]`, `repo list`, `repo relink`, `repo remove`
- `c4ad doc add <path>`, `doc list`
- `c4ad status`, `c4ad doctor`
- `c4ad sync plan [--repo <alias> ...] [--docs]`
- `c4ad sync show <runId>`, `sync diff <runId> --repo <alias>`, `sync read <runId>`
- `c4ad sync check <runId>`, `sync finish <runId>`
- `c4ad migrate legacy <sourceDir> [--dest <dir>]`
- `c4ad ui [--port <port>]`

## Development

Use Node.js 22.23.3 or newer and pnpm. From the repository root, install dependencies and run the CLI from source against a scratch workspace:

```sh
pnpm install
pnpm dev:cli init ../c4ad-sandbox --json
pnpm dev:cli --workspace ../c4ad-sandbox status
```

For manual testing from any directory, run `./install-global.sh` from the repository root after `pnpm install`. It builds and packs the CLI and Explorer, then installs `c4ad` into npm's global prefix. Rerun it after making changes.

For live Explorer updates, run these commands in separate terminals and open the URL Vite prints. Vite forwards `/api` requests to the CLI server on port 4173.

```sh
# Terminal 1
pnpm dev:cli --workspace ../c4ad-sandbox ui

# Terminal 2
pnpm exec vite --config web/vite.config.ts
```

After making changes, rebuild before testing. The tests use the compiled CLI and Explorer in `dist/`.

```sh
pnpm typecheck
pnpm build
pnpm test
```

To run one test file after building, use `pnpm test tests/sync-lifecycle.test.ts`.
