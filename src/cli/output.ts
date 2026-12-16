import { ZodError } from 'zod';
import { EXIT_CODES, type CliJsonEnvelope, type ExitCode } from '../schemas/index.js';
import { ArchdiffError } from '../core/errors.js';

export function printJsonSuccess(command: string, data: unknown, exitCode: ExitCode = EXIT_CODES.OK): never {
  const envelope: CliJsonEnvelope = {
    schemaVersion: 1,
    ok: true,
    exitCode,
    command,
    data
  };
  process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
  process.exit(exitCode);
}

export function handleCliError(command: string, err: unknown, jsonMode: boolean): never {
  let code = 'INTERNAL_ERROR';
  let message = err instanceof Error ? err.message : String(err);
  let exitCode: ExitCode = EXIT_CODES.INTERNAL_ERROR;
  let nextAction: string | undefined;

  if (err instanceof ArchdiffError) {
    code = err.code;
    message = err.message;
    exitCode = err.exitCode;
    nextAction = err.nextAction;
  } else if (err instanceof ZodError) {
    code = 'VALIDATION_ERROR';
    message = err.errors.map((e) => `${e.path.join('.') || 'root'}: ${e.message}`).join('; ');
    exitCode = EXIT_CODES.INVALID_INPUT;
  }

  if (jsonMode) {
    const envelope: CliJsonEnvelope = {
      schemaVersion: 1,
      ok: false,
      exitCode,
      command,
      error: {
        code,
        message,
        ...(nextAction ? { nextAction } : {})
      }
    };
    process.stdout.write(`${JSON.stringify(envelope, null, 2)}\n`);
  } else {
    process.stderr.write(`Error [${code}]: ${message}\n`);
    if (nextAction) {
      process.stderr.write(`Next: ${nextAction}\n`);
    }
  }
  process.exit(exitCode);
}
