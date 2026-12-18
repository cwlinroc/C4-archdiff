import { InvalidArgumentError, type Command } from 'commander';
import {
  buildDraftReportTemplate,
  checkSync,
  diffSync,
  finishSync,
  planSync,
  readSync,
  showSync,
  summarizeCheckError
} from '../../core/sync.js';
import { findWorkspaceRoot } from '../../core/workspace.js';
import { handleCliError, printJsonResult, printJsonSuccess, writeStreamAndDrain } from '../output.js';

function collectValues(val: string, prev: string[]): string[] {
  return [...prev, val];
}

function parseIntOption(val: string): number {
  if (!/^\d+$/.test(val) || !Number.isSafeInteger(Number(val))) {
    throw new InvalidArgumentError(`Expected a nonnegative integer, got "${val}".`);
  }
  return Number.parseInt(val, 10);
}

function parsePositiveIntOption(val: string): number {
  const n = parseIntOption(val);
  if (!n) throw new InvalidArgumentError('Expected a positive integer.');
  return n;
}

export function registerSyncCommands(program: Command): void {
  const sync = program.command('sync').description('Plan, inspect, check, and finish architecture sync runs');

  sync
    .command('plan')
    .description('Pin changed repos and docs into a new immutable sync run')
    .option('--repo <alias>', 'Restrict run to specific repository alias(es) only (repeatable; add --docs to also include docs)', collectValues, [])
    .option('--docs', 'Include docs only (when no --repo is given) or include docs with selected repos')
    .action(async (opts: { repo: string[]; docs?: boolean }) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = planSync(root, {
          repos: opts.repo.length > 0 ? opts.repo : undefined,
          docsOnly: Boolean(opts.docs)
        });
        if (jsonMode) {
          await printJsonSuccess('sync plan', result);
          return;
        }

        if (result.noOp || !result.plan) {
          console.log(result.reason ?? 'No changes to sync.');
          return;
        }

        const p = result.plan;
        console.log(`Planned run ${p.runId} (${p.kind})`);
        for (const r of p.repos) {
          console.log(
            `  - repo ${r.alias}: ${r.mode} (${r.fromSha ? r.fromSha.slice(0, 9) : 'none'} -> ${r.toSha.slice(0, 9)}, ${r.commits.length} commits, ${r.changedFiles.length} files, ${r.unmappedFiles.length} unmapped)`
          );
        }
        for (const d of p.docs) {
          console.log(`  - doc ${d.path}: ${d.status}`);
        }
        console.log('\nPaste this prompt into OpenCode or Antigravity:');
        console.log(`\n${p.prompt}\n`);
        if (result.handoff) {
          console.log(`Workspace: ${result.handoff.workspaceRoot}`);
          if (result.handoff.openCodeV2ReferencesPreview.length > 0) {
            console.log('OpenCode V2 references preview:');
            for (const ref of result.handoff.openCodeV2ReferencesPreview) {
              console.log(`  - ${ref.alias}: ${ref.path}`);
            }
          }
          console.log('Antigravity multi-folder setup:');
          for (const folder of result.handoff.antigravityWorkspaceFolders) {
            console.log(`  - ${folder}`);
          }
        }
      } catch (err) {
        await handleCliError('sync plan', err, jsonMode);
      }
    });

  sync
    .command('show <runId>')
    .description('Show run plan, current state, evidence paths, and next action')
    .action(async (runId: string) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = showSync(root, runId);
        if (jsonMode) {
          await printJsonSuccess('sync show', result);
          return;
        }

        const kind = result.plan?.kind ?? result.trackedRun?.kind ?? 'unknown';
        console.log(`Run ${result.runId} [${result.state.status}] (${kind})`);
        if (result.plan) {
          console.log(`Draft report path: ${result.plan.draftReportPath}`);
          console.log(`Starting model   : ${result.plan.startingModelPath}`);
        }
        if (result.brief) {
          console.log(`Headline         : ${result.brief.headline}`);
        }
        if (result.publishedReportPath) {
          console.log(`Published report : ${result.publishedReportPath}`);
        }
        console.log(`Next             : ${result.nextAction}`);
      } catch (err) {
        await handleCliError('sync show', err, jsonMode);
      }
    });

  sync
    .command('diff <runId>')
    .description('Show pinned diff summary or bounded patch for a repository in a run')
    .requiredOption('--repo <alias>', 'Repository alias in the run')
    .option('--patch', 'Return unified diff patch instead of file summary')
    .option('--path <file>', 'Filter diff to specific path(s)', collectValues, [])
    .option('--component <id>', 'Filter diff to files mapped to a C4 component ID')
    .option('--offset <n>', 'Line offset for patch pagination', parseIntOption)
    .option('--max-lines <n>', 'Max lines to return', parsePositiveIntOption)
    .option('--max-bytes <n>', 'Max bytes to return', parsePositiveIntOption)
    .option('--cursor <cursor>', 'Continuation cursor returned by a previous truncated page')
    .action(
      async (
        runId: string,
        opts: {
          repo: string;
          patch?: boolean;
          path: string[];
          component?: string;
          offset?: number;
          maxLines?: number;
          maxBytes?: number;
          cursor?: string;
        }
      ) => {
        const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
        const jsonMode = Boolean(globalOpts.json);
        try {
          const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
          const result = diffSync(root, runId, {
            repo: opts.repo,
            patch: opts.patch,
            paths: opts.path.length > 0 ? opts.path : undefined,
            component: opts.component,
            offset: opts.offset,
            maxLines: opts.maxLines,
            maxBytes: opts.maxBytes,
            cursor: opts.cursor
          });
          if (jsonMode) {
            await printJsonSuccess('sync diff', result);
            return;
          }

          if ('patch' in result) {
            if (result.patch) {
              process.stdout.write(result.patch);
            }
            if (result.truncated) {
              if (result.nextOffset !== null) {
                console.error(
                  `\n[truncated after ${result.returnedLines} line(s) (${result.returnedBytes} bytes); pass --offset ${result.nextOffset} or --cursor ${result.nextCursor} to continue]`
                );
              } else {
                console.error(
                  `\n[truncated mid-line (${result.returnedBytes} bytes); pass --cursor ${result.nextCursor} to continue]`
                );
              }
            }
          } else {
            console.log(`Diff ${result.alias} (${result.mode}) ${result.fromSha ?? 'none'}..${result.toSha}`);
            console.log(result.diffStat || '(no diff stat)');
          }
        } catch (err) {
          await handleCliError('sync diff', err, jsonMode);
        }
      }
    );

  sync
    .command('read <runId>')
    .description('Read pinned repository tree/files or snapshotted design notes for a run')
    .option('--repo <alias>', 'Repository alias in the run')
    .option('--path <file>', 'File or directory path inside the repository')
    .option('--tree', 'List repository file tree at pinned SHA')
    .option('--depth <n>', 'Max directory depth when listing tree entries', parsePositiveIntOption)
    .option('--dirs-only', 'List directories only when listing tree entries')
    .option('--doc <relPath>', 'Read snapshotted document from docs/context/')
    .option('--start-line <n>', '1-based starting line', parsePositiveIntOption)
    .option('--max-lines <n>', 'Max file lines or tree entries to read (tree default: 500, max: 5000)', parsePositiveIntOption)
    .option('--max-bytes <n>', 'Max file bytes to read', parsePositiveIntOption)
    .option('--cursor <cursor>', 'Continuation cursor returned by a previous truncated page')
    .action(
      async (
        runId: string,
        opts: {
          repo?: string;
          path?: string;
          tree?: boolean;
          depth?: number;
          dirsOnly?: boolean;
          doc?: string;
          startLine?: number;
          maxLines?: number;
          maxBytes?: number;
          cursor?: string;
        }
      ) => {
        const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
        const jsonMode = Boolean(globalOpts.json);
        try {
          const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
          const result = readSync(root, runId, opts);
          if (jsonMode) {
            await printJsonSuccess('sync read', result);
            return;
          }

          if ('entries' in result) {
            for (const entry of result.entries) {
              console.log(`${entry.type}\t${entry.path}`);
            }
            if (result.truncated) {
              console.error(`[truncated: showing ${result.entries.length} of ${result.totalEntries} entries; pass --cursor ${result.nextCursor} to continue]`);
            }
          } else {
            if (result.content) {
              process.stdout.write(result.content);
            }
            if ('nextStartLine' in result && result.truncated) {
              if (result.nextStartLine !== null) {
                console.error(
                  `\n[truncated after ${result.returnedLines} line(s) (${result.returnedBytes} bytes); pass --start-line ${result.nextStartLine} or --cursor ${result.nextCursor} to continue]`
                );
              } else {
                console.error(
                  `\n[truncated mid-line (${result.returnedBytes} bytes); pass --cursor ${result.nextCursor} to continue]`
                );
              }
            }
          }
        } catch (err) {
          await handleCliError('sync read', err, jsonMode);
        }
      }
    );

  sync
    .command('template <runId>')
    .description('Generate a starter draft-report.json skeleton for a planned run')
    .option('--write', 'Write the starter template to the run draftReportPath')
    .option('--force', 'Overwrite an existing draft-report.json when used with --write')
    .action(async (runId: string, opts: { write?: boolean; force?: boolean }) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = buildDraftReportTemplate(root, runId, {
          write: Boolean(opts.write),
          force: Boolean(opts.force)
        });
        if (jsonMode) {
          await printJsonSuccess('sync template', result);
          return;
        }

        if (result.written) {
          console.log(`Wrote starter draft report template to ${result.draftReportPath}`);
        } else {
          await writeStreamAndDrain(process.stdout, `${JSON.stringify(result.template, null, 2)}\n`);
        }
      } catch (err) {
        await handleCliError('sync template', err, jsonMode);
      }
    });

  sync
    .command('check <runId>')
    .description('Validate LikeC4 model, staged export, draft brief, and traceability rules')
    .action(async (runId: string) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = checkSync(root, runId);
        const exitCode = result.exitCode;
        if (jsonMode) {
          await printJsonResult(
            'sync check',
            result,
            exitCode,
            result.ok ? undefined : summarizeCheckError(runId, result.diagnostics, exitCode)
          );
          return;
        }

        if (result.ok) {
          console.log(`Check passed for run ${runId}.`);
          console.log(`Next: run "c4ad sync finish ${runId}"`);
        } else {
          console.error(`Check failed for run ${runId} with ${result.diagnostics.length} diagnostic(s):`);
          for (const d of result.diagnostics) {
            console.error(`  - [${d.code}] ${d.message}`);
            if (d.nextAction) console.error(`    Next: ${d.nextAction}`);
          }
        }
        process.exitCode = exitCode;
      } catch (err) {
        await handleCliError('sync check', err, jsonMode);
      }
    });

  sync
    .command('finish <runId>')
    .description('Publish the checked brief and atomically advance tracking checkpoints')
    .action(async (runId: string) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = finishSync(root, runId);
        if (jsonMode) {
          await printJsonSuccess('sync finish', result);
          return;
        }

        console.log(
          result.alreadyFinished
            ? `Run ${result.runId} was already finished (${result.reportPath}).`
            : `Finished run ${result.runId}. Published ${result.reportPath} and updated tracking.json.`
        );
      } catch (err) {
        await handleCliError('sync finish', err, jsonMode);
      }
    });
}
