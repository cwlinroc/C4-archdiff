# R1 Bootstrap Blockers & Friction Log

**Source:** `../c4ad-sandbox-opencode/docs/blocker/R1-bootstrap.md` (Run `R1` bootstrap against `opencode` at `ba0ee83b7db7f42bc10faafbe46479f1ff80b31b`).

Run `R1` completed cleanly after workarounds (`c4ad sync check R1` and `c4ad sync finish R1` both exited `0`), so there were no unrecoverable hard blockers. However, the session encountered 3 significant workflow/CLI issues and 1 minor diagnostic UX issue.

> **Staged review (2026-12-18):** All 10 review findings below were confirmed valid against the codebase, fixed, and covered by regression tests in `tests/r1-bootstrap-blockers.test.ts`. `pnpm typecheck`, `pnpm build`, and `pnpm test` passed (8 files, 26 tests). The R1 tree query now takes one page, bounded-depth tree reads walk without `-r`, large listings stream without hitting the 20 MiB buffer limit, template writes are confined to the canonical run directory, and inaccessible Git metadata/worktrees are distinguished from missing history.
>
> Verification used read-only queries against the original R1 snapshot and disposable workspaces for writes, permission changes, and lifecycle tests. The original sandbox itself was not recreated.

---

## 1. Undocumented `ChangeBriefSchema` fields in `archdiff-sync/SKILL.md` (High Friction)

- **Status:** Fixed. Schema guidance, template write safety, run-state enforcement, and deletion evidence are all implemented and tested.
- **Area:** `c4ad sync check R1 --json` vs `.agents/skills/archdiff-sync/SKILL.md` (Step 4)
- **Observed:**
  - `SKILL.md` describes `draft-report.json` at a high level but omits exact Zod schema field names and union discriminators.
  - This caused 3 validation round-trips (`INVALID_DRAFT_REPORT` twice, `MISSING_OUTCOME_EVIDENCE` once):
    - `inputOutcomes[*]` requires `inputType` (`"repo" | "doc"`), `id` (not `alias`), `reason`, and a non-empty `evidence` array when `status` is `"updated"`.
    - `findings[*]` requires `kind` (`"architecture-overview" | "behavior-change" | "interface-change" | "rationale-update" | "removal" | "no-impact"`).
    - `findings[*].evidence[*]` uses discriminator `kind` (`"commit" | "file" | "doc"`, not `type`), and `kind: "file"` requires `repo`, `sha`, and `path`.
- **Fix:**
  - Documented the exact `ChangeBriefSchema`, `InputOutcomeSchema`, `FindingSchema`, and `EvidenceRefSchema` fields, enums, and a complete JSON example in `skills/archdiff-sync/SKILL.md` (and noted `c4ad sync template` in `templates/minimal/AGENTS.md` and `README.md`).
  - Added `c4ad sync template <runId> [--write] [--force]` (`buildDraftReportTemplate` in `src/core/sync.ts`, registered in `src/cli/commands/sync.ts`) to generate a pre-populated starter `draft-report.json` skeleton for any planned run.
  - Updated `checkSync` (`src/core/sync.ts`) to format `ZodError` paths concisely (`<field>: <message>`) and include `c4ad sync template <runId>` in `nextAction`.

### Review findings

- **Valid — Fixed:** `assertValidRunId` and `buildDraftReportTemplate` (`src/core/sync.ts`) validate `runId` (`^R\d+$`), require `plan.runId === runId` and `plan.draftReportPath === ".archdiff/runs/<runId>/draft-report.json"`, and `resolveCanonicalDraftWriteTarget` verifies realpath/non-symlink confinement for `.archdiff`, `.archdiff/runs`, `.archdiff/runs/<runId>`, and `draft-report.json` before writing. Tested in `tests/r1-bootstrap-blockers.test.ts` (`--write` and `--write --force` leave unrelated targets untouched).
- **Valid — Fixed:** `buildDraftReportTemplate` (`src/core/sync.ts`) consults `tracking.json` first and rejects `--write` on finished runs with `RUN_ALREADY_FINISHED` (even if local `state.json` is stale), resets `checked` runs back to `planned` before writing the new draft, and keeps stdout previews available without `--write`. Tested in `tests/r1-bootstrap-blockers.test.ts`.
- **Valid — Fixed:** `buildDraftReportTemplate` (`src/core/sync.ts`) checks `firstChange.status.startsWith('D')` and emits `fromSha` file evidence (or commit evidence if `fromSha` is absent). Tested with a deletion-only diff followed by `sync check` in `tests/r1-bootstrap-blockers.test.ts`.
- **Valid — Fixed:** Updated `skills/archdiff-sync/SKILL.md` (Step 4) to note that `sync template` pre-populates `inputOutcomes[*].status` with `"updated"` as a starting placeholder, restored `"blocked"` / `"no-architecture-impact"` guidance, and documented that bootstrap/mixed runs require at least one `coverage.limits` entry (`MISSING_COVERAGE_LIMITS`). Added an **Updating Existing Workspaces** section to `README.md` explaining how to diff/merge shipped instructions into existing workspaces.

---

## 2. `c4ad sync read --tree` lacks depth/directory filtering on large monorepos (Medium Friction)

- **Status:** Fixed. Bounded-depth tree walking, streaming pagination, path normalization, and submodule filtering are implemented and tested.
- **Area:** `c4ad sync read R1 --repo opencode --tree --json`
- **Observed:**
  - The `opencode` repository has `17,563` entries.
  - `--tree` always returns flat blob entries capped at `500` entries per page (even when passing `--max-lines 2000`), requiring 36 sequential paginated CLI calls just to enumerate top-level packages and services during bootstrap.
- **Fix:**
  - Extended `listTreeAtSha` (`src/core/git.ts`), `readSync` (`src/core/sync.ts`), and `c4ad sync read` (`src/cli/commands/sync.ts`) with `--depth <n>` and `--dirs-only` flags (using `git ls-tree -r -t -z` / `-d -z` and relative depth filtering under optional `--path`).
  - Raised the `--tree` `--max-lines` page-size cap from `500` to `5000` (while keeping the default at `500` entries per page).
  - Documented the flags in the skill, workspace instructions, and README. The skill and CLI help specify the `5000` cap.

### Review findings

- **Verified on R1:** `--tree` returned 500 of 17,563 entries. `--tree --dirs-only --depth 2` returned all 71 matching directories in one page. `--max-lines 6000` returned 5,000 entries with cursor `5000:0`.
- **Valid — Fixed:** `listTreePageAtSha` and `streamGitLsTree` (`src/core/git.ts`) walk bounded `--depth` levels with non-recursive `ls-tree` calls and stream `ls-tree` output via a temporary file in 64 KiB chunks, returning only the requested page while counting total matches; `readSync` (`src/core/sync.ts`) consumes `listTreePageAtSha` directly. Verified on a synthetic >20 MiB directory tree in `tests/r1-bootstrap-blockers.test.ts` without `ENOBUFS`.
- **Valid — Fixed:** `normalizeGitSubPath` (`src/core/git.ts`) and `matchesPathFilter` (`src/core/sync.ts`) normalize `.` and repeated separators once via `path.posix.normalize` for both Git and relative-depth filtering. Tested in `tests/r1-bootstrap-blockers.test.ts`.
- **Valid — Fixed:** `listTreePageAtSha` (`src/core/git.ts`) filters to `entry.type === 'tree'` when `dirsOnly` is set before counting and paginating, excluding `160000 commit` submodule entries. Tested with a submodule fixture in `tests/r1-bootstrap-blockers.test.ts`.

---

## 3. Sandbox isolation produces misleading `REPO_PATH_NOT_FOUND` / `MISSING_REPO_CHECKOUT` / `RUN_STALE` errors (Environment / Error-Messaging Blocker)

- **Status:** Fixed. Git metadata/worktree traversal checks, Git stderr access-error preservation, and alias-keyed checkout deduplication are implemented and tested (live read-only Git access is still required).
- **Area:** `c4ad sync read`, `c4ad sync check`, and `c4ad sync finish`
- **Observed:**
  - When invoked inside a workspace-scoped sandbox, `c4ad` cannot access the linked `opencode` checkout outside the workspace and reports:
    `Local checkout for "opencode" is missing. Next: Relink with "c4ad repo relink opencode <path>".`
  - Even after `sync plan` pinned the run, `sync check` and `sync finish` still required host access to the linked checkout and failed with `MISSING_REPO_CHECKOUT` / `RUN_STALE` inside the sandbox.
- **Fix:**
  - Added `checkLocalRepoCheckout` and `blocked-inaccessible-repo` (`src/core/git.ts`, `src/schemas/api.ts`) using `fs.statSync` + `fs.accessSync(..., R_OK | X_OK)` to distinguish `EACCES`/`EPERM` permission/sandbox denials (`REPO_PATH_INACCESSIBLE` / `REPO_CHECKOUT_INACCESSIBLE`) from missing paths.
  - When an external checkout root appears missing, `probeRepo`, `diffSync`, `readSync`, `verifyPlanFreshness`, `resolveAndVerifyEvidenceRef`, and `finishSync` now mention workspace-scoped sandboxes alongside relinking. `checkSync` deduplicates checkout diagnostics with the same code and target.
  - Documented in `skills/archdiff-sync/SKILL.md` and `templates/minimal/AGENTS.md` that `c4ad sync read/diff/check/finish` require read-only access to linked source checkouts outside the workspace.
  - Retained live read-only Git checkout verification in `sync check` and `sync finish` to preserve integrity checks (`isAncestor`, `gitObjectExists`, short SHA disambiguation, and `file` evidence path verification).

### Review findings

- **Valid — Fixed:** `checkLocalRepoCheckout` (`src/core/git.ts`) checks `R_OK | X_OK` traversal on `.git`, resolves `.git` `gitdir:` worktree files and `commondir`, and checks `objects`, `objects/pack`, `objects/info`, `refs`, `HEAD`, `packed-refs`, and `config`. `runGitRaw`, `tryRunGitDetailed`, `checkGitObject`, `checkIsAncestor`, `disambiguateCommitPrefixDetailed`, `probeRepo`, `readFileAtSha`, `diffSync`, `readSync`, `verifyPlanFreshness`, `resolveCommitAgainstAllowed`, and `resolveAndVerifyEvidenceRef` preserve `EACCES`/`EPERM` permission failures separately from missing objects. Tested as non-root with `.git` `0444`, `.git/objects` `0000`, loose object `0000`, worktree, and genuine missing history in `tests/r1-bootstrap-blockers.test.ts`.
- **Valid — Fixed:** `lintModelAndBrief` (`src/core/model-diff.ts`) retains the original `diag` (with `target: alias`) when `verifyEvidence` returns `MISSING_REPO_CHECKOUT` or `REPO_CHECKOUT_INACCESSIBLE` instead of overwriting `target` with the model element ID, so `checkSync` deduplicates to one diagnostic per repo alias across outcomes, findings, and model metadata. Tested in `tests/r1-bootstrap-blockers.test.ts`.

---

## 4. Top-level `error` object in `c4ad sync check --json` only surfaces the first diagnostic (Minor UX Friction)

- **Status:** Fixed. Grouped checkout remediation and per-category `nextAction` slot reservation are implemented and tested.
- **Area:** `c4ad sync check R1 --json`
- **Observed:**
  - When both `MISSING_REPO_CHECKOUT` and `INVALID_DRAFT_REPORT` occurred in the same check run, top-level `error.code` was `RUN_STALE` and `error.nextAction` only mentioned relinking, requiring inspection of `data.state.diagnostics` to see the schema error.
- **Fix:**
  - Added `summarizeCheckError` (`src/core/sync.ts`) and wired it into `c4ad sync check --json` (`src/cli/commands/sync.ts`).
  - When mixed stale/checkout and validation diagnostics fail together, top-level `error.code` is `CHECK_FAILED_MULTIPLE`, `error.message` lists up to five failing diagnostic codes, and `error.nextAction` includes up to three distinct actions. Pure checkout failures surface `REPO_CHECKOUT_INACCESSIBLE` or `MISSING_REPO_CHECKOUT`, pure stale runs surface `RUN_STALE`, and pure validation failures surface `VALIDATION_FAILED`.

### Review finding

- **Valid — Fixed:** `summarizeCheckError` (`src/core/sync.ts`) groups multiple `MISSING_REPO_CHECKOUT` diagnostics by remedy (sandbox-aware vs local relink) and reserves one `nextAction` slot per failing category (checkout, stale, validation) before filling up to 3 actions. Tested with three missing external repos and `{}` draft in `tests/r1-bootstrap-blockers.test.ts`.
