export const EXIT_CODES = {
  OK: 0,
  INTERNAL_ERROR: 1,
  INVALID_INPUT: 2,
  BLOCKED_OR_STALE: 3,
  VALIDATION_FAILED: 4
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];
