import path from 'node:path';
import * as clack from '@clack/prompts';
import type { Command } from 'commander';
import { initWorkspace } from '../../core/workspace.js';
import { EXIT_CODES } from '../../schemas/index.js';
import { handleCliError, printJsonSuccess } from '../output.js';

export function registerInitCommand(program: Command): void {
  program
    .command('init [dir]')
    .description('Create a new C4-archdiff architecture workspace')
    .option('--name <name>', 'Project name for archdiff.config.json')
    .option('--dry-run', 'Preview files that would be created without writing')
    .action(async (dir: string | undefined, opts: { name?: string; dryRun?: boolean }) => {
      const globalOpts = program.opts<{ json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const targetDir = path.resolve(process.cwd(), dir ?? '.');
        let projectName = opts.name;

        if (!projectName && !jsonMode && process.stdin.isTTY && process.stdout.isTTY) {
          const defaultName = path.basename(targetDir) || 'architecture-workspace';
          const answer = await clack.text({
            message: 'Project name for this architecture workspace:',
            defaultValue: defaultName,
            placeholder: defaultName
          });
          if (clack.isCancel(answer)) {
            process.exitCode = EXIT_CODES.INVALID_INPUT;
            return;
          }
          projectName = String(answer);
        }

        const result = initWorkspace(targetDir, {
          name: projectName,
          dryRun: opts.dryRun
        });

        if (jsonMode) {
          await printJsonSuccess('init', result);
          return;
        }

        if (result.dryRun) {
          console.log(`[dry-run] Would initialize workspace "${result.projectName}" at ${result.workspaceRoot}`);
          for (const f of result.plannedFiles) {
            console.log(`  - ${f}`);
          }
          return;
        }

        console.log(`Initialized C4-archdiff workspace "${result.projectName}" at ${result.workspaceRoot}`);
        console.log('Next:');
        console.log('  c4ad repo add <alias> <path-to-git-repo>');
        console.log('  c4ad doctor');
        console.log('  c4ad sync plan');
      } catch (err) {
        await handleCliError('init', err, jsonMode);
      }
    });
}
