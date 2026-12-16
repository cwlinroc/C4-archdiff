import type { Command } from 'commander';
import { getWorkspaceStatus, runDoctor } from '../../core/sync.js';
import { findWorkspaceRoot } from '../../core/workspace.js';
import { EXIT_CODES } from '../../schemas/index.js';
import { handleCliError, printJsonResult, printJsonSuccess } from '../output.js';

export function registerStatusAndDoctorCommands(program: Command): void {
  program
    .command('status')
    .description('Show repository drift, document changes, and active sync run state')
    .action(async () => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const status = getWorkspaceStatus(root);
        if (jsonMode) {
          await printJsonSuccess('status', status);
          return;
        }

        console.log(`Workspace: ${status.config.projectName} (${status.workspaceRoot})`);
        console.log('\nRepositories:');
        if (status.repos.length === 0) {
          console.log('  (none)');
        } else {
          for (const r of status.repos) {
            const upstreamNote =
              r.localHeadBehindUpstream > 0 && r.upstreamRef
                ? ` [local HEAD behind ${r.upstreamRef} by ${r.localHeadBehindUpstream}]`
                : '';
            const dirtyNote = r.dirtyFilesCount > 0 ? ` [${r.dirtyFilesCount} uncommitted edit(s) ignored]` : '';
            console.log(
              `  - ${r.alias}: ${r.state} | ref=${r.configuredRef} | commits=${r.commitsBehind} | files=${r.changedFilesCount} (unmapped=${r.unmappedFilesCount})${upstreamNote}${dirtyNote}`
            );
            if (r.nextAction) {
              console.log(`    Next: ${r.nextAction}`);
            }
          }
        }

        console.log('\nDocuments:');
        if (status.docs.length === 0) {
          console.log('  (none)');
        } else {
          for (const d of status.docs) {
            console.log(`  - ${d.path}: ${d.status}`);
          }
        }

        if (status.activeRun) {
          console.log(
            `\nActive run: ${status.activeRun.plan.runId} (${status.activeRun.state.status}, kind=${status.activeRun.plan.kind})`
          );
        }
      } catch (err) {
        await handleCliError('status', err, jsonMode);
      }
    });

  program
    .command('doctor')
    .description('Diagnose Node runtime, LikeC4 binary, model validity, and repository links')
    .action(async () => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = runDoctor(root);
        const exitCode = result.ok ? EXIT_CODES.OK : EXIT_CODES.VALIDATION_FAILED;
        if (jsonMode) {
          await printJsonResult(
            'doctor',
            result,
            exitCode,
            result.ok
              ? undefined
              : {
                  code: 'DOCTOR_FAILED',
                  message: 'One or more workspace doctor checks failed.'
                }
          );
          return;
        }

        for (const c of result.checks) {
          const mark = c.ok ? 'PASS' : 'FAIL';
          console.log(`[${mark}] ${c.name}: ${c.detail}`);
          if (!c.ok && c.nextAction) {
            console.log(`       Next: ${c.nextAction}`);
          }
        }
        process.exitCode = exitCode;
      } catch (err) {
        await handleCliError('doctor', err, jsonMode);
      }
    });
}
