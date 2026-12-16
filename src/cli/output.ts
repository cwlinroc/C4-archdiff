import { ZodError } from 'zod';
import { ArchdiffError } from '../core/errors.js';
import { EXIT_CODES, type CliJsonEnvelope, type ExitCode } from '../schemas/index.js';

export function writeStreamAndDrain(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(text, 'utf-8', (err) => {
      if (err && (err as NodeJS.ErrnoException).code !== 'EPIPE') {
        reject(err);
        return;
      }
      resolve();
    });
  });
}

export async function printJsonResult(
  command: string,
  data: unknown,
  exitCode: ExitCode = EXIT_CODES.OK,
  error?: { code: string; message: string; nextAction?: string }
): Promise<void> {
  const ok = exitCode === EXIT_CODES.OK;
  const envelope: CliJsonEnvelope = {
    schemaVersion: 1,
    ok,
    exitCode,
    command,
    data,
    ...(!ok && error ? { error } : {})
  };
  await writeStreamAndDrain(process.stdout, `${JSON.stringify(envelope, null, 2)}\n`);
  process.exitCode = exitCode;
}

export async function printJsonSuccess(
  command: string,
  data: unknown,
  exitCode: ExitCode = EXIT_CODES.OK
): Promise<void> {
  await printJsonResult(command, data, exitCode);
}

export async function handleCliError(command: string, err: unknown, jsonMode: boolean): Promise<void> {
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
    await writeStreamAndDrain(process.stdout, `${JSON.stringify(envelope, null, 2)}\n`);
  } else {
    let text = `Error [${code}]: ${message}\n`;
    if (nextAction) {
      text += `Next: ${nextAction}\n`;
    }
    await writeStreamAndDrain(process.stderr, text);
  }
  process.exitCode = exitCode;
}
