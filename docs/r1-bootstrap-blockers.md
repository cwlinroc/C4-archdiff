# R1 Bootstrap Blockers & Friction Log

**Source:** `../c4ad-sandbox-opencode/docs/blocker/R1-bootstrap.md` (Run `R1` bootstrap against `opencode` at `ba0ee83b7db7f42bc10faafbe46479f1ff80b31b`).

Run `R1` completed cleanly after workarounds (`c4ad sync check R1` and `c4ad sync finish R1` both exited `0`), so there were no unrecoverable hard blockers. However, the session encountered 3 significant workflow/CLI issues and 1 minor diagnostic UX issue.

> **Update (2026-12-17):** All 4 issues have been fixed and covered by regression tests in `tests/r1-bootstrap-blockers.test.ts`. Verified with `pnpm typecheck`, `pnpm build`, and `pnpm test` (8 test files, 23 tests passed).

---

## 1. Undocumented `ChangeBriefSchema` fields in `archdiff-sync/SKILL.md` (High Friction)

- **Status:** Fixed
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

---

## 2. `c4ad sync read --tree` lacks depth/directory filtering on large monorepos (Medium Friction)

- **Status:** Fixed
- **Area:** `c4ad sync read R1 --repo opencode --tree --json`
- **Observed:**
  - The `opencode` repository has `17,563` entries.
  - `--tree` always returns flat blob entries capped at `500` entries per page (even when passing `--max-lines 2000`), requiring 36 sequential paginated CLI calls just to enumerate top-level packages and services during bootstrap.
- **Fix:**
  - Extended `listTreeAtSha` (`src/core/git.ts`), `readSync` (`src/core/sync.ts`), and `c4ad sync read` (`src/cli/commands/sync.ts`) with `--depth <n>` and `--dirs-only` flags (using `git ls-tree -r -t -z` / `-d -z` and relative depth filtering under optional `--path`).
  - Raised the `--tree` `--max-lines` page-size cap from `500` to `5000` (while keeping the default at `500` entries per page).
  - Documented `--tree --dirs-only --depth 2` and the `5000` cap in `skills/archdiff-sync/SKILL.md`, `templates/minimal/AGENTS.md`, and `README.md`.

---

## 3. Sandbox isolation produces misleading `REPO_PATH_NOT_FOUND` / `MISSING_REPO_CHECKOUT` / `RUN_STALE` errors (Environment / Error-Messaging Blocker)

- **Status:** Fixed
- **Area:** `c4ad sync read`, `c4ad sync check`, and `c4ad sync finish`
- **Observed:**
  - When invoked inside a workspace-scoped sandbox, `c4ad` cannot access the linked `opencode` checkout outside the workspace and reports:
    `Local checkout for "opencode" is missing. Next: Relink with "c4ad repo relink opencode <path>".`
  - Even after `sync plan` pinned the run, `sync check` and `sync finish` still required host access to the linked checkout and failed with `MISSING_REPO_CHECKOUT` / `RUN_STALE` inside the sandbox.
- **Fix:**
  - Added `checkLocalRepoCheckout` and `blocked-inaccessible-repo` (`src/core/git.ts`, `src/schemas/api.ts`) using `fs.statSync` + `fs.accessSync(..., R_OK | X_OK)` to distinguish `EACCES`/`EPERM` permission/sandbox denials (`REPO_PATH_INACCESSIBLE` / `REPO_CHECKOUT_INACCESSIBLE`) from missing paths.
  - When a linked checkout path is outside the workspace root (`isOutsideWorkspace`), `probeRepo`, `diffSync`, `readSync`, `verifyPlanFreshness`, `resolveAndVerifyEvidenceRef`, and `finishSync` now surface workspace-scoped sandbox guidance instead of telling the user only to `c4ad repo relink`, and `checkSync` deduplicates repeated checkout diagnostics for the same repo.
  - Documented in `skills/archdiff-sync/SKILL.md` and `templates/minimal/AGENTS.md` that `c4ad sync read/diff/check/finish` require read-only access to linked source checkouts outside the workspace.
  - Retained live read-only Git checkout verification in `sync check` and `sync finish` to preserve integrity checks (`isAncestor`, `gitObjectExists`, short SHA disambiguation, and `file` evidence path verification).

---

## 4. Top-level `error` object in `c4ad sync check --json` only surfaces the first diagnostic (Minor UX Friction)

- **Status:** Fixed
- **Area:** `c4ad sync check R1 --json`
- **Observed:**
  - When both `MISSING_REPO_CHECKOUT` and `INVALID_DRAFT_REPORT` occurred in the same check run, top-level `error.code` was `RUN_STALE` and `error.nextAction` only mentioned relinking, requiring inspection of `data.state.diagnostics` to see the schema error.
- **Fix:**
  - Added `summarizeCheckError` (`src/core/sync.ts`) and wired it into `c4ad sync check --json` (`src/cli/commands/sync.ts`).
  - When mixed stale/checkout and validation diagnostics fail together, top-level `error.code` is `CHECK_FAILED_MULTIPLE`, `error.message` lists the failing diagnostic codes, and `error.nextAction` aggregates distinct remediation steps across categories. Pure checkout failures surface `REPO_CHECKOUT_INACCESSIBLE` or `MISSING_REPO_CHECKOUT`, pure stale runs surface `RUN_STALE`, and pure validation failures surface `VALIDATION_FAILED`.
