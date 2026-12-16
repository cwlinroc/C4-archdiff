#!/usr/bin/env node
import { Command } from 'commander';
import { getPackageVersion } from '../core/assets.js';
import { registerDocCommands } from './commands/doc.js';
import { registerInitCommand } from './commands/init.js';
import { registerRepoCommands } from './commands/repo.js';
import { registerStatusAndDoctorCommands } from './commands/status.js';
import { registerSyncCommands } from './commands/sync.js';
import { registerUiAndMigrateCommands } from './commands/ui.js';

const program = new Command();

program
  .name('c4ad')
  .description('Reusable CLI and Explorer for C4 architecture diffing across repositories')
  .version(getPackageVersion())
  .option('--workspace <path>', 'Explicit path to architecture workspace directory')
  .option('--json', 'Emit machine-readable JSON on stdout without interactive prompts');

registerInitCommand(program);
registerRepoCommands(program);
registerDocCommands(program);
registerStatusAndDoctorCommands(program);
registerSyncCommands(program);
registerUiAndMigrateCommands(program);

program.parseAsync(process.argv);
