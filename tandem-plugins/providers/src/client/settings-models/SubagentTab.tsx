/**
 * Settings › Models › Subagents (spec 04-modules §4.2): the delegation pool
 * with descriptions (default library, user edits, inheritance, B-7
 * replacement) and, below it, role assignment (the former console Expert
 * routing). Every edit goes through the single VSP writer with readback
 * (H-9); see ModelsPage `writeSections`.
 */
import { useState } from 'react';
import { Button, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  ConsoleModelView, ConsoleRoleView, ConsoleV3View, ExpertRoutingV4, ModelRouting, ConsoleTierView, RoleTier, TierRoutes, TierRoute,
} from '../../console-v3-contract.js';
import { ROLE_TIERS } from '../../console-v3-contract.js';
import { modelDisplayName } from '../../model-display-name.js';
import type { ModelsKey } from './locales.js';

type T = (key: ModelsKey) => string;

/** Section edit handed to the page's single writer. */
export type SectionsEdit = (
  next: (sections: { modelRouting: ModelRouting; expertRouting: ExpertRoutingV4 }) => { modelRouting?: ModelRouting; expertRouting?: ExpertRoutingV4 },
  applied: (view: ConsoleV3View) => boolean,
) => Promise<void>;

function fmt(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/gu, (match, key: string) => (Object.hasOwn(values, key) ? String(values[key]) : match));
}

function nameOf(view: ConsoleV3View, id: string | undefined): string {
  if (id === undefined) return '';
  const model = view.models.find(item => item.id === id);
  return model ? modelDisplayName(model.id, model) : id;
}

/** Edit helpers over the full sections (the writer replaces whole sections). */
function withModel(routing: ModelRouting, id: string, change: (model: ModelRouting['models'][string]) => void): ModelRouting {
  const next = structuredClone(routing);
  const model = next.models[id];
  if (model) change(model);
  return next;
}

function withPool(routing: ModelRouting, id: string, on: boolean): ModelRouting {
  const next = structuredClone(routing);
  const models = new Set(next.subagentPool.models);
  if (on) models.add(id); else models.delete(id);
  next.subagentPool = { ...next.subagentPool, models: [...models] };
  return next;
}

function withReplacement(routing: ModelRouting, oldId: string, disabled: boolean): ModelRouting {
  const next = structuredClone(routing);
  const overrides = { ...next.catalog?.replacementOverrides };
  if (disabled) overrides[oldId] = { disabled: true };
  else delete overrides[oldId];
  next.catalog = { ...next.catalog, replacementOverrides: overrides };
  return next;
}

function withRole(expert: ExpertRoutingV4, id: string, change: (role: ExpertRoutingV4['roles'][string]) => void): ExpertRoutingV4 {
  const next = structuredClone(expert);
  const role = next.roles[id];
  if (role) change(role);
  return next;
}

/**
 * Render the Subagents tab.
 * @param props - current view, translator, and the single writer.
 * @returns the tab content.
 */
export function SubagentTab({ view, t, edit }: { view: ConsoleV3View; t: T; edit: SectionsEdit }) {
  const pool = new Set(view.config.modelRouting.subagentPool.models);
  const [query, setQuery] = useState('');
  const replaced = view.models.filter(model => model.replacementState === 'replaced' && model.replacedByModelId !== undefined);
  const visible = view.models
    .filter(model => model.available || pool.has(model.id))
    .filter(model => !query || `${model.name} ${model.vendor} ${model.id}`.toLowerCase().includes(query.toLowerCase()));
  return (
    <div className="vspm-list">
      {replaced.length > 0 && (
        <p className="vspm-banner" role="status">{fmt(t('sub.replacedSummary'), { count: replaced.length })}</p>
      )}
      <Input type="search" aria-label={t('sub.search')} placeholder={t('sub.search')} value={query} onChange={event => setQuery(event.target.value)} />
      <section className="vspm-group">
        <h3 className="vspm-group-title">{t('sub.pool')}</h3>
        <div className="vspm-card">
          {visible.length === 0 && <p className="vspm-empty">{query ? fmt(t('sub.noMatch'), { query }) : t('sub.empty')}</p>}
          {visible.map(model => <PoolRow key={model.id} model={model} view={view} inPool={pool.has(model.id)} t={t} edit={edit} />)}
        </div>
      </section>
      <section className="vspm-group">
        <h3 className="vspm-group-title">{t('sub.roles')}</h3>
        <div className="vspm-card">
          {view.roles.length === 0 && <p className="vspm-empty">{t('sub.rolesEmpty')}</p>}
          {view.roles.map(role => <RoleRow key={role.id} role={role} view={view} t={t} edit={edit} />)}
          <ManagerRow view={view} t={t} edit={edit} />
        </div>
      </section>
    </div>
  );
}

function PoolRow({ model, view, inPool, t, edit }: { model: ConsoleModelView; view: ConsoleV3View; inPool: boolean; t: T; edit: SectionsEdit }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState(model.description ?? '');
  const name = modelDisplayName(model.id, model);
  const sourceNames = model.sources.filter(source => source.enabled).map(source => view.sources.find(item => item.id === source.id)?.displayName ?? source.id);
  const saveDescription = () => {
    setEditing(false);
    const trimmed = text.trim();
    if (trimmed === (model.description ?? '')) return;
    void edit(
      sections => ({ modelRouting: withModel(sections.modelRouting, model.id, (m) => { m.description = trimmed ? { mode: 'override', text: trimmed } : { mode: 'clear' }; }) }),
      next => (next.models.find(item => item.id === model.id)?.description ?? '') === trimmed,
    );
  };
  return (
    <div className="vspm-row vspm-row-tall">
      <div className="vspm-row-main vspm-row-static">
        <span className="vspm-row-text">
          <span className="vspm-row-title">
            <span className="vspm-row-name">{name}</span>
            <span className="vspm-row-meta">{sourceNames.join(' · ')}</span>
            {model.descriptionSource === 'library' && <span className="vspm-tag">{t('sub.defaultDescription')}</span>}
            {model.descriptionSource === 'user' && model.canRestoreDefault && (
              <>
                <span className="vspm-tag vspm-tag-warn">{t('sub.edited')}</span>
                <button type="button" className="vspm-link"
                  onClick={() => { void edit(s => ({ modelRouting: withModel(s.modelRouting, model.id, (m) => { m.description = { mode: 'library' }; }) }), next => next.models.find(item => item.id === model.id)?.descriptionSource !== 'user'); }}>
                  {t('sub.restoreDefault')}
                </button>
              </>
            )}
            {model.descriptionSource === 'inherited' && model.descriptionInheritedFromModelId && (
              <span className="vspm-tag vspm-tag-accent">{fmt(t('sub.inheritedFrom'), { name: nameOf(view, model.descriptionInheritedFromModelId) })}</span>
            )}
          </span>
          {editing
            ? (
              <span className="vspm-inline">
                <Input autoFocus aria-label={fmt(t('sub.descriptionOf'), { name })} value={text} onChange={event => setText(event.target.value)}
                  onBlur={saveDescription} onKeyDown={(event) => { if (event.key === 'Enter') saveDescription(); if (event.key === 'Escape') { setText(model.description ?? ''); setEditing(false); } }} />
              </span>
            )
            : (
              <button type="button" className="vspm-description" onClick={() => setEditing(true)} aria-label={fmt(t('sub.editDescription'), { name })}>
                {model.description || t('sub.noDescription')}
              </button>
            )}
          {model.replacementState === 'replaced' && model.replacedByModelId && (
            <span className="vspm-row-sub">
              {fmt(t('sub.replacedBy'), { old: name, next: nameOf(view, model.replacedByModelId) })}
              {model.canRestore && (
                <button type="button" className="vspm-link" onClick={() => { void edit(s => ({ modelRouting: withReplacement(s.modelRouting, model.id, true) }), next => next.models.find(item => item.id === model.id)?.replacementState === 'restored'); }}>
                  {t('sub.restoreOld')}
                </button>
              )}
            </span>
          )}
          {model.replacementState === 'restored' && (
            <span className="vspm-row-sub">
              {fmt(t('sub.restored'), { name })}
              <button type="button" className="vspm-link" onClick={() => { void edit(s => ({ modelRouting: withReplacement(s.modelRouting, model.id, false) }), next => next.models.find(item => item.id === model.id)?.replacementState !== 'restored'); }}>
                {t('sub.reenable')}
              </button>
            </span>
          )}
        </span>
      </div>
      <Switch checked={inPool} label={fmt(t('sub.delegate'), { name })}
        onChange={(on) => { void edit(s => ({ modelRouting: withPool(s.modelRouting, model.id, on) }), next => next.config.modelRouting.subagentPool.models.includes(model.id) === on); }} />
    </div>
  );
}

function RoleRow({ role, view, t, edit }: { role: ConsoleRoleView; view: ConsoleV3View; t: T; edit: SectionsEdit }) {
  const setRole = (change: (draft: ExpertRoutingV4['roles'][string]) => void, applied: (r: ConsoleRoleView | undefined) => boolean) => {
    void edit(s => ({ expertRouting: withRole(s.expertRouting, role.id, change) }), next => applied(next.roles.find(item => item.id === role.id)));
  };
  return (
    <div className="vspm-role">
      <div className="vspm-role-head">
        <span className="vspm-row-name">{role.label}</span>
        <span className="vspm-tag">{role.access === 'read' ? t('sub.readonly') : t('sub.writable')}</span>
      </div>
      <div className="vspm-role-controls">
        <DefaultTier value={role.defaultTier} t={t} change={tier => setRole(r => { r.defaultTier = tier; }, r => r?.defaultTier === tier)} />
        <label className="vspm-field">
          <span className="vspm-label">{t('sub.onDown')}</span>
          <select className="vspm-select" value={role.onAllSourcesDown.mode} onChange={event => {
            const mode = event.target.value === 'fallback' ? 'fallback' : 'stop';
            setRole(r => { r.onAllSourcesDown = mode === 'stop' ? { mode } : { mode, models: [], returnAfterMinutes: null }; }, r => r?.onAllSourcesDown.mode === mode);
          }}>
            <option value="stop">{t('sub.onDown.stop')}</option>
            <option value="fallback">{t('sub.onDown.fallback')}</option>
          </select>
        </label>
      </div>
      <TierRows config={role} tiers={role.tierViews} view={view} t={t} edit={edit} readonly={role.access === 'read'}
        change={(tier, route) => setRole(r => { r.tiers[tier] = route; }, r => r?.tiers[tier].model === route.model && r.tiers[tier].effort === route.effort)} />
    </div>
  );
}

function ManagerRow({ view, t, edit }: { view: ConsoleV3View; t: T; edit: SectionsEdit }) {
  const manager = view.config.expertRouting.positionDefaults.manager;
  const setManager = (update: (config: ExpertRoutingV4['positionDefaults']['manager']) => ExpertRoutingV4['positionDefaults']['manager'], applied: (next: ExpertRoutingV4['positionDefaults']['manager']) => boolean) => {
    void edit(s => ({ expertRouting: { ...s.expertRouting, positionDefaults: { manager: update(s.expertRouting.positionDefaults.manager) } } }), next => applied(next.config.expertRouting.positionDefaults.manager));
  };
  const initialModels = view.models.filter(model => roleModelAvailable(model, view, false, true));
  return <div className="vspm-role">
    <div className="vspm-role-head"><span className="vspm-row-name">{t('sub.manager')}</span></div>
    <div className="vspm-role-controls">
      <label className="vspm-field">
        <span className="vspm-label">{t('sub.managerRoute')}</span>
        <select className="vspm-select" value={manager.mode === 'tiers' ? 'tiers' : ''} onChange={event => {
          const model = event.target.value;
          if (!model) setManager(() => ({ mode: 'inheritParent' }), next => next.mode === 'inheritParent');
          else if (initialModels.some(candidate => candidate.id === model)) {
            setManager(() => ({ mode: 'tiers', defaultTier: 'standard', tiers: { fast: { model, effort: null }, standard: { model, effort: null }, hard: { model, effort: null } } }), next => next.mode === 'tiers' && next.tiers.standard.model === model);
          }
        }}>
          <option value="">{t('sub.inheritParent')}</option>
          {manager.mode === 'tiers' ? <option value="tiers">{t('sub.managerTiers')}</option> : initialModels.map(m => <option key={m.id} value={m.id}>{modelDisplayName(m.id, m)}</option>)}
        </select>
      </label>
      {manager.mode === 'tiers' && <DefaultTier value={manager.defaultTier} t={t} change={tier => setManager(next => next.mode === 'tiers' ? { ...next, defaultTier: tier } : next, next => next.mode === 'tiers' && next.defaultTier === tier)} />}
    </div>
    {manager.mode === 'tiers' && view.managerViews && <TierRows config={manager} tiers={view.managerViews} view={view} t={t} edit={edit} nativeOnly
      change={(tier, route) => setManager(next => next.mode === 'tiers' ? { ...next, tiers: { ...next.tiers, [tier]: route } } : next, next => next.mode === 'tiers' && next.tiers[tier].model === route.model && next.tiers[tier].effort === route.effort)} />}
  </div>;
}

function DefaultTier({ value, t, change }: { value: RoleTier; t: T; change: (value: RoleTier) => void }) {
  return <label className="vspm-field"><span className="vspm-label">{t('sub.defaultTier')}</span>
    <select className="vspm-select" value={value} onChange={event => { const selected = ROLE_TIERS.find(tier => tier === event.target.value); if (selected) change(selected); }}>
      {ROLE_TIERS.map(tier => <option key={tier} value={tier}>{t(`sub.tier.${tier}`)}</option>)}
    </select>
  </label>;
}

function roleModelAvailable(model: ConsoleModelView, view: ConsoleV3View, readonly: boolean, nativeOnly: boolean) {
  return view.pool.models.includes(model.id) && model.effectiveSources.some(source => {
    const impl = model.implementations[source];
    return !!impl && (impl.execution !== 'external' || !nativeOnly && (!readonly || impl.readonlyRoles === 'trust-instructions'));
  });
}

function TierRows({ config, tiers, view, t, edit, readonly = false, nativeOnly = false, change }: {
  config: TierRoutes; tiers: Record<RoleTier, ConsoleTierView>; view: ConsoleV3View; t: T; edit: SectionsEdit;
  readonly?: boolean; nativeOnly?: boolean; change: (tier: RoleTier, route: TierRoute) => void;
}) {
  return <div className="vspm-tier-list">{ROLE_TIERS.map(tier => {
    const route = tiers[tier], model = view.models.find(m => m.id === route.model), effortOptions = model?.efforts ?? [];
    const candidates = view.models.filter(m => m.id === route.model || roleModelAvailable(m, view, readonly, nativeOnly));
    const recommended = view.models.find(item => item.id === route.recommendedModelId);
    const sources = route.sourceIds.map(sourceId => view.sources.find(source => source.id === sourceId)?.displayName ?? sourceId).join(' → ');
    return <fieldset className="vspm-tier" key={tier}>
      <legend>{t(`sub.tier.${tier}`)}{tier === config.defaultTier ? ` · ${t('sub.defaultTierMark')}` : ''}</legend>
      <div className="vspm-role-controls">
        <label className="vspm-field">
          <span className="vspm-label">{t('sub.model')}</span>
          <select className="vspm-select" value={route.model} onChange={event => change(tier, { model: event.target.value, effort: null })}>
            {candidates.map(item => <option key={item.id} value={item.id}>{modelDisplayName(item.id, item)}</option>)}
          </select>
        </label>
        {(effortOptions.length > 0 || route.effort !== null) && <label className="vspm-field">
          <span className="vspm-label">{t('sub.effort')}</span>
          <select className="vspm-select" value={route.effort ?? ''} onChange={event => change(tier, { model: route.model, effort: event.target.value || null })}>
            <option value="">{t('sub.defaultEffort')}</option>
            {[...new Set([...effortOptions, ...(route.effort ? [route.effort] : [])])].map(effort => <option key={effort} value={effort}>{effort}</option>)}
          </select>
        </label>}
      </div>
      {sources && <span className="vspm-row-sub">{fmt(t('sub.sourceChain'), { chain: sources })}</span>}
      {recommended && recommended.id !== route.model && <span className="vspm-row-sub">
        {fmt(t('sub.replacedBy'), { old: nameOf(view, route.model), next: nameOf(view, recommended.id) })}
        {recommended.replacesModelId === route.model && <button type="button" className="vspm-link" onClick={() => {
          void edit(s => ({ modelRouting: withReplacement(s.modelRouting, route.model, true) }), next => next.models.find(item => item.id === route.model)?.replacementState === 'restored');
        }}>{t('sub.restoreOld')}</button>}
        {candidates.includes(recommended) && <Button variant="ghost" size="sm" onClick={() => change(tier, { model: recommended.id, effort: route.effort })}>{t('sub.backToRecommended')}</Button>}
      </span>}
      {route.issues.length > 0 && <span className="vspm-notice-warn">{route.issues.map(issue => t(issue === 'modelUnavailable' ? 'sub.issue.modelUnavailable' : 'sub.issue.other')).join(' · ')}</span>}
    </fieldset>;
  })}</div>;
}
