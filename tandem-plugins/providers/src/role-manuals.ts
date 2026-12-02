/** Optional local role manuals. Read at guide assembly / dispatch, never written here. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ROLE_INFO, roleAccess, type ExpertRole } from './role-identity.js';
export interface RoleManual { id: ExpertRole; name: string; access: 'read' | 'write'; whenToUse: string; briefNeeds: string; body: string }
export function roleManualDirectory(configured?: string): string | undefined {
  return configured?.trim() || (process.env.DSH_HOME ? join(process.env.DSH_HOME, 'roles') : undefined);
}
/** Flat frontmatter supports plain/quoted strings and YAML literal/folded block strings. */
export function parseRoleManual(text: string, role: ExpertRole): RoleManual | undefined {
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/u.exec(text);
  if (!match) return undefined;
  const fields: Record<string, string> = {};
  const lines = match[1]!.split(/\r?\n/u);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const field = /^(id|name|access|whenToUse|briefNeeds):\s*(.*?)\s*$/u.exec(line);
    if (!field || Object.hasOwn(fields, field[1]!)) return undefined;
    let value = field[2]!;
    if (/^[>|][-+]?$/u.test(value)) {
      const block: string[] = [];
      while (index + 1 < lines.length && (/^\s/u.test(lines[index + 1]!) || !lines[index + 1]!.trim())) block.push(lines[++index]!.trim());
      value = block.join(value.startsWith('>') ? ' ' : '\n').trim();
    } else if (value.startsWith('"')) { try { value = JSON.parse(value) as string; } catch { return undefined; } }
    else if (value.startsWith("'")) { if (!value.endsWith("'")) return undefined; value = value.slice(1, -1).replace(/''/gu, "'"); }
    else value = value.replace(/\s+#.*$/u, '').trim();
    fields[field[1]!] = value;
  }
  if (fields.id !== role || !fields.name || !['read', 'write'].includes(fields.access ?? '') || !fields.whenToUse || !fields.briefNeeds) return undefined;
  return { id: role, name: fields.name, access: fields.access as 'read' | 'write', whenToUse: fields.whenToUse, briefNeeds: fields.briefNeeds, body: match[2]!.trim() };
}
export function readRoleManual(role: ExpertRole, directory?: string): RoleManual | undefined {
  const root = roleManualDirectory(directory);
  if (!root) return undefined;
  try { return parseRoleManual(readFileSync(join(root, `${role}.md`), 'utf8'), role); }
  catch { return undefined; }
}
export function roleManualAccessMismatch(manual: RoleManual | undefined): boolean {
  return !!manual && manual.access !== roleAccess(manual.id);
}
/** Use the same role requirements in every task handoff; access is checked separately. */
export function prependRoleManual(prompt: string, role: ExpertRole, directory?: string): string {
  const manual = readRoleManual(role, directory);
  const readonly = roleAccess(role) === 'read';
  const body = !roleManualAccessMismatch(manual) ? manual?.body : undefined;
  if (!body && !readonly) return prompt;
  return [
    `[角色工作要求：${manual?.name ?? ROLE_INFO[role]?.label ?? role}]`,
    ...(readonly ? ['只做阅读和分析，不改动文件或环境。'] : []),
    ...(body ? [body] : []),
    '[/角色工作要求]',
    '',
    prompt,
  ].join('\n');
}
