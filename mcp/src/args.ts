/**
 * Argument validation for the MCP tools (spec T4).
 *
 * The tools advertise plain JSON Schema, so the values arrive untyped. These
 * readers are the single place a bad argument becomes a readable tool error
 * (`amountMajor must be a positive number`) instead of an HTTP 400 or, worse,
 * a silently ignored typo like `ammount`.
 */

export class InvalidArgumentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidArgumentError';
  }
}

export type RawArguments = Record<string, unknown>;

export function readArguments(raw: unknown): RawArguments {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new InvalidArgumentError('Arguments must be an object');
  }
  return raw as RawArguments;
}

/** Rejects any argument the tool does not understand. */
export function assertKnownArguments(
  args: RawArguments,
  allowed: readonly string[]
): void {
  const unknown = Object.keys(args).filter((key) => !allowed.includes(key));
  if (unknown.length === 0) return;

  throw new InvalidArgumentError(
    `Unknown argument${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ')}. Allowed: ${allowed.join(', ')}`
  );
}

export interface StringOptions {
  maxLength?: number;
}

export function optionalString(
  args: RawArguments,
  key: string,
  options: StringOptions = {}
): string | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') {
    throw new InvalidArgumentError(`${key} must be a string`);
  }

  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (options.maxLength !== undefined && trimmed.length > options.maxLength) {
    throw new InvalidArgumentError(
      `${key} must be at most ${options.maxLength} characters`
    );
  }

  return trimmed;
}

export function requiredString(
  args: RawArguments,
  key: string,
  options: StringOptions = {}
): string {
  const value = optionalString(args, key, options);
  if (value === undefined) {
    throw new InvalidArgumentError(`${key} is required`);
  }
  return value;
}

export function optionalNumber(
  args: RawArguments,
  key: string
): number | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new InvalidArgumentError(`${key} must be a finite number`);
  }
  return value;
}

export function requiredPositiveNumber(
  args: RawArguments,
  key: string
): number {
  const value = optionalNumber(args, key);
  if (value === undefined) {
    throw new InvalidArgumentError(`${key} is required`);
  }
  if (value <= 0) {
    throw new InvalidArgumentError(`${key} must be a positive number`);
  }
  return value;
}

export function optionalPositiveNumber(
  args: RawArguments,
  key: string
): number | undefined {
  const value = optionalNumber(args, key);
  if (value === undefined) return undefined;
  if (value <= 0) {
    throw new InvalidArgumentError(`${key} must be a positive number`);
  }
  return value;
}

export interface IntegerOptions {
  min?: number;
  max?: number;
}

export function optionalInteger(
  args: RawArguments,
  key: string,
  options: IntegerOptions = {}
): number | undefined {
  const value = optionalNumber(args, key);
  if (value === undefined) return undefined;

  if (!Number.isInteger(value)) {
    throw new InvalidArgumentError(`${key} must be an integer`);
  }
  if (options.min !== undefined && value < options.min) {
    throw new InvalidArgumentError(`${key} must be at least ${options.min}`);
  }
  if (options.max !== undefined && value > options.max) {
    throw new InvalidArgumentError(`${key} must be at most ${options.max}`);
  }

  return value;
}

/** Accepts one value or a list, so repeated CLI flags map straight through. */
export function optionalStringList(
  args: RawArguments,
  key: string
): string[] | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;

  const raw = Array.isArray(value) ? value : [value];
  const items = raw
    .map((item) => {
      if (typeof item !== 'string') {
        throw new InvalidArgumentError(
          `${key} must be a string or an array of strings`
        );
      }
      return item.trim();
    })
    .filter((item) => item.length > 0);

  return items.length > 0 ? items : undefined;
}

export function optionalBoolean(
  args: RawArguments,
  key: string
): boolean | undefined {
  const value = args[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'boolean') {
    throw new InvalidArgumentError(`${key} must be a boolean`);
  }
  return value;
}
