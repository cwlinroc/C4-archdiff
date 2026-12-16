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
