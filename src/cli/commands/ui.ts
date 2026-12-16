import { InvalidArgumentError, type Command } from 'commander';
import { migrateLegacyWorkspace } from '../../core/migrate.js';
import { findWorkspaceRoot } from '../../core/workspace.js';
import { startExplorerServer } from '../../server/index.js';
import { handleCliError, printJsonSuccess } from '../output.js';

function parsePortOption(val: string): number {
  if (!/^\d+$/.test(val)) {
    throw new InvalidArgumentError('Port must be a non-negative integer.');
  }
  const parsed = Number.parseInt(val, 10);
  if (parsed > 65535) {
    throw new InvalidArgumentError('Port must be <= 65535.');
  }
  return parsed;
}

export function registerUiAndMigrateCommands(program: Command): void {
  const migrate = program.command('migrate').description('Import legacy PoC workspaces');

  migrate
    .command('legacy <sourceDir>')
    .description('Import an information-diff-explorer workspace into C4-archdiff format')
    .option('--alias <alias>', 'Repository alias for the legacy repo', 'llama-cpp')
    .option('--dest <dir>', 'Destination directory for the migrated workspace')
    .option('--in-place', 'Migrate the source directory in place')
    .action(async (sourceDir: string, opts: { alias?: string; dest?: string; inPlace?: boolean }) => {
      const globalOpts = program.opts<{ json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const result = migrateLegacyWorkspace(sourceDir, {
          alias: opts.alias,
          destDir: opts.dest,
          inPlace: Boolean(opts.inPlace)
        });
        if (jsonMode) {
          await printJsonSuccess('migrate legacy', result);
          return;
        }
        console.log(
          `Migrated legacy workspace to ${result.workspaceRoot} (alias=${result.alias}, sha=${result.lastSyncedSha.slice(0, 9)}, rules=${result.rulesCount}, history=${result.historyCount})`
        );
      } catch (err) {
        await handleCliError('migrate legacy', err, jsonMode);
      }
    });

  program
    .command('ui')
    .description('Start the local loopback Architecture Diff Explorer web server')
    .option('--port <port>', 'Port to listen on (0 for ephemeral)', parsePortOption, 4173)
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
        await handleCliError('ui', err, jsonMode);
      }
    });
}
