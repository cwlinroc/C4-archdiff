import type { Command } from 'commander';
import { addRepo, getWorkspaceStatus, relinkRepo, removeRepo } from '../../core/sync.js';
import { findWorkspaceRoot } from '../../core/workspace.js';
import { handleCliError, printJsonSuccess } from '../output.js';

export function registerRepoCommands(program: Command): void {
  const repo = program.command('repo').description('Manage linked source Git repositories');

  repo
    .command('add <alias> <path>')
    .description('Link a local Git repository under a stable alias')
    .option('--ref <ref>', 'Git ref to track (default: HEAD)', 'HEAD')
    .action(async (alias: string, repoPath: string, opts: { ref?: string }) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = addRepo(root, alias, repoPath, { ref: opts.ref });
        if (jsonMode) {
          await printJsonSuccess('repo add', result);
          return;
        }
        console.log(`Linked "${result.alias}" -> ${result.localPath} (ref: ${result.ref})`);
        console.log('Next: run "c4ad sync plan" when ready to bootstrap.');
      } catch (err) {
        await handleCliError('repo add', err, jsonMode);
      }
    });

  repo
    .command('relink <alias> <path>')
    .description('Update the local checkout path for an existing repository alias')
    .option('--ref <ref>', 'Optionally update the tracked Git ref')
    .action(async (alias: string, repoPath: string, opts: { ref?: string }) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = relinkRepo(root, alias, repoPath, { ref: opts.ref });
        if (jsonMode) {
          await printJsonSuccess('repo relink', result);
          return;
        }
        console.log(`Relinked "${result.alias}" -> ${result.localPath} (ref: ${result.ref})`);
      } catch (err) {
        await handleCliError('repo relink', err, jsonMode);
      }
    });

  repo
    .command('remove <alias>')
    .description('Unlink a local checkout (retains tracking history by default)')
    .option('--purge-config', 'Also remove the alias from archdiff.config.json')
    .action(async (alias: string, opts: { purgeConfig?: boolean }) => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const result = removeRepo(root, alias, { purgeConfig: opts.purgeConfig });
        if (jsonMode) {
          await printJsonSuccess('repo remove', result);
          return;
        }
        console.log(`Unlinked "${result.alias}". Tracking history retained in tracking.json.`);
      } catch (err) {
        await handleCliError('repo remove', err, jsonMode);
      }
    });

  repo
    .command('list')
    .description('List configured repositories and their local link/sync state')
    .action(async () => {
      const globalOpts = program.opts<{ workspace?: string; json?: boolean }>();
      const jsonMode = Boolean(globalOpts.json);
      try {
        const root = findWorkspaceRoot(process.cwd(), globalOpts.workspace);
        const status = getWorkspaceStatus(root);
        if (jsonMode) {
          await printJsonSuccess('repo list', { repos: status.repos });
          return;
        }
        if (status.repos.length === 0) {
          console.log('No repositories linked yet. Run "c4ad repo add <alias> <path>".');
          return;
        }
        for (const r of status.repos) {
          const sha = r.lastSyncedSha ? r.lastSyncedSha.slice(0, 9) : 'uninitialized';
          console.log(
            `- ${r.alias}: ${r.state} | synced=${sha} | target=${r.targetSha?.slice(0, 9) ?? 'n/a'} | path=${r.localPath ?? '(unlinked)'}`
          );
        }
      } catch (err) {
        await handleCliError('repo list', err, jsonMode);
      }
    });
}
