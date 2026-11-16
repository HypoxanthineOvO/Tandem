/**
 * Shared strict-decoding helpers. Every decoder rejects unknown keys and wrong
 * shapes with a path-qualified {@link ContractDecodeError}; none of them coerce
 * values, because a coerced route is a routing decision nobody authorized.
 */
import { ContractDecodeError } from './errors.ts';
import type { Id } from './ids.ts';

export function isRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function recordOf(value: unknown, path: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ContractDecodeError(path, 'a plain object');
  return value;
}

/** Reject keys that are neither required nor optional; missing required keys also fail. */
export function requireKeys(record: Record<string, unknown>, path: string, required: readonly string[], optional: readonly string[] = []): void {
  for (const key of Object.keys(record)) {
    if (!required.includes(key) && !optional.includes(key)) throw new ContractDecodeError(`${path}.${key}`, 'no unknown key', `unexpected key "${key}"`);
  }
  for (const key of required) {
    if (!Object.hasOwn(record, key)) throw new ContractDecodeError(`${path}.${key}`, 'a required key');
  }
}

function controlOr(line: string): boolean {
  return /[\u0000-\u001f\u007f]/u.test(line);
}

/** An opaque identifier-like token: no whitespace, bounded length (baseline `id()`). */
export function tokenOf(value: unknown, path: string, max = 256): string {
  if (typeof value !== 'string') throw new ContractDecodeError(path, 'a string');
  if (value.length === 0) throw new ContractDecodeError(path, 'a non-empty string');
  if (value.length > max) throw new ContractDecodeError(path, `at most ${max} characters`);
  if (/\s/u.test(value) || controlOr(value)) throw new ContractDecodeError(path, 'a token without whitespace or control characters');
  return value;
}

/** A human-readable label: spaces allowed, control characters and length bounds still enforced. */
export function textOf(value: unknown, path: string, max = 256): string {
  if (typeof value !== 'string') throw new ContractDecodeError(path, 'a string');
  if (value.length === 0) throw new ContractDecodeError(path, 'a non-empty string');
  if (value.length > max) throw new ContractDecodeError(path, `at most ${max} characters`);
  if (controlOr(value)) throw new ContractDecodeError(path, 'text without control characters');
  return value;
}

/** A bounded, single-line diagnostic summary (contract: bounded, redacted text only). */
export function summaryOf(value: unknown, path: string): string {
  if (typeof value !== 'string') throw new ContractDecodeError(path, 'a string');
  if (value.length > 280) throw new ContractDecodeError(path, 'a bounded summary of at most 280 characters');
  if (controlOr(value)) throw new ContractDecodeError(path, 'a single-line summary');
  return value;
}

export function integerOf(value: unknown, path: string, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw new ContractDecodeError(path, 'a safe integer');
  if (value < min) throw new ContractDecodeError(path, `an integer >= ${min}`);
  if (value > max) throw new ContractDecodeError(path, `an integer <= ${max}`);
  return value;
}

export function numberOf(value: unknown, path: string, min = 0): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ContractDecodeError(path, 'a finite number');
  if (value < min) throw new ContractDecodeError(path, `a number >= ${min}`);
  return value;
}

export function booleanOf(value: unknown, path: string): boolean {
  if (typeof value !== 'boolean') throw new ContractDecodeError(path, 'a boolean');
  return value;
}

export function enumOf<const T extends string>(value: unknown, path: string, values: readonly T[]): T {
  if (typeof value !== 'string' || !(values as readonly string[]).includes(value)) {
    throw new ContractDecodeError(path, `one of ${values.map(item => JSON.stringify(item)).join(', ')}`);
  }
  return value as T;
}

export function arrayOf<T>(
  value: unknown,
  path: string,
  decode: (item: unknown, itemPath: string) => T,
  options: { min?: number; max?: number } = {},
): T[] {
  if (!Array.isArray(value)) throw new ContractDecodeError(path, 'an array');
  const min = options.min ?? 0;
  const max = options.max ?? Number.MAX_SAFE_INTEGER;
  if (value.length < min) throw new ContractDecodeError(path, `an array of at least ${min} items`);
  if (value.length > max) throw new ContractDecodeError(path, `an array of at most ${max} items`);
  return value.map((item, index) => decode(item, `${path}[${index}]`));
}

export function optionalOf<T>(
  record: Record<string, unknown>,
  key: string,
  path: string,
  decode: (item: unknown, itemPath: string) => T,
): T | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  return decode(record[key], `${path}.${key}`);
}

export function optionalRecordOf(record: Record<string, unknown>, key: string, path: string, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | undefined {
  if (!Object.hasOwn(record, key)) return undefined;
  const child = recordOf(record[key], `${path}.${key}`);
  requireKeys(child, `${path}.${key}`, required, optional);
  return child;
}

export function idOf<K extends string>(value: unknown, path: string): Id<K> {
  return tokenOf(value, path) as Id<K>;
}

/** Provider/model identity used for pool membership and binding checks (effort excluded). */
export function sameRoute(a: { provider: string; model: string }, b: { provider: string; model: string }): boolean {
  return a.provider === b.provider && a.model === b.model;
}

export function routeKey(route: { provider: string; model: string }): string {
  return `${route.provider}\u0000${route.model}`;
}
