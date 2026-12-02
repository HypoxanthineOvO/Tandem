#!/usr/bin/env node
/** Dry-run CPA inference preflight. Run with node --import tsx; never resolves credential references. */
import { readFile, stat, writeFile } from 'node:fs/promises';
import { parseDocument } from 'yaml';
import { cpaSwitchPreflight, projectCpaPreflightConfig } from '../src/cpa-preflight.ts';
import { exportCpaInventory } from '../src/cpa-account.ts';
import { pickCpaPreflightFields, mergeCpaPreflightFields } from '../src/cpa-preflight-fields.ts';
const isRecord = value => !!value && typeof value === 'object' && !Array.isArray(value);
// Cordis !!js expressions outside inference fields are opaque, never evaluated here.
const dynamicValue = Symbol('cordis-js-expression');
function containsDynamic(value, seen = new Set()) {
  if (value === dynamicValue) return true;
  if (!value || typeof value !== 'object' || seen.has(value)) return false;
  seen.add(value);
  return Object.values(value).some(child => containsDynamic(child, seen));
}
async function run() {
  const paths = []; let profile = false, inventoryOut;
  for (let index = 2; index < process.argv.length; index += 2) {
    const flag = process.argv[index], path = process.argv[index + 1];
    if (!['--profile', '--overlay', '--inventory-out'].includes(flag) || !path || path.startsWith('--') || flag === '--profile' && profile) throw new Error('ARGUMENTS');
    if (flag === '--inventory-out') { if (inventoryOut) throw new Error('ARGUMENTS'); inventoryOut = path; continue; }
    if (flag === '--profile') { if (paths.length) throw new Error('ARGUMENTS'); profile = true; }
    paths.push(path);
  }
  if (!profile) throw new Error('ARGUMENTS');
  let config = {}, main = {}, found = false;
  const knownLeaves = new Set(), protectedIds = new Set();
  const isProviderEntry = entry => ['tandem-providers', 'vsp-providers'].includes(entry.id)
    || ['tandem-providers', 'dsh-vsp-providers'].includes(entry.name);
  const inferenceEntry = entry => isProviderEntry(entry)
    || entry.id === 'agent-default-model' || entry.name === '@deepseek-ai/dsh-agent-default-model';
  function classifyEntry(entry, seen = new Set()) {
    if (!isRecord(entry) || seen.has(entry)) return;
    seen.add(entry);
    const children = [entry.insert, entry.plugins, entry.group === true ? entry.config : undefined,
      isRecord(entry.config) ? entry.config.plugins : undefined].filter(Array.isArray);
    const container = entry.group === true || children.length > 0;
    if (typeof entry.id === 'string') {
      if (inferenceEntry(entry) || container) protectedIds.add(entry.id);
      else if (typeof entry.name === 'string') knownLeaves.add(entry.id);
    }
    for (const rows of children) for (const child of rows) classifyEntry(child, seen);
  }
  function applyEntry(entry) {
    if (entry === dynamicValue) throw new Error('UNSUPPORTED_YAML');
    if (!isRecord(entry)) return;
    const { config: entryConfig, insert, plugins, disabled, ...metadata } = entry;
    if (containsDynamic(metadata)) throw new Error('UNSUPPORTED_YAML');
    const inference = inferenceEntry(entry) || protectedIds.has(entry.id);
    if (containsDynamic(disabled) && (inference || !knownLeaves.has(entry.id))) throw new Error('UNSUPPORTED_YAML');
    if (inferenceEntry(entry) && containsDynamic(entryConfig)) throw new Error('UNSUPPORTED_YAML');
    // Only documented entry containers and known non-inference scalar positions may carry !!js.
    if (entry.group === true) {
      if (containsDynamic(disabled) || !Array.isArray(entryConfig)) throw new Error('UNSUPPORTED_YAML');
      entryConfig.forEach(applyEntry);
    } else if (isRecord(entryConfig)) {
      const { plugins: presetPlugins, ...fields } = entryConfig;
      if (entry.id === 'skill-filesystem' || entry.name === '@deepseek-ai/dsh-skill-filesystem') {
        const { customSkillDirs, ...other } = fields;
        if (containsDynamic(other) || customSkillDirs !== undefined && (!Array.isArray(customSkillDirs)
          || customSkillDirs.some(value => value !== dynamicValue && containsDynamic(value)))) throw new Error('UNSUPPORTED_YAML');
      } else if (containsDynamic(fields)) throw new Error('UNSUPPORTED_YAML');
      if (presetPlugins !== undefined) {
        if (!Array.isArray(presetPlugins)) { if (containsDynamic(presetPlugins)) throw new Error('UNSUPPORTED_YAML'); }
        else presetPlugins.forEach(applyEntry);
      }
    } else if (containsDynamic(entryConfig)) throw new Error('UNSUPPORTED_YAML');
    for (const children of [insert, plugins]) {
      if (Array.isArray(children)) children.forEach(applyEntry);
      else if (containsDynamic(children)) throw new Error('UNSUPPORTED_YAML');
    }
    if (isProviderEntry(entry)) {
      if (entry.disabled === true) throw new Error('VSP_DISABLED');
      found = true; config = mergeCpaPreflightFields(config, entry.config === undefined ? {} : pickCpaPreflightFields(entry.config));
    }
    if (entry.id === 'agent-default-model' || entry.name === '@deepseek-ai/dsh-agent-default-model') main = mergeCpaPreflightFields(main, entry.config === undefined ? {} : pickCpaPreflightFields(entry.config));
  }
  const documents = [];
  for (const path of paths) {
    if ((await stat(path)).size > 2 * 1024 * 1024) throw new Error('INPUT_TOO_LARGE');
    const document = parseDocument(await readFile(path, 'utf8'), { uniqueKeys: true,
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: () => dynamicValue }] });
    if (document.errors.length || document.warnings.length) throw new Error('UNSUPPORTED_YAML');
    const value = document.toJS({ maxAliasCount: 100 });
    if (Array.isArray(value)) documents.push(value);
    else if (isRecord(value) && Array.isArray(value.plugins)) {
      const { plugins, ...metadata } = value;
      if (containsDynamic(metadata)) throw new Error('UNSUPPORTED_YAML');
      documents.push(plugins);
    } else throw new Error('UNSUPPORTED_PROFILE_FORMAT');
  }
  for (const rows of documents) for (const entry of rows) classifyEntry(entry);
  for (const rows of documents) for (const entry of rows) applyEntry(entry);
  if (!found) throw new Error('VSP_CONFIG_NOT_FOUND');
  const effective = projectCpaPreflightConfig(config);
  const result = cpaSwitchPreflight(effective, projectCpaPreflightConfig(main).primary);
  if (inventoryOut && result.canSwitch) {
    await writeFile(inventoryOut, `${JSON.stringify(exportCpaInventory(effective.accounts, effective.providerAccess), null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    result.inventoryExported = true;
  }
  console.log(JSON.stringify(result, null, 2)); process.exitCode = result.exitCode;
}
try { await run(); }
catch (error) {
  const safeCodes = new Set(['ARGUMENTS', 'VSP_DISABLED', 'INPUT_TOO_LARGE', 'UNSUPPORTED_YAML', 'UNSUPPORTED_PROFILE_FORMAT', 'VSP_CONFIG_NOT_FOUND']);
  console.log(JSON.stringify({ schemaVersion: 1, canSwitch: false, exitCode: 2, error: { code: safeCodes.has(error?.message) ? error.message : 'INPUT_UNREADABLE_OR_INVALID' } }, null, 2));
  process.exitCode = 2;
}
