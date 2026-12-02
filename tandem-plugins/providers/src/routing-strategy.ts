export type RoutingStrategy =
  | { kind: 'builtin'; id: 'bounded-same-route' | 'stop' | 'until-cancelled' }
  | { kind: 'expression'; languageVersion: 1; text: string };

export type StrategyInput = {
  phase: 'start' | 'prepareFailed' | 'attemptFailed';
  failure: 'none' | 'transient' | 'quota' | 'auth' | 'unavailable' | 'other';
  canRetry: boolean;
  hasNext: boolean;
};
type Action = 'primary' | 'retry' | 'choose(next)' | 'stop';
const literals = {
  phase: ['start', 'prepareFailed', 'attemptFailed'],
  failure: ['none', 'transient', 'quota', 'auth', 'unavailable', 'other'],
  canRetry: ['true', 'false'],
  hasNext: ['true', 'false'],
} as const;
type Field = keyof typeof literals;
type Rule = { conditions: ReadonlyArray<readonly [Field, string]>; action: Action };

export class RoutingStrategyError extends Error {
  readonly code = 'routing/invalid-strategy';
  constructor(readonly validation: readonly { code: string; line?: number }[]) {
    super('Invalid routing strategy.');
  }
}

/** Compile bounded, ordered rules without evaluating code or receiving a route handle. */
export function compileStrategy(value: unknown): { decide(input: Readonly<StrategyInput>): { action: Action; ruleId: number } } | undefined {
  if (value === undefined) return undefined;
  const invalid = (code: string, line?: number): never => { throw new RoutingStrategyError([{ code, ...(line === undefined ? {} : { line }) }]); };
  if (!value || typeof value !== 'object' || !('kind' in value)) return invalid('INVALID_KIND');
  if (value.kind === 'builtin') {
    if (Object.keys(value).some(key => key !== 'id' && key !== 'kind') || !('id' in value) || !['bounded-same-route', 'stop', 'until-cancelled'].includes(String(value.id))) return invalid('UNKNOWN_BUILTIN');
    const id = value.id;
    return { decide: input => ({ ruleId: 0, action: input.phase === 'start' ? 'primary' : id === 'stop' ? 'stop'
      : input.failure === 'transient' && input.canRetry ? 'retry' : id !== 'until-cancelled' && input.hasNext ? 'choose(next)' : 'stop' }) };
  }
  if (Object.keys(value).some(key => !['kind', 'languageVersion', 'text'].includes(key)) || value.kind !== 'expression' || !('languageVersion' in value) || value.languageVersion !== 1 || !('text' in value) || typeof value.text !== 'string') return invalid('INVALID_EXPRESSION');
  if (value.text.length > 8192) return invalid('TEXT_LIMIT');
  const lines = value.text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 32) return invalid('RULE_LIMIT');
  const rules: Rule[] = lines.map((line, index) => {
    const number = index + 1;
    const match = /^(else|when .+) -> (primary|retry|choose\(next\)|stop)$/u.exec(line);
    if (!match) return invalid('RULE_SYNTAX', number);
    const test = match[1]!;
    if ((test === 'else') !== (number === lines.length)) return invalid('DEFAULT_RULE_REQUIRED', number);
    const terms = test === 'else' ? [] : test.slice(5).split(' and ');
    if (terms.length > 8) return invalid('TERM_LIMIT', number);
    const conditions = terms.map(term => {
      const condition = /^(phase|failure|canRetry|hasNext) == "([a-zA-Z]+)"$/u.exec(term);
      if (!condition) return invalid('CONDITION_SYNTAX', number);
      const field = condition[1] as Field;
      const expected = condition[2]!;
      if (!(literals[field] as readonly string[]).includes(expected)) return invalid('UNKNOWN_LITERAL', number);
      return [field, expected] as const;
    });
    return { conditions, action: match[2] as Action };
  });
  return { decide(input) {
    const index = rules.findIndex(rule => rule.conditions.every(([field, expected]) => String(input[field]) === expected));
    return { ruleId: index + 1, action: rules[index]?.action ?? 'stop' };
  } };
}

/** Accept synthetic enums only; do not pass runtime state or request data to previews. */
export function previewStrategy(strategy: unknown, value: unknown) {
  if (!value || typeof value !== 'object' || !('phase' in value) || typeof value.phase !== 'string'
    || !('failure' in value) || typeof value.failure !== 'string' || !('canRetry' in value) || typeof value.canRetry !== 'boolean'
    || !('hasNext' in value) || typeof value.hasNext !== 'boolean'
    || !Object.keys(value).every(key => Object.hasOwn(literals, key))
    || !(literals.phase as readonly string[]).includes(value.phase) || !(literals.failure as readonly string[]).includes(value.failure)) {
    throw new RoutingStrategyError([{ code: 'INVALID_PREVIEW' }]);
  }
  return compileStrategy(strategy)?.decide(value as StrategyInput) ?? null;
}
