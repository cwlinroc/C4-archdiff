import type { Command } from 'commander';
import {
  checkSync,
  diffSync,
  finishSync,
  planSync,
  readSync,
  showSync
} from '../../core/sync.js';
import { findWorkspaceRoot } from '../../core/workspace.js';
import { EXIT_CODES } from '../../schemas/index.js';
import { handleCliError, printJsonSuccess } from '../output.js';

function collectValues(val: string, prev: string[]): string[] {
  return [...prev, val];
}

export function registerSyncCommands(program: Command): void {
  const sync = program.command('sync').description('Plan, inspect, check, and finish architecture sync runs');

  sync
    .command('plan')
    .description('Pin changed repos and docs into a new immutable sync run')
    .option('--repo <alias>', 'Restrict run to specific repository alias (repeatable)', collectValues, [])
    .option('--docs', 'Include docs only (when no --repo is given) or include docs with selected repos')
    .action((opts: { repo: string[]; docs?: boolean }) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = planSync(root, {
          repos: opts.repo.length > 0 ? opts.repo : undefined,
          docsOnly: Boolean(opts.docs)
        });
        if (jsonMode) printJsonSuccess('sync plan', result);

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
        handleCliError('sync plan', err, jsonMode);
      }
    });

  sync
    .command('show <runId>')
    .description('Show run plan, current state, evidence paths, and next action')
    .action((runId: string) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = showSync(root, runId);
        if (jsonMode) printJsonSuccess('sync show', result);

        console.log(`Run ${result.plan.runId} [${result.state.status}] (${result.plan.kind})`);
        console.log(`Draft report path: ${result.plan.draftReportPath}`);
        console.log(`Starting model   : ${result.plan.startingModelPath}`);
        console.log(`Next             : ${result.nextAction}`);
      } catch (err) {
        handleCliError('sync show', err, jsonMode);
      }
    });

  sync
    .command('diff <runId>')
    .description('Show pinned diff summary or bounded patch for a repository in a run')
    .requiredOption('--repo <alias>', 'Repository alias in the run')
    .option('--patch', 'Return unified diff patch instead of file summary')
    .option('--path <file>', 'Filter diff to specific path(s)', collectValues, [])
    .option('--component <id>', 'Filter diff to files mapped to a C4 component ID')
    .option('--offset <n>', 'Line offset for patch pagination', (v) => Number.parseInt(v, 10))
    .option('--max-lines <n>', 'Max lines to return', (v) => Number.parseInt(v, 10))
    .option('--max-bytes <n>', 'Max bytes to return', (v) => Number.parseInt(v, 10))
    .action(
      (
        runId: string,
        opts: {
          repo: string;
          patch?: boolean;
          path: string[];
          component?: string;
          offset?: number;
          maxLines?: number;
          maxBytes?: number;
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
            maxBytes: opts.maxBytes
          });
          if (jsonMode) printJsonSuccess('sync diff', result);

          if ('patch' in result) {
            console.log(result.patch);
            if (result.truncated) {
              console.error(
                `\n[truncated at ${result.returnedLines} lines; pass --offset ${result.offset + result.returnedLines} to continue]`
              );
            }
          } else {
            console.log(`Diff ${result.alias} (${result.mode}) ${result.fromSha ?? 'none'}..${result.toSha}`);
            console.log(result.diffStat || '(no diff stat)');
          }
        } catch (err) {
          handleCliError('sync diff', err, jsonMode);
        }
      }
    );

  sync
    .command('read <runId>')
    .description('Read pinned repository tree/files or snapshotted design notes for a run')
    .option('--repo <alias>', 'Repository alias in the run')
    .option('--path <file>', 'File or directory path inside the repository')
    .option('--tree', 'List repository file tree at pinned SHA')
    .option('--doc <relPath>', 'Read snapshotted document from docs/context/')
    .option('--start-line <n>', '1-based starting line', (v) => Number.parseInt(v, 10))
    .option('--max-lines <n>', 'Max lines to read', (v) => Number.parseInt(v, 10))
    .option('--max-bytes <n>', 'Max bytes to read', (v) => Number.parseInt(v, 10))
    .action(
      (
        runId: string,
        opts: {
          repo?: string;
          path?: string;
          tree?: boolean;
          doc?: string;
          startLine?: number;
          maxLines?: number;
          maxBytes?: number;
        }
      ) => {
        const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
        const jsonMode = Boolean(globalOpts.json);
        try {
          const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
          const result = readSync(root, runId, opts);
          if (jsonMode) printJsonSuccess('sync read', result);

          if ('entries' in result && result.entries) {
            for (const entry of result.entries) {
              console.log(`${entry.type}\t${entry.path}`);
            }
            if (result.truncated) {
              console.error(`[truncated: showing ${result.entries.length} of ${result.totalEntries} entries]`);
            }
          } else {
            console.log(result.content);
          }
        } catch (err) {
          handleCliError('sync read', err, jsonMode);
        }
      }
    );

  sync
    .command('check <runId>')
    .description('Validate LikeC4 model, staged export, draft brief, and traceability rules')
    .action((runId: string) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = checkSync(root, runId);
        const exitCode = result.ok ? EXIT_CODES.OK : EXIT_CODES.VALIDATION_FAILED;
        if (jsonMode) printJsonSuccess('sync check', result, exitCode);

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
        process.exit(exitCode);
      } catch (err) {
        handleCliError('sync check', err, jsonMode);
      }
    });

  sync
    .command('finish <runId>')
    .description('Publish the checked brief and atomically advance tracking checkpoints')
    .action((runId: string) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = finishSync(root, runId);
        if (jsonMode) printJsonSuccess('sync finish', result);

        console.log(
          result.alreadyFinished
            ? `Run ${result.runId} was already finished (${result.reportPath}).`
            : `Finished run ${result.runId}. Published ${result.reportPath} and updated tracking.json.`
        );
      } catch (err) {
        handleCliError('sync finish', err, jsonMode);
      }
    });
}
