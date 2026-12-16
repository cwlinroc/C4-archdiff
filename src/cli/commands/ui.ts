import type { Command } from 'commander';
import { migrateLegacyWorkspace } from '../../core/migrate.js';
import { findWorkspaceRoot } from '../../core/workspace.js';
import { startExplorerServer } from '../../server/index.js';
import { handleCliError, printJsonSuccess } from '../output.js';

export function registerUiAndMigrateCommands(program: Command): void {
  const migrate = program.command('migrate').description('Import legacy PoC workspaces');

  migrate
    .command('legacy <sourceDir>')
    .description('Import an information-diff-explorer workspace into C4-archdiff format')
    .option('--alias <alias>', 'Repository alias for the legacy repo', 'llama-cpp')
    .option('--dest <dir>', 'Destination directory (defaults to in-place if omitted)')
    .action((sourceDir: string, opts: { alias?: string; dest?: string }) => {
      const globalOpts = program.opts<{ json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const result = migrateLegacyWorkspace(sourceDir, {
          alias: opts.alias,
          destDir: opts.dest
        });
        if (jsonMode) printJsonSuccess('migrate legacy', result);
        console.log(
          `Migrated legacy workspace to ${result.workspaceRoot} (alias=${result.alias}, sha=${result.lastSyncedSha.slice(0, 9)}, rules=${result.rulesCount}, history=${result.historyCount})`
        );
      } catch (err) {
        handleCliError('migrate legacy', err, jsonMode);
      }
    });

  program
    .command('ui')
    .description('Start the local loopback Architecture Diff Explorer web server')
    .option('--port <port>', 'Port to listen on (0 for ephemeral)', (v) => Number.parseInt(v, 10), 4173)
    .option('--host <host>', 'Loopback host to bind', '127.0.0.1')
    .action(async (opts: { port: number; host: string }) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const srv = await startExplorerServer(root, { port: opts.port, host: opts.host });
        if (jsonMode) {
          console.log(JSON.stringify({ url: srv.url, workspaceRoot: root }));
        } else {
          console.log(`C4-archdiff Explorer listening at ${srv.url}`);
          console.log(`Workspace: ${root}`);
          console.log('Press Ctrl+C to stop.');
        }
      } catch (err) {
        handleCliError('ui', err, jsonMode);
      }
    });
}
