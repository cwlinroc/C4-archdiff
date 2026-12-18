# AGENTS.md - Architecture Diff Workspace

This workspace tracks C4 architecture models and change briefs across linked Git repositories and design notes using `c4ad` (`C4-archdiff`).

## Workspace Rules

1. **Read-Only Source Repositories**: Never modify, commit, fetch, or check out files in linked source repositories. Inspect them only through pinned `c4ad sync diff` and `c4ad sync read` commands (or read-only inspection at the pinned SHA). Resume truncated trees, files, and patches with `--cursor <nextCursor>` and the same selectors, and use `--tree --dirs-only --depth <n>` on large monorepos.
2. **External Checkout Access**: `c4ad sync read`, `sync diff`, `sync check`, and `sync finish` require read-only filesystem access to linked source checkouts outside this workspace. In workspace-scoped sandboxes, run them with access to those linked checkouts.
3. **CLI-Owned State**: Never hand-edit `tracking.json` or `.archdiff/runs/*/state.json`. Route all checkpoint updates through `c4ad sync check` and `c4ad sync finish`. Generate starter `draft-report.json` skeletons with `c4ad sync template <runId> --write`.
4. **No Machine Paths**: Never write local filesystem checkout paths into `archdiff.config.json`, `model/*.c4`, `reports/*.json`, or `tracking.json`.
5. **Never Commit or Push**: Finishing a sync updates local workspace files only; never run `git commit` or `git push`.
6. **Use the Sync Skill**: Follow `.agents/skills/archdiff-sync/SKILL.md` for every sync run.
