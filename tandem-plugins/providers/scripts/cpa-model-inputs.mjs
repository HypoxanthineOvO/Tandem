/** Restore account aliases' declared modalities without changing other model fields. */
import { getBuiltinModels } from '@earendil-works/pi-ai/providers/all';
import { pathToFileURL } from 'node:url';

export function planCpaModelInputs(models, catalog = getBuiltinModels('anthropic')) {
  if (!Array.isArray(models)) throw new Error('Expected the anthropic models array');
  const configured = new Map(models.map(model => [model.id, model]));
  const installed = new Map(catalog.map(model => [model.id, model]));
  const changes = [];
  const repaired = models.map((model, index) => {
    const match = /^cpa(?:[1-9]\d{0,123}|-[a-zA-Z0-9][a-zA-Z0-9_.-]{0,122})\/(.+)$/.exec(model.id);
    if (!match) return structuredClone(model);
    const baseId = match[1];
    const override = configured.get(baseId)?.input;
    const input = Array.isArray(override) && override.length > 0 ? override : installed.get(baseId)?.input;
    // An unknown alias must not acquire vision merely because it is named Claude.
    if (!Array.isArray(input) || input.length === 0 || input.some(value => value !== 'text' && value !== 'image')) {
      throw new Error(`Cannot resolve declared input modalities for ${baseId}`);
    }
    if (JSON.stringify(model.input) !== JSON.stringify(input)) {
      changes.push({ index, id: model.id, baseId, input: [...input] });
    }
    return { ...structuredClone(model), input: [...input] };
  });
  return { changes, models: repaired };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const { changes } = planCpaModelInputs(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    // Only an allowlisted change plan leaves this command; never echo an entire config.
    process.stdout.write(JSON.stringify({ changes }, null, 2) + '\n');
  } catch {
    process.stderr.write('Cannot plan CPA input repair: provide the model array and ensure every alias has a known base model.\n');
    process.exitCode = 1;
  }
}
