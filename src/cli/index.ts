#!/usr/bin/env node
import { Command, CommanderError } from 'commander';
import { getPackageVersion } from '../core/assets.js';
import { ArchdiffError } from '../core/errors.js';
import { EXIT_CODES } from '../schemas/index.js';
import { registerDocCommands } from './commands/doc.js';
import { registerInitCommand } from './commands/init.js';
import { registerRepoCommands } from './commands/repo.js';
import { registerStatusAndDoctorCommands } from './commands/status.js';
import { registerSyncCommands } from './commands/sync.js';
import { registerUiAndMigrateCommands } from './commands/ui.js';
import { handleCliError } from './output.js';

function hasJsonFlag(argv: string[]): boolean {
  for (const arg of argv.slice(2)) {
    if (arg === '--') break;
    if (arg === '--json') return true;
  }
  return false;
}

function inferCommandName(argv: string[]): string {
  const tokens: string[] = [];
  const args = argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--') break;
    if (arg === '--workspace') {
      i++;
      continue;
    }
    if (arg.startsWith('--workspace=')) continue;
    if (arg.startsWith('-')) continue;
    tokens.push(arg);
    if (tokens.length === 2) break;
  }
  return tokens.join(' ') || 'c4ad';
}

const program = new Command();

program
  .name('c4ad')
  .description('Reusable CLI and Explorer for C4 architecture diffing across repositories')
  .version(getPackageVersion())
  .option('--workspace <path>', 'Explicit path to architecture workspace directory')
  .option('--json', 'Emit machine-readable JSON on stdout without interactive prompts')
  .exitOverride()
  .configureOutput({
    writeErr: () => {
      // Errors are routed through handleCliError for consistent exit codes and JSON envelopes.
    }
  });

registerInitCommand(program);
registerRepoCommands(program);
registerDocCommands(program);
registerStatusAndDoctorCommands(program);
registerSyncCommands(program);
registerUiAndMigrateCommands(program);

const jsonMode = hasJsonFlag(process.argv);
const commandName = inferCommandName(process.argv);

try {
  await program.parseAsync(process.argv);
} catch (err) {
  if (err instanceof CommanderError) {
    if (err.exitCode === 0) {
      process.exitCode = 0;
    } else {
      const cleanMessage = err.message.replace(/^error:\s*/i, '').trim() || 'Invalid CLI arguments.';
      await handleCliError(
        commandName,
        new ArchdiffError(
          'CLI_INVALID_USAGE',
          cleanMessage,
          EXIT_CODES.INVALID_INPUT,
          'Run with --help to inspect required options and arguments.'
        ),
        jsonMode
      );
    }
  } else {
    await handleCliError(commandName, err, jsonMode);
  }
}
