# AGENTS.md - Architecture Diff Workspace

This workspace tracks C4 architecture models and change briefs across linked Git repositories and design notes using `c4ad` (`C4-archdiff`).

## Workspace Rules

1. **Read-Only Source Repositories**: Never modify, commit, fetch, or check out files in linked source repositories. Inspect them only through pinned `c4ad sync diff` and `c4ad sync read` commands (or read-only inspection at the pinned SHA). Resume truncated trees, files, and patches with `--cursor <nextCursor>` and the same selectors.
2. **CLI-Owned State**: Never hand-edit `tracking.json` or `.archdiff/runs/*/state.json`. Route all checkpoint updates through `c4ad sync check` and `c4ad sync finish`.
3. **No Machine Paths**: Never write local filesystem checkout paths into `archdiff.config.json`, `model/*.c4`, `reports/*.json`, or `tracking.json`.
4. **Never Commit or Push**: Finishing a sync updates local workspace files only; never run `git commit` or `git push`.
5. **Use the Sync Skill**: Follow `.agents/skills/archdiff-sync/SKILL.md` for every sync run.
