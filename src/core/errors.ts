import { EXIT_CODES, type ExitCode } from '../schemas/index.js';

export class ArchdiffError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  readonly nextAction?: string;
  readonly details?: unknown;

  constructor(
    code: string,
    message: string,
    exitCode: ExitCode = EXIT_CODES.INVALID_INPUT,
    nextAction?: string,
    details?: unknown
  ) {
    super(message);
    this.name = 'ArchdiffError';
    this.code = code;
    this.exitCode = exitCode;
    this.nextAction = nextAction;
    this.details = details;
  }
}
