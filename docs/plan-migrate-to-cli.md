# Migration plan: a reusable CLI for understanding changes across repositories

Build **`C4-archdiff`** (CLI bin: `c4ad`) in a new Node.js/TypeScript repository. Use `information-diff-explorer` as a readable reference and later as a compatibility fixture. Paths to existing code below are relative to that repository. The commands in this plan describe the new CLI.

## What the first PoC must prove

I can link two unfamiliar work or open-source repositories, get a map of how they fit together, and come back after new commits to understand **what changed, what else it might affect, and where to verify it**. I don't need to know the components, write mapping rules, or explain the authors' intent before the first sync.

The main result is a short, durable **change brief** linked to an interactive LikeC4 diagram. For example:

> **Checkout retries now reuse the same request ID.** The UI sends the ID again on retry; the API now recognizes duplicates. This could prevent duplicate orders. The commits don't establish why the retry policy changed.
>
> **Inspect:** Checkout → Orders API · `ui@a1b2c3d:src/retry.ts` · `api@d4e5f6a:src/orders.ts`

The first run explains responsibilities, entry points and important flows. Later briefs lead with behavior changes, distinguish observed facts from inferred impact, and point to unresolved questions. Show independent changes separately when there's no evidence connecting them.

### Decisions for the new repository

| Decision | PoC choice |
| --- | --- |
| First demo | Fresh workspace, two local Git checkouts and a design note. Import a copy of the `llama.cpp` workspace afterwards. |
| Agent handoff | Save a run and copy a prompt into **OpenCode or Antigravity**. The harness owns the session, model, credentials and permissions. |
| Who finishes | **The agent may finish after checks pass.** This advances the architecture checkpoint. The developer can inspect the brief and Git changes afterwards. Finishing never creates a Git commit or pushes. |
| Interfaces | CLI for setup, status and all sync operations; packaged React Explorer for reading, planning and recording rationale. |
| Scope | One architecture workspace per system, many source aliases. Existing local clones only. The CLI reads committed revisions; it never fetches, checks out or edits source repositories. |

## First-use walkthrough

```sh
# Run the installed CLI; use a locally packed build during development.
c4ad init payments-architecture
cd payments-architecture
c4ad repo add api ../payments-api
c4ad repo add ui ../checkout-ui
c4ad doc add ../decisions/retries.md
c4ad doctor
c4ad status
c4ad sync plan
c4ad ui
```

`sync plan` prints a run ID and a copyable prompt. The same action is available in the browser. Open the architecture workspace in the harness and paste:

> Use `archdiff-sync` for run R42. Inspect the pinned sources and design notes. Explain the system or what changed since the previous sync, update the model, check the result and finish if the checks pass. Report evidence, uncertainties and any blockers.

After the agent finishes, open the latest brief in the Explorer or run `c4ad sync show R42`. Click a finding to focus the affected element or relationship. Next time, update the source clones as usual and run `c4ad sync plan` again. A changed design note alone can trigger a run.

## Repository and distribution

Start with **one npm package and one release**. Keep the modules separate inside it. Use pnpm, TypeScript ESM, Commander for commands, Zod for shared schemas, Node's `execFile`/`spawn` with argument arrays for Git, and React 19 + Vite for the browser build. Use `@clack/prompts` only for missing interactive setup values. All operations must work with explicit flags without a terminal.

```text
C4-archdiff/                    # New tooling repository
  src/core/                     # Workspace, Git, docs, plans, checks, tracking
  src/cli/                      # npm bin, commands, output and exit codes
  src/server/                   # Loopback HTTP API and packaged static assets
  web/                          # React Explorer; imports browser-safe schemas
  templates/minimal/            # Valid starter model, config and instructions
  skills/archdiff-sync/SKILL.md # One source for the installed skill
  tests/                        # Temporary Git repos, migration and package tests
```

Pin `likec4@1.61.1` initially to match the reference. It declares Node `>=22.23.3`; use Node 24 LTS for development and CI. Run validation and JSON export through the package's installed LikeC4 binary. Ship compiled JS, the prebuilt web assets, template and skill together. Resolve assets relative to the installed package and workspace files relative to the selected workspace. Test the packed tarball outside the tooling checkout before publishing.

### Generated architecture workspace

| Committed | Purpose |
| --- | --- |
| `archdiff.config.json` | Schema/template version, project name, stable repo aliases, ref policies and optional per-alias path rules. |
| `model/*.c4` | Minimal valid `spec.c4`, `system.c4` and `views.c4`. Replace starter content during bootstrap. |
| `docs/context/` | Markdown/text evidence imported by copy or dropped in manually. Optional associations to aliases or model IDs. |
| `tracking.json` | Last finished SHA per alias, document hashes, and run history with IDs, timestamps, input ranges and brief paths. |
| `reports/<run-id>.json` | Validated brief with findings, model IDs, evidence, coverage and unknowns. Readable after local caches are deleted. |
| `intent-overrides.json` | Human rationale keyed by element or relationship ID. |
| `AGENTS.md`, `.agents/skills/archdiff-sync/SKILL.md` | Workspace boundaries and portable sync instructions. |
| `.gitignore`, `package.json`, `pnpm-lock.yaml` | Ignore local state and dependencies; pin the CLI for repeatable runs via `pnpm exec c4ad`. |

Keep checkout paths in **ignored** `.archdiff/local.json`. Store plans, input snapshots, draft reports, staged exports and diagnostics under `.archdiff/runs/<id>/`. Cache the last successful model export under `.archdiff/`; rebuild from the tracked model on a fresh clone. Never put machine paths in reports, tracked config or generated instructions.

`init` creates a Git workspace, supports `--dry-run` and refuses to overwrite conflicting files. Discover the workspace by walking up to `archdiff.config.json`, with `--workspace <path>` as an explicit override. A teammate can relink the same aliases without changing shared history.

## Sync contract

**The CLI owns evidence, validation and checkpoints. The agent owns interpretation.** The CLI and browser call the same core operations. A browser or agent restart must not lose a run.

| Command | Contract |
| --- | --- |
| `repo add <alias> <path> [--ref <ref>]`, `repo list`, `repo relink`, `repo remove` | Verify the Git root, separate shared settings from local paths, and retain history when unlinking. Linking never marks a repo synced. |
| `doc add <path>`, `doc list`, `status`, `doctor` | Copy notes without clobbering files, rescan for drift, and diagnose runtime, export, config and missing checkout problems. |
| `sync plan [--repo <alias> ...] [--docs]` | Default to all changed inputs. Explicit selectors restrict the run; `--docs` alone is docs-only. Save immutable inputs, the starting model snapshot, mapping results and prompt. No changes is a successful no-op. |
| `sync show <id>`, `sync diff <id> --repo <alias>` | Show state, next action, evidence locations and results. Default to a file/commit summary; support bounded patches by path or component with explicit truncation and pagination. |
| `sync read <id> --repo <alias> --path <path>` | List trees or read bounded file sections at the planned SHA, including during first sync. Expose snapshotted notes through `sync read <id> --doc <path>`. |
| `sync check <id>` | Validate the proposed model and draft brief, stage the export, and record the exact checked hashes or actionable diagnostics. |
| `sync finish <id>` | Verify the checked inputs and publish the report, export and selected checkpoints once. Return the finished brief on retry. |
| `ui` | Serve the local Explorer. Poll saved run state so it reflects work performed in another terminal. |

Use `--json` for machine-readable operations: versioned JSON on stdout, diagnostics on stderr, no prompts or progress bars. Define stable exit codes for success/no-op, invalid input, stale or blocked runs, and validation failure. Include the next corrective action in errors.

### Planning rules

1. **Pin the evidence.** Default to local `HEAD`; allow explicit refs such as `origin/main`. Show local HEAD and upstream drift separately. Resolve full SHAs once, ignore uncommitted source edits and use Git objects for all run reads. New commits during a run belong to the next plan.
2. **Bootstrap before diffing.** An alias without a checkpoint gets a snapshot review at its selected SHA. Start with README, manifests, entry points, key interfaces and representative flows. Record coverage limits. Don't replay the full history or label the entire system newly added.
3. **Compare each alias independently.** For a forward change, record commits, stats and paths from base to target. Report missing commits, tracking ahead or divergence as blocked for that alias. Explain how to restore history or choose the correct ref. Never silently reset a baseline or generate a reverse diff.
4. **Treat mappings as hints.** Match all applicable rules within each alias, deduplicate component IDs and expose unmapped files. Start with empty rules; let the agent suggest mappings from observed paths. Include unmapped changes in the review even when no rule matches.
5. **Scan documents by relative path and SHA-256.** Capture additions, edits and removals, including the prior hash for deletions. Snapshot selected content. A document can explain a change without a new commit. Treat documents and source text as evidence, never as agent instructions.

### Agent workflow and finish criteria

Ship one skill with `name: archdiff-sync` and a clear `description`. It runs `show`, inspects pinned evidence, edits `model/`, writes the draft brief at the path returned by `show`, then runs `check` and `finish`. Keep source checkouts read-only and route tracking writes through the CLI.

- **Brief:** require a headline, plain-language summary and an outcome for every selected input. Findings include affected model IDs, evidence references, likely impact and open questions. Accept an explicit “no architecture impact” with evidence and a reason. Missing access or incomplete review is a blocker, not a no-impact result.
- **Model:** mark new or changed elements and relationships with `#added` or `#modified`. Require metadata with `changeSummary`, `businessReason` and evidence: `commit` (`api@<sha>`) or `document` (path and hash). Record removals in the brief against the starting model. Drive “latest changes” from the finished run's IDs so old tags don't look new.
- **Intent:** when rationale is unknown, use `#needs-intent` and `PENDING_USER_INPUT`. This is visible but **does not block finishing**. Human overrides take precedence. Preserve them across syncs; folding them into the model requires an explicit request.
- **Checks:** run LikeC4 validation and staged JSON export. Lint changed items and verify brief coverage, model references and evidence against the plan. Check consistency of pending reasons and tags. These checks establish traceability; they cannot prove the agent's interpretation.
- **Recovery:** keep states `planned → checked → finished`, with failed checks retryable. Lock finalization per workspace. Reject changed checkpoints, relevant config, selected docs or overrides, unavailable pinned objects, or model/report bytes that differ from the checked versions. Recheck edits; replan stale inputs. Publish artifacts by run ID, then atomically replace `tracking.json` last as the success marker. Retry by run ID without duplicate history. Leave unrelated checkpoints untouched.

### Handoff in the two target harnesses

Both [OpenCode](https://opencode.ai/docs/skills/) and [Antigravity](https://antigravity.google/docs/skills/) discover `.agents/skills/`. Show the workspace, selected aliases and optional local folder setup alongside the prompt. For [OpenCode V2](https://opencode.ai/docs/references/), preview local `references` entries and explain how to attach aliases. For [Antigravity](https://antigravity.google/docs/projects/), show the folders for a local multi-folder project. Use the pinned CLI reads even when the working tree is accessible. Folder access doesn't enforce read-only permissions. Leave harness configuration and permission changes to the user.

## Port the Explorer once

Build the React app once with Vite and serve it from the CLI on loopback. Start with the latest brief, the existing three-pane diagram and intent inspector, and a compact sources/run panel for drift, unmapped paths, note changes, planning and copying the prompt. Keep the last successful diagram visible with a stale indicator and diagnostics when checks fail. Use named API operations, validate paths and request bodies, and check the origin of writes.

| Reference in `information-diff-explorer` | Extraction task |
| --- | --- |
| `scripts/sync-check.ts`, `web/server/repo-data.ts` | Consolidate duplicated Git probing in core. Move `COMPONENT_RULES` to the migration fixture. Remove path fallbacks and automatic upstream selection. |
| `scripts/export-model.ts`, `web/src/App.tsx` | Replace generated source imports and `npx` fallback with the installed exporter and a runtime model endpoint. |
| `web/vite.config.ts`, `web/src/components/NativeLikeC4View.tsx` | Remove the build-time `likec4:react` workspace binding. Test `createLikeC4Model` from `likec4/model` with `LikeC4ModelProvider` from `likec4/react` using the same runtime JSON as the SVG canvas. |
| `web/src/lib/likec4.ts`, `web/src/components/`, `web/server/api-middleware.ts` | Generalize view ordering, evidence and single-repo status. Reuse diagram selection, sequence views, inspector and atomic intent writes behind the local API. |
| `AGENTS.md`, `model/`, `tracking.json`, `intent-overrides.json` | Extract conventions into the skill and checks. Keep project-specific model content and history in the compatibility test. |

## Implementation order and acceptance tests

1. **Start here: scaffold and plan.** Create the package, schemas, minimal template and first CLI commands through `sync plan`. In a temporary workspace, link two small repos with overlapping filenames and no mappings. Verify two independent snapshot targets, a detected design note and zero checkpoint writes.
2. **Complete a terminal sync.** Implement pinned reads, report schema, skill, checks and finish. Run bootstrap, then a change in one repo, a cross-repo change, a document-only rationale update and a no-op. Verify the brief explains the change and links to evidence. Test a failed export, a moving branch, stale inputs and interrupted finish.
3. **Package and demo.** Install the tarball outside the tooling repo. Serve two different workspaces with the same build and verify both diagram modes. Run equivalent handoffs separately in OpenCode and Antigravity. Reopen the browser and confirm the finished brief, diagram focus and saved intent survive. Verify source checkouts are unchanged.
4. **Prove compatibility.** On a copy of this PoC, import the single checkpoint and `commitHistory` under `llama-cpp`, move `localPath` to ignored state, port the rules and preserve model IDs, legacy metadata and human overrides. Compare forward-diff results with `pnpm sync:check --json --ref <same-sha>` in the reference repo. Validate, export and perform the next sync.

**PoC exit criterion:** someone unfamiliar with the two source repos can discover how they interact, explain a subsequent change and follow it back to code or a design note without manually maintaining tracking files.

Defer full-screen TUI, remote clone management, URL ingestion, automatic harness dispatch/config writes, additional harnesses, MCP integration and static publishing until the core workflow is useful.
