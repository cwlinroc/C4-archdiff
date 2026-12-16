import type { Command } from 'commander';
import { addDoc } from '../../core/docs.js';
import { getWorkspaceStatus } from '../../core/sync.js';
import { findWorkspaceRoot } from '../../core/workspace.js';
import { handleCliError, printJsonSuccess } from '../output.js';

export function registerDocCommands(program: Command): void {
  const doc = program.command('doc').description('Manage architecture context documents and design notes');

  doc
    .command('add <path>')
    .description('Copy a design note or markdown document into docs/context/')
    .option('--name <relativeName>', 'Target relative path inside docs/context/')
    .option('--repo <aliases...>', 'Associate with repository alias(es)')
    .option('--model-id <ids...>', 'Associate with C4 model ID(s)')
    .option('--force', 'Overwrite existing file in docs/context/')
    .action(
      async (
        srcPath: string,
        opts: { name?: string; repo?: string[]; modelId?: string[]; force?: boolean }
      ) => {
        const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
        const jsonMode = Boolean(globalOpts.json);
        try {
          const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
          const result = addDoc(root, srcPath, {
            name: opts.name,
            repos: opts.repo,
            modelIds: opts.modelId,
            force: opts.force
          });
          if (jsonMode) {
            await printJsonSuccess('doc add', result);
            return;
          }
          console.log(`Added doc: docs/context/${result.destRelativePath} (${result.sha256.slice(0, 12)})`);
        } catch (err) {
          await handleCliError('doc add', err, jsonMode);
        }
      }
    );

  doc
    .command('list')
    .description('List tracked and pending documents in docs/context/')
    .action(async () => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const status = getWorkspaceStatus(root);
        if (jsonMode) {
          await printJsonSuccess('doc list', { docs: status.docs });
          return;
        }
        if (status.docs.length === 0) {
          console.log('No documents in docs/context/. Run "c4ad doc add <path>".');
          return;
        }
        for (const d of status.docs) {
          console.log(`- ${d.path} [${d.status}] ${d.sha256 ? d.sha256.slice(0, 12) : '(removed)'}`);
        }
      } catch (err) {
        await handleCliError('doc list', err, jsonMode);
      }
    });
}
