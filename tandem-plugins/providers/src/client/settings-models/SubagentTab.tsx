/**
 * Settings › Subagents body: role assignment first — every role and the
 * Manager inherit the main conversation model unless the user picks a model,
 * which switches the role to explicit tiers — then, folded, the delegation
 * pool with descriptions (default library, user edits, inheritance, B-7
 * replacement). Every edit goes through the single VSP writer with readback
 * (H-9); see `SubagentsSection`. An inheriting role is written as its
 * metadata plus `mode: 'inheritParent'`, without `defaultTier` or `tiers`.
 */
import { useId, useRef, useState } from 'react';
import { Button, ConfirmPopover, Input, Switch } from '@deepseek-ai/dsh-client-ui-primitives';
import type {
  ConsoleModelView, ConsoleRoleView, ConsoleV3View, ExpertRoutingV4, ModelRouting, ConsoleTierView, RoleTier, TierRoutes, TierRoute, TieredRole,
} from '../../console-v3-contract.js';
import { ROLE_TIERS } from '../../console-v3-contract.js';
import { modelDisplayName } from '../../model-display-name.js';
import type { ModelsKey } from './locales.js';

type T = (key: ModelsKey) => string;

/** Section edit handed to the page's single writer. */
export type SectionsEdit = (
  next: (sections: { modelRouting: ModelRouting; expertRouting: ExpertRoutingV4 }) => { modelRouting?: ModelRouting; expertRouting?: ExpertRoutingV4<TieredRole> },
  applied: (view: ConsoleV3View) => boolean,
) => Promise<void>;

const INHERIT = '__inherit__';
const CUSTOM = '__tiers__';

/** The stored form of an inheriting role: its metadata and mode only. */
function inheritingRole(role: TieredRole): TieredRole {
  return { label: role.label, access: role.access, description: role.description, mode: 'inheritParent', onAllSourcesDown: role.onAllSourcesDown };
}

/**
 * Drop the materialized tiers the read view attaches to inheriting roles.
 * @param expert - expert routing as edited.
 * @returns the routing in its stored form.
 */
export function storedExpertRouting(expert: ExpertRoutingV4<TieredRole>): ExpertRoutingV4<TieredRole> {
  return { ...expert, roles: Object.fromEntries(Object.entries(expert.roles).map(([id, role]) => [id, role.mode === 'inheritParent' ? inheritingRole(role) : role])) };
}

/** Whether a role view and the Manager all inherit already. */
function allInherit(view: ConsoleV3View): boolean {
  return view.roles.every(role => role.mode === 'inheritParent') && view.config.expertRouting.positionDefaults.manager.mode === 'inheritParent';
}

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

function withRole(expert: ExpertRoutingV4, id: string, change: (role: ExpertRoutingV4['roles'][string]) => void): ExpertRoutingV4<TieredRole> {
  const next = structuredClone(expert);
  const role = next.roles[id];
  if (role) change(role);
  return storedExpertRouting(next);
}

function withRoleRoute(expert: ExpertRoutingV4, id: string, model: string | undefined): ExpertRoutingV4<TieredRole> {
  const next: ExpertRoutingV4<TieredRole> = structuredClone(expert);
  const role = next.roles[id];
  if (role) {
    const route = { model: model ?? '', effort: null };
    next.roles[id] = model === undefined
      ? { ...role, mode: 'inheritParent' }
      : { ...role, mode: 'tiers', defaultTier: 'standard', tiers: { fast: { ...route }, standard: { ...route }, hard: { ...route } } };
  }
  return storedExpertRouting(next);
}

function withAllInherit(expert: ExpertRoutingV4): ExpertRoutingV4<TieredRole> {
  const next: ExpertRoutingV4<TieredRole> = structuredClone(expert);
  for (const [id, role] of Object.entries(next.roles)) next.roles[id] = { ...role, mode: 'inheritParent' };
  return storedExpertRouting({ ...next, positionDefaults: { manager: { mode: 'inheritParent' } } });
}

/**
 * Render the Subagents body: roles, then the folded model pool.
 * @param props - current view, translator, and the single writer.
 * @returns the body content.
 */
export function SubagentTab({ view, t, edit }: { view: ConsoleV3View; t: T; edit: SectionsEdit }) {
  const pool = new Set(view.config.modelRouting.subagentPool.models);
  const [query, setQuery] = useState('');
  const [poolOpen, setPoolOpen] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const resetRef = useRef<HTMLButtonElement>(null);
  const poolId = useId();
  const inheriting = allInherit(view);
  const replaced = view.models.filter(model => model.replacementState === 'replaced' && model.replacedByModelId !== undefined);
  const visible = view.models
    .filter(model => model.available || pool.has(model.id))
    .filter(model => !query || `${model.name} ${model.vendor} ${model.id}`.toLowerCase().includes(query.toLowerCase()));
  const resetAll = () => {
    setConfirmReset(false);
    void edit(s => ({ expertRouting: withAllInherit(s.expertRouting) }), allInherit);
  };
  return (
    <div className="vspm-list">
      <div className="vspm-toolbar">
        <Button ref={resetRef} variant="outline" size="sm" disabled={inheriting} onClick={() => setConfirmReset(true)}>{t('sub.resetAllInherit')}</Button>
      </div>
      <ConfirmPopover open={confirmReset} anchorRef={resetRef}
        labels={{ question: t('sub.resetAllQuestion'), impact: t('sub.resetAllImpact'), confirm: t('sub.resetAllInherit'), cancel: t('detail.cancel'), dragHandle: t('detail.dragHandle') }}
        onCancel={() => setConfirmReset(false)} onConfirm={resetAll} />
      <section className="vspm-group">
        <h3 className="vspm-group-title">{t('sub.roles')}</h3>
        <div className="vspm-card">
          {view.roles.length === 0 && <p className="vspm-empty">{t('sub.rolesEmpty')}</p>}
          {view.roles.map(role => <RoleRow key={role.id} role={role} view={view} t={t} edit={edit} />)}
          <ManagerRow view={view} t={t} edit={edit} />
        </div>
        {view.pool.models.length === 0 && <p className="vspm-hint">{t('sub.poolEmptyHint')}</p>}
      </section>
      <section className="vspm-group">
        <button type="button" className="vspm-disclosure" aria-expanded={poolOpen} aria-controls={poolId} onClick={() => setPoolOpen(open => !open)}>
          <span className="vspm-disclosure-mark" aria-hidden="true">{poolOpen ? '▾' : '▸'}</span>
          {t('sub.poolSection')}
        </button>
        {poolOpen && (
          <div id={poolId} className="vspm-list">
            {replaced.length > 0 && (
              <p className="vspm-banner" role="status">{fmt(t('sub.replacedSummary'), { count: replaced.length })}</p>
            )}
            <Input type="search" aria-label={t('sub.search')} placeholder={t('sub.search')} value={query} onChange={event => setQuery(event.target.value)} />
            <div className="vspm-card">
              {visible.length === 0 && <p className="vspm-empty">{query ? fmt(t('sub.noMatch'), { query }) : t('sub.empty')}</p>}
              {visible.map(model => <PoolRow key={model.id} model={model} view={view} inPool={pool.has(model.id)} t={t} edit={edit} />)}
            </div>
          </div>
        )}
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
  const readonly = role.access === 'read';
  const inherit = role.mode === 'inheritParent';
  const candidates = view.models.filter(model => roleModelAvailable(model, view, readonly, false));
  const choose = (value: string) => {
    if (value === CUSTOM) return;
    const model = value === INHERIT ? undefined : value;
    if (model !== undefined && !candidates.some(candidate => candidate.id === model)) return;
    void edit(s => ({ expertRouting: withRoleRoute(s.expertRouting, role.id, model) }), (next) => {
      const found = next.roles.find(item => item.id === role.id);
      return model === undefined ? found?.mode === 'inheritParent' : found?.mode !== 'inheritParent' && found?.tiers.standard.model === model;
    });
  };
  return (
    <div className="vspm-role">
      <div className="vspm-role-line">
        <span className="vspm-role-head">
          <span className="vspm-row-name">{role.label}</span>
          <span className="vspm-tag">{readonly ? t('sub.readonly') : t('sub.writable')}</span>
        </span>
        <select className="vspm-select" aria-label={fmt(t('sub.routeOf'), { name: role.label })} value={inherit ? INHERIT : CUSTOM} onChange={event => choose(event.target.value)}>
          <option value={INHERIT}>{t('sub.inheritMain')}</option>
          {!inherit && <option value={CUSTOM}>{t('sub.customTiers')}</option>}
          {candidates.map(model => <option key={model.id} value={model.id}>{modelDisplayName(model.id, model)}</option>)}
        </select>
      </div>
      {!inherit && (
        <>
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
          <TierRows config={role} tiers={role.tierViews} view={view} t={t} edit={edit} readonly={readonly}
            change={(tier, route) => setRole(r => { r.tiers[tier] = route; }, r => r?.tiers[tier].model === route.model && r.tiers[tier].effort === route.effort)} />
        </>
      )}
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
    <div className="vspm-role-line">
      <span className="vspm-role-head"><span className="vspm-row-name">{t('sub.manager')}</span></span>
        <select className="vspm-select" aria-label={fmt(t('sub.routeOf'), { name: t('sub.manager') })} value={manager.mode === 'tiers' ? 'tiers' : ''} onChange={event => {
          const model = event.target.value;
          if (!model) setManager(() => ({ mode: 'inheritParent' }), next => next.mode === 'inheritParent');
          else if (initialModels.some(candidate => candidate.id === model)) {
            setManager(() => ({ mode: 'tiers', defaultTier: 'standard', tiers: { fast: { model, effort: null }, standard: { model, effort: null }, hard: { model, effort: null } } }), next => next.mode === 'tiers' && next.tiers.standard.model === model);
          }
        }}>
          <option value="">{t('sub.inheritMain')}</option>
          {manager.mode === 'tiers' ? <option value="tiers">{t('sub.managerTiers')}</option> : initialModels.map(m => <option key={m.id} value={m.id}>{modelDisplayName(m.id, m)}</option>)}
        </select>
    </div>
    <div className="vspm-role-controls">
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
