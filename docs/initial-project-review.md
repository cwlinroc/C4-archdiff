# C4-archdiff initial review

**Reviewed:** `f11b28e` against [the migration plan](./plan-migrate-to-cli.md), 2026-12-16.

**Original recommendation:** Fix findings 1–5 before allowing an agent to advance checkpoints unattended or migrating a shared workspace. In temporary workspaces, I could move a checkpoint backwards, publish evidence from a future commit, and leave a successfully published run unable to finish on retry.

> **Update (2026-12-16):** Findings 1–7 were all verified as **valid** against the codebase and fixed. Regression coverage for all seven findings was added in `tests/review-findings-1-7.test.ts`.
>
> **Recheck (2026-12-17):** `56b2e6a` addressed findings 8–14. Additional tests exposed gaps in publication recovery, native diagram filtering, pagination, Git path selection and API validation. The follow-up fixes and expanded `tests/review-findings-8-14.test.ts` cover these cases. The CSS rename passed without further changes.

## Verification

- Recheck: `pnpm typecheck`, `pnpm build`, and `pnpm test` passed (19 tests in 7 files) on Linux, Node 24.22.0, pnpm 12.28.0, Git 2.53.0.
- Original review: packed the build, installed the tarball with pnpm offline in a separate directory, and ran `pnpm exec c4ad init` and `doctor` successfully, including LikeC4 validation and export.
- Reproduced the cases below with disposable Git repositories, the compiled CLI, core functions, and the loopback API. The recheck interrupted R2 after writing its model cache and before replacing `tracking.json`, then checked the running and restarted servers.
- Browser smoke test (Playwright, headless Chromium 158): selected a finding, verified the SVG focus ring, saved and reloaded a rationale, checked `recent_changes` in Explorer SVG and Native LikeC4, and finished a no-impact run. Polling cleared both views and the inspector. Separately verified that the Vite proxy accepts local same-origin planning and rejects a foreign origin.
- Not exercised: handoffs in the two harnesses or comparison with the original `information-diff-explorer` checkout. The migration test uses a synthetic fixture.

## High priority

### 1. A moving ref can roll a checkpoint backwards

`src/core/sync.ts:430–435, 476–540, 903–935`

Planning checks repository status, exports the starting model, then resolves the ref again. The second probe maps **every** non-bootstrap state to `forward-diff`, even if Git now reports tracking ahead or divergence. Freshness checks only verify that the objects exist.

**Reproduced:** With `A → B → C` and checkpoint `B`, start planning against `C`. Move the selected ref to `A` during the export. Status reports `blocked-tracking-ahead`, but the plan says `forward-diff B → A`. Both check and finish passed, replacing `B` with `A`.

**Fix:** Build the plan from one probe per alias. Require a forward range from the tracked base to the pinned target before publishing. Test ref movement during planning as well as after planning.

**Status:** Valid — Fixed. `collectWorkspaceStatus()` now probes each repository once and `planSync()` reuses those cached probes instead of re-probing after model export. Both `planSync()` and `verifyPlanFreshness()` (run by `checkSync` and `finishSync`) enforce full hex `toSha` format, tracked-checkpoint alignment, and strict forward ancestry (`isAncestor(fromSha, toSha)` with `fromSha !== toSha`). Covered by `tests/review-findings-1-7.test.ts`.

### 2. Finish can publish inputs that never passed check

`src/core/sync.ts:109–117, 544–575, 771–779, 877–901, 1175–1178, 1208–1212, 1318–1355`

The checked hashes cover the draft, staged export, and top-level `model/*.c4` only. They do not bind the plan to the check. The starting export hash is recorded but never verified, and document freshness checks the live note rather than its saved snapshot.

**Reproduced independently:**

- Changed `plan.json`'s `toSha` from `A` to an existing `B` after check. Finish advanced to `B`.
- Added `model/nested/test.c4` after check. LikeC4 exported the new element, but finish accepted the earlier export.
- Edited only the saved note. `sync read` returned the edited text with the original hash, and check passed.

**Fix:** Bind the plan and all LikeC4 inputs to the checked result. Hash the exact bytes used for validation, verify saved snapshots before use, and reject changed inputs before publishing. Cover all three cases in lifecycle tests.

**Status:** Valid — Fixed. `computeModelDirHash()` now recursively hashes all files under `model/` using raw bytes before and after LikeC4 validation/export. `checkSync` and `finishSync` hash exact bytes for `plan.json` (`planHash`), `starting-model.json` (`startingModelHash`), `staged-model.json`, and `draft-report.json`, and `readSync --doc` / `verifyPlanFreshness()` verify saved document snapshots against `doc.sha256` before use. Covered by `tests/review-findings-1-7.test.ts`.

### 3. A brief can pass with out-of-range evidence or no evidence

`src/schemas/report.ts:4–39, 68–89`; `src/core/sync.ts:938–1014, 1113–1172`; `src/core/model-diff.ts:231–239`

**Reproduced:** Plan a bootstrap at `A`, then create commit `B`. Cite a file at `B` and give a selected note a `no-architecture-impact` outcome without evidence. Check returned zero diagnostics. The published brief cited `B` while tracking recorded `A`.

Git evidence only has to exist locally; even a symbolic ref such as `HEAD` satisfies the SHA schema. Outcome evidence defaults to `[]`. Coverage uses the first matching outcome, so a second, contradictory `blocked` entry can be missed. Model evidence metadata only has to be nonempty.

**Fix:** Require exactly one outcome per selected input, with relevant evidence for each non-blocked outcome. Reject any blocked outcome. Resolve unambiguous hexadecimal IDs against the pinned snapshot or allowed range, persist stable IDs, and apply the same rules to model metadata. Check that the brief kind matches the plan.

**Status:** Valid — Fixed. `CommitEvidenceSchema`, `FileEvidenceSchema`, and `DocEvidenceSchema` now require hexadecimal IDs. `checkSync` enforces `parsed.kind === plan.kind`, exact 1-to-1 `inputOutcomes` coverage (rejecting duplicates, unexpected entries, empty/irrelevant evidence, and any `blocked` outcome), and `resolveAndVerifyEvidenceRef()` resolves commit/file SHAs and doc SHA-256 prefixes against the pinned snapshot/range (using `git rev-parse --disambiguate`) and persists full canonical IDs in `reports/<runId>.json`. `lintModelAndBrief()` applies the same evidence validation to `metadata.commit` and `metadata.document`. Covered by `tests/review-findings-1-7.test.ts`.

### 4. Interrupted publication can expose an unfinished brief or strand a finished run

`src/core/sync.ts:618–649, 1261–1305, 1338–1390, 1403–1418`; `src/server/index.ts:108–129`

`tracking.json` is meant to mark success, but retry trusts local `state.json`, and the Explorer trusts filenames in `reports/`.

| Failure injected | Observed result |
| --- | --- |
| Before replacing `tracking.json` | `listReports()` returned one brief with zero finished runs. The Explorer takes the first report as latest. |
| After replacing tracking, before replacing `state.json` | Tracking contained the run, state still said `checked`, and retry returned `RUN_STALE` because tracking had changed. |
| Remove `.archdiff/` after a normal finish | `sync show R1` returned `RUN_NOT_FOUND` despite the tracked report and history. Even with the cache, `show` returns a path rather than the brief. |

**Fix:** Under the finish lock, consult tracked history first. If the run is published, validate and return its report, repairing local state if needed. List finished reports in tracking order and support `show` from tracked history alone. Test both interruption points and a fresh clone. The current lock-contention test does not simulate interrupted publication.

**Status:** Valid — Fixed. `finishSync()` acquires `.archdiff/finish.lock` first and consults `tracking.json` before local `state.json`; if the run is already recorded in `tracking.runs`, it validates the published report, repairs local `state.json` (and `model-cache.json` if missing), and returns `alreadyFinished: true`. `listReports()` reads reports in reverse `tracking.runs` order, `collectWorkspaceStatus()` excludes tracked finished runs from `activeRun`, and `showSync()` / `GET /api/runs/:id` fall back to `tracking.runs` + `reports/<runId>.json` when `.archdiff/` is absent. Covered by `tests/review-findings-1-7.test.ts`.

### 5. Default legacy migration can overwrite instructions and expose local paths

`src/cli/commands/ui.ts:11–15`; `src/core/migrate.ts:81–117, 135–168, 170–194`

**Reproduced:** Migrate in place with an existing `AGENTS.md` and a `.gitignore` containing only `node_modules/`. The instructions were replaced, and `git status -uall` listed `.archdiff/local.json` and the model cache. A normal `git add -A` would include the absolute checkout path. An existing `package.json` also receives no CLI pin.

Migration writes config and tracking before validating overrides or exporting the model. A late failure can leave a partially converted workspace. With `--dest`, the only conflict checked is `archdiff.config.json`.

**Fix:** Default to a fresh destination or require explicit in-place selection. Validate inputs and stage the result before replacing files. Preserve user instructions, merge ignore rules and dependency pins, and verify `git check-ignore .archdiff/local.json` in a fixture with existing files.

**Status:** Valid — Fixed. `migrateLegacyWorkspace()` and `c4ad migrate legacy` now require explicit `--dest <dir>` or `--in-place` (rejecting omitted target and non-empty destinations), validate `tracking.json`, `intent-overrides.json`, `package.json`, schemas, and the LikeC4 model export before writing any files, stage `--dest` migrations before renaming, preserve existing `AGENTS.md` content, merge `.gitignore` rules (`.archdiff/`, `node_modules/`), and pin `c4-archdiff` in `package.json`. Covered by `tests/review-findings-1-7.test.ts`.

### 6. Model changes and removals can disappear from the brief

`src/core/model-diff.ts:31–84, 103–142, 199–240`; `src/core/sync.ts:557–559`

**Reproduced with exported model data:** Changing only an element description produced an empty diff. Removing an element while omitting it from `changedModelIds.removed` produced no lint error. The fingerprint compares only title, tags and metadata. The linter checks declared removals but never requires actual removals to be declared.

Additionally, adding one new alias makes the entire run `bootstrap`, disabling change metadata checks even for established aliases with forward changes.

**Fix:** Compare meaningful model properties, including kind, description, technology and relationship endpoints. Reconcile actual and reported changes in both directions. Limit bootstrap exemptions to baseline items; test a mixed bootstrap/forward run.

**Status:** Valid — Fixed. `diffExportedModels()` now compares `kind`, `title`, `summary`, `description`, `technology`, `tags`, `links`, normalized `metadata`, and relation `source`/`target` endpoints. `lintModelAndBrief()` reconciles actual vs. reported `added`/`modified`/`removed` IDs in both directions, and in mixed bootstrap/forward-diff runs limits bootstrap exemptions to baseline items while enforcing diff tags, metadata, and removal reporting on forward-diff changes. Covered by `tests/review-findings-1-7.test.ts`.

### 7. Large JSON responses can be truncated while returning success

`src/cli/output.ts:5–15, 34–53`; `src/cli/commands/sync.ts:198–204`; `src/cli/index.ts:13–27`

**Reproduced:** Piping `sync read R1 --doc big.md --json` for a 1,200,000-byte note returned only 146,176 bytes and exit 0. JSON parsing failed inside the content string. `process.exit()` runs immediately after an asynchronous stdout write. The exact cutoff depends on the pipe.

Two smaller automation failures also reproduced: a missing draft returned exit 4 with top-level `ok: true` and `data.ok: false`; omitting required `--repo` from `sync diff --json` returned exit 1 with no JSON.

**Fix:** Let stdout drain before termination. Make envelope success agree with the operation, route Commander errors through the versioned envelope, and distinguish invalid input, stale runs and failed validation. Test a large response through a pipe.

**Status:** Valid — Fixed. `src/cli/output.ts` awaits stream write callbacks before setting `process.exitCode` (removing immediate `process.exit()`), `printJsonResult()` sets `ok: exitCode === EXIT_CODES.OK`, `checkSync()` distinguishes stale/blocked (`3`) from validation failure (`4`), and `src/cli/index.ts` uses `program.exitOverride()` / `configureOutput()` to route Commander usage errors through `handleCliError()` with `CLI_INVALID_USAGE` (`2`). Covered by `tests/review-findings-1-7.test.ts`.

## Other correctness and usability findings

| Finding | Evidence and impact | Suggested fix | Status |
| --- | --- | --- | --- |
| **8. Explorer can replace the last good diagram with a failed draft.** `src/core/likec4.ts`, `src/core/sync.ts`, `src/server/index.ts`, `web/src/App.tsx` | After a failed R2 check, the API showed the R2 title beside R1. The recheck also found this mismatch after an interrupted finish. View-only edits went undetected. | Keep finished exports separate from previews, check publication against tracking, and avoid repeated exports on unchanged polls. | **Valid — Fixed.** New tracking entries record the model directory and export hashes. The server verifies cached, staged and rebuilt exports, retains a fallback through publication, and serves drafts separately at `?mode=preview`. The Explorer requests the revision associated with its brief and displays stale-model and active-run diagnostics. |
| **9. Old tags appear as latest changes.** `web/src/lib/likec4.ts`, `web/src/App.tsx`, `web/src/components/DiagramCanvas.tsx` | A no-impact report showed old changes. The first fix scoped the SVG view, but native LikeC4 still received the original tagged graph and colors. | Use the latest finished IDs in both modes, including an empty change set. | **Valid — Fixed.** Both renderers use the scoped `recent_changes` graph. The native model also clears historical change styling. Tag fallback applies only before the first finished run. Tested with a real export and a subsequent no-impact finish. |
| **10. Pagination skips evidence.** `src/core/git.ts`, `src/cli/commands/sync.ts`, `skills/archdiff-sync/SKILL.md` | A 256-byte patch page reported 38 lines but delivered 8. Plain output also inserted newlines mid-line, and a tiny byte limit could be exceeded. | Count delivered content and support exact continuation. | **Valid — Fixed.** Files and patches preserve the original text across pages. The CLI sends continuation hints to stderr. A limit too small for the next UTF-8 character returns `PAGE_TOO_SMALL`. Tree listings can resume beyond the 500-entry cap with `--cursor`. |
| **11. Git reads can change the index or return unusable names.** `src/core/git.ts`, `src/core/mapping.ts`, `src/schemas/run.ts` | A timestamp-only change caused Git to replace `.git/index`. The escaped name for `café.txt` failed on read. Paths such as `[x].ts` can also select the wrong file when treated as Git patterns. | Disable optional locks and lazy fetching. Preserve literal paths and both sides of renames. | **Valid — Fixed.** Git reads disable optional locks and lazy fetching. Status, tree and name-status parsing use NUL delimiters. Tree and diff paths are literal, file reads use `cat-file blob`, and rename mapping retains `previousPath`. |
| **12. Selectors can broaden a review.** `src/core/sync.ts`, `src/schemas/api.ts`, `src/cli/commands/sync.ts` | `sync plan --repo api` included an unrelated note. An unmatched component returned the full patch. The first fix still exposed unrelated unmapped files and diff statistics, and path-only patches used different matching rules. | Make repository-only selection explicit and distinguish no filter from zero matches. | **Valid — Fixed.** `--repo` excludes notes unless `--docs` is specified. Summaries and patches use the same matched paths, including both ends of renames. Zero matches yield empty results. Tests verify that unrelated checkpoints stay unchanged. |
| **13. The API accepts malformed planning requests and does not enforce loopback.** `src/server/index.ts`, `src/schemas/api.ts`, `web/vite.config.ts` | Invalid JSON created a run. Empty bodies still triggered default planning after the first fix. The server also accepted different loopback names for `Origin` and `Host`. | Validate the request before planning and restrict writes to the listener’s origin. | **Valid — Fixed.** Send `{}` for default planning. Empty or malformed JSON, unknown keys and empty repository lists return HTTP 400. The server binds on loopback, validates API hosts and ports, and requires any supplied write origin to match the request host exactly. |
| **14. Two CSS files differ only by case.** `web/src/main.tsx`, `web/src/App.tsx` | `web/src/app.css` defines global styles while `web/src/App.css` defines the layout. A case-insensitive checkout cannot represent both reliably. | Rename them to distinct names such as `global.css` and `layout.css`. | **Valid — Fixed.** Renamed `web/src/app.css` to `web/src/global.css` and `web/src/App.css` to `web/src/layout.css`, updated imports in `web/src/main.tsx` and `web/src/App.tsx`, and updated `AGENTS.md`. |

**Compatibility note for finding 8:** For runs published before the tracked hashes were added, the Explorer can use the checked local run state or matching cache metadata. Without either, it returns `MODEL_UNAVAILABLE` and HTTP 503 for the diagram until a verified export is available. The brief and explicit preview remain accessible.

## Acceptance tests still needed

- **Clean install and build:** `tests/package-tarball.test.ts:20–38` extracts the package and symlinks the tooling checkout's dependencies. Install into an isolated consumer in CI and invoke its actual `c4ad` bin. Build first: `tests/helpers.ts:8–9` runs ignored `dist/` output. `init` also omits the planned workspace `pnpm-lock.yaml` (`src/core/workspace.ts:187–198, 276–289`).
- **Reader workflow:** Automate the Chromium smoke test above in CI and run the handoff separately in both target harnesses.
- **Legacy parity:** `tests/legacy-migration.test.ts:14–143` stops after planning against one synthetic rule. Compare a copy of the real fixture at the same SHA, then check and finish the next run. Verify legacy history, mappings, metadata, overrides and ignored paths after publication.
