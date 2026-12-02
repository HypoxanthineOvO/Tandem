/**
 * Catalog operations (VSP-031, 04-modules §5.4 MF-21): pull from source, check new versions, edit,
 * clear. Every operation previews first and applies only after confirmation. Exported for the
 * Settings Provider detail ("available models"), which embeds the same component.
 *
 * Failure rules: an expired preview or revision conflict reads the catalog again, says so, and
 * previews again; an apply failure reads back and never resends (H-9).
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Button, Disclosure, ErrorState, IconChevronDownOutlineRegular, IconDownloadOutlineRegular, IconEditOutlineRegular,
  IconRefreshOutlineRegular, IconTrashOutlineRegular, Input, Menu, Modal, Tag,
} from '@deepseek-ai/dsh-client-ui-primitives';
import {
  applyCatalog, previewCatalog, readCatalog,
  type CatalogEditChange, type CatalogOp, type CatalogPreview, type CatalogRow, type CatalogView, type StatusRpc,
} from './data-sources.js';
import { statusZh, type StatusKey, type StatusT } from './locales.js';

export interface CatalogSourceOption { id: string; name: string }

type OpKind = CatalogOp['kind'];
const OP_LABEL: Record<OpKind, StatusKey> = { syncUpstream: 'opSyncUpstream', syncLatest: 'opSyncLatest', edit: 'opEdit', clear: 'opClear' };
const RETRY_CODES = new Set(['CATALOG_REVISION_CONFLICT', 'CATALOG_PREVIEW_EXPIRED']);

/** Localized message for a catalog failure code; the raw code goes to the details row only (H-5). */
export function catalogErrorText(code: string, t: StatusT): string {
  const key = `err_${code}`;
  return Object.hasOwn(statusZh, key) ? t(key as StatusKey) : t('err_generic');
}

interface PreviewState { op: CatalogOp; preview?: CatalogPreview; busy: 'preview' | 'apply' | null; error?: string; notice?: string }

/**
 * Toolbar with the source selector and the four operations, plus the preview, edit and clear dialogs.
 * @param props.sources - selectable sources (catalogs are maintained per source).
 * @param props.sourceId - controlled selected source; omitted, the component keeps its own.
 * @param props.onApplied - called after a successful apply so the owner can re-read models.
 */
export function CatalogOperations({ rpc, t, sources, sourceId: controlled, onSourceChange, onApplied }: {
  rpc: StatusRpc; t: StatusT; sources: readonly CatalogSourceOption[];
  sourceId?: string | undefined; onSourceChange?: (id: string | undefined) => void; onApplied?: () => void;
}) {
  const [own, setOwn] = useState<string | undefined>(undefined);
  const sourceId = controlled ?? own;
  const choose = (id: string | undefined) => { setOwn(id); onSourceChange?.(id); };
  const [catalog, setCatalog] = useState<CatalogView | undefined>();
  const [readError, setReadError] = useState<string | undefined>();
  const [pickerOpen, setPickerOpen] = useState(false);
  const [clearOpen, setClearOpen] = useState(false);
  const [editOpen, setEditOpen] = useState(false);
  const [pendingOp, setPendingOp] = useState<OpKind | undefined>();
  const [preview, setPreview] = useState<PreviewState | undefined>();
  const [result, setResult] = useState<{ text: string; restore?: number } | undefined>();
  const latest = useRef<string | undefined>(sourceId);
  latest.current = sourceId;

  const reload = useCallback(async (id: string) => {
    const read = await readCatalog(rpc, id);
    if (latest.current !== id) return undefined;
    if (read.ok) { setCatalog(read.value); setReadError(undefined); return read.value; }
    setReadError(read.code); return undefined;
  }, [rpc]);
  useEffect(() => { setCatalog(undefined); setResult(undefined); if (sourceId) void reload(sourceId); }, [sourceId, reload]);

  const runPreview = useCallback(async (op: CatalogOp, base: CatalogView, notice?: string, retried = false) => {
    setPreview({ op, busy: 'preview', ...(notice ? { notice } : {}) });
    const response = await previewCatalog(rpc, base.sourceId, base.revision, op);
    if (response.ok) { setPreview({ op, preview: response.value, busy: null, ...(notice ? { notice } : {}) }); return; }
    if (RETRY_CODES.has(response.code) && !retried) {
      const fresh = await reload(base.sourceId);
      if (fresh) { await runPreview(op, fresh, t('contentChanged'), true); return; }
    }
    setPreview({ op, busy: null, error: response.code });
  }, [rpc, reload, t]);

  const start = (op: CatalogOp) => {
    if (!catalog) return;
    setResult(undefined); setClearOpen(false); setEditOpen(false);
    void runPreview(op, catalog);
  };

  const apply = async () => {
    if (!preview?.preview || !catalog) return;
    const current = preview;
    setPreview({ ...current, busy: 'apply' });
    const response = await applyCatalog(rpc, catalog.sourceId, current.preview!.baseRevision, current.preview!.previewId);
    if (response.ok) {
      setCatalog(response.value.catalog); setPreview(undefined);
      const { added, updated, removed } = response.value.applied;
      setResult({ text: t('applied', { a: added, u: updated, r: removed }), ...(response.value.restorePreviewAvailable ? { restore: removed } : {}) });
      onApplied?.();
      return;
    }
    // H-9: read back, never resend the apply. Expired/conflict previews are recomputed for review.
    const fresh = await reload(catalog.sourceId);
    if (fresh && RETRY_CODES.has(response.code)) { await runPreview(current.op, fresh, t('contentChanged'), true); return; }
    setPreview({ ...current, busy: null, error: response.code, notice: t('applyUnknown') });
  };

  /** A single non-removing edit saves in one step (preview → apply without the dialog). */
  const quickEdit = async (change: CatalogEditChange) => {
    if (!catalog) return;
    const op: CatalogOp = { kind: 'edit', changes: [change] };
    const response = await previewCatalog(rpc, catalog.sourceId, catalog.revision, op);
    if (!response.ok) { setEditOpen(false); await runPreview(op, (await reload(catalog.sourceId)) ?? catalog, RETRY_CODES.has(response.code) ? t('contentChanged') : undefined); return; }
    const applied = await applyCatalog(rpc, catalog.sourceId, response.value.baseRevision, response.value.previewId);
    if (applied.ok) { setCatalog(applied.value.catalog); onApplied?.(); return; }
    await reload(catalog.sourceId);
    setResult({ text: catalogErrorText(applied.code, t) });
  };

  const trigger = (kind: OpKind) => {
    if (!sourceId) { setPendingOp(kind); setPickerOpen(true); return; }
    if (kind === 'edit') setEditOpen(true);
    else if (kind === 'clear') setClearOpen(open => !open);
    else start({ kind });
  };
  useEffect(() => {
    if (!pendingOp || !catalog || catalog.sourceId !== sourceId) return;
    const kind = pendingOp; setPendingOp(undefined); trigger(kind);
  }, [catalog]);

  const selected = sources.find(source => source.id === sourceId);
  const discoveryOff = catalog?.discoveryCapability !== 'readonly';
  const labels = { details: t('details'), copy: t('copy'), copied: t('copied') };
  return <div className="vst-catalog">
    <div className="vst-catalog-bar">
      <Menu open={pickerOpen} onClose={() => { setPickerOpen(false); setPendingOp(undefined); }} selectedId={sourceId ?? ''}
        onSelect={id => { setPickerOpen(false); choose(id || undefined); }}
        items={[{ id: '', label: t('catalogAllSources') }, ...sources.map(source => ({ id: source.id, label: source.name }))]}
        anchor={<Button variant="outline" size="sm" aria-haspopup="menu" aria-expanded={pickerOpen} onClick={() => setPickerOpen(open => !open)}>
          {t('catalogSource', { name: selected?.name ?? t('catalogAllSources') })}<IconChevronDownOutlineRegular size={16} />
        </Button>} />
      <Button variant="outline" size="sm" icon={<IconDownloadOutlineRegular size={16} />} title={t('opSyncUpstreamHint')}
        disabled={!!sourceId && (!catalog || discoveryOff)} disabledReason={catalog && discoveryOff ? t('discoveryUnsupported') : undefined}
        onClick={() => trigger('syncUpstream')}>{t('opSyncUpstream')}</Button>
      <Button variant="outline" size="sm" icon={<IconRefreshOutlineRegular size={16} />} title={t('opSyncLatestHint')} disabled={!!sourceId && !catalog} onClick={() => trigger('syncLatest')}>{t('opSyncLatest')}</Button>
      <Button variant="outline" size="sm" icon={<IconEditOutlineRegular size={16} />} disabled={!!sourceId && !catalog} onClick={() => trigger('edit')}>{t('opEdit')}</Button>
      <Menu open={clearOpen} onClose={() => setClearOpen(false)} onSelect={id => start({ kind: 'clear', target: id === 'all' ? 'all' : 'manualOverrides' })}
        items={[{ id: 'manualOverrides', label: <span className="vst-menu-two"><span>{t('clearManual')}</span><span className="vst-muted vst-small">{t('clearManualHint')}</span></span> },
          { id: 'all', danger: true, label: <span className="vst-menu-two"><span>{t('clearAll')}</span><span className="vst-small">{t('clearAllHint')}</span></span> }]}
        anchor={<Button variant="outline" size="sm" icon={<IconTrashOutlineRegular size={16} />} aria-haspopup="menu" aria-expanded={clearOpen} disabled={!!sourceId && !catalog} onClick={() => trigger('clear')}>{t('opClear')}</Button>} />
    </div>
    {catalog && discoveryOff && <p className="vst-muted vst-small vst-inline-reason">{t('discoveryUnsupported')}</p>}
    {readError && <ErrorState layout="inline" message={t('readFailedSection')} details={readError} labels={labels} actions={[{ label: t('retry'), onClick: () => { if (sourceId) void reload(sourceId); } }]} />}
    {result && <p className="vst-result" role="status">
      {result.restore !== undefined ? t('restoreAvailable', { n: result.restore }) : result.text}
      {result.restore !== undefined && <Button variant="ghost" size="sm" disabled={discoveryOff} disabledReason={t('discoveryUnsupported')} onClick={() => start({ kind: 'syncUpstream' })}>{t('restorePreview')}</Button>}
    </p>}
    <PreviewDialog state={preview} t={t} onCancel={() => setPreview(undefined)} onApply={() => { void apply(); }} />
    {catalog && <EditDialog open={editOpen} catalog={catalog} sourceName={selected?.name ?? catalog.sourceId} t={t}
      onClose={() => setEditOpen(false)} onQuick={change => { void quickEdit(change); }} onPreview={change => start({ kind: 'edit', changes: [change] })} />}
  </div>;
}

function RowList({ rows, t }: { rows: readonly CatalogRow[]; t: StatusT }) {
  return <ul className="vst-preview-list">{rows.map(row => <li key={row.implementationId}>
    <span>{row.displayName ?? row.wireModelId}</span>
    {row.displayName && <span className="vst-muted vst-small"> · {row.wireModelId}</span>}
    {row.origin === 'manual' && <Tag tone="outline" className="vst-manual">{t('manual')}</Tag>}
  </li>)}</ul>;
}

function PreviewDialog({ state, t, onCancel, onApply }: { state: PreviewState | undefined; t: StatusT; onCancel: () => void; onApply: () => void }) {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  if (!state) return null;
  const changes = state.preview?.changes;
  const total = changes ? changes.add.length + changes.update.length + changes.remove.length : 0;
  const danger = state.op.kind === 'clear';
  const applyLabel = state.op.kind === 'clear' ? t(state.op.target === 'all' ? 'applyClearAll' : 'applyClearManual') : t('apply');
  const section = (id: string, label: string, rows: readonly CatalogRow[]) => rows.length > 0 && <Disclosure open={open[id] ?? rows.length <= 8} onOpenChange={next => setOpen(current => ({ ...current, [id]: next }))} label={label}>
    <RowList rows={rows} t={t} />
  </Disclosure>;
  return <Modal open onClose={onCancel} title={t('previewTitle', { op: t(OP_LABEL[state.op.kind]) })} closeLabel={t('close')}
    footer={<div className="vst-dialog-actions">
      <Button variant="outline" onClick={onCancel}>{t('cancel')}</Button>
      <Button variant={danger ? 'danger-confirm' : 'primary'} disabled={!state.preview || total === 0 || state.busy !== null} onClick={onApply}>{state.busy === 'apply' ? t('applying') : applyLabel}</Button>
    </div>}>
    <div className="vst-preview">
      {state.notice && <p className="vst-notice" role="status">{state.notice}</p>}
      {state.busy === 'preview' && <p className="vst-muted" aria-busy="true">{t('previewing')}</p>}
      {state.error && <ErrorState layout="inline" message={catalogErrorText(state.error, t)} details={state.error} labels={{ details: t('details'), copy: t('copy'), copied: t('copied') }} />}
      {changes && <>
        {total === 0 && <p className="vst-muted">{t('noChanges')}</p>}
        {section('add', t('willAdd', { n: changes.add.length }), changes.add)}
        {section('update', t('willUpdate', { n: changes.update.length }), changes.update)}
        {section('remove', t('willRemove', { n: changes.remove.length }), changes.remove)}
        {changes.unchangedCount > 0 && <p className="vst-muted vst-small">{t('unchanged', { n: changes.unchangedCount })}</p>}
        {state.preview!.recommendationChanges.length > 0 && <section>
          <h3 className="vst-section-title">{t('recommendationChanges')}</h3>
          <ul className="vst-preview-list">{state.preview!.recommendationChanges.map(change => <li key={change.canonicalModelId}>{t('recommendationLine', { from: change.canonicalModelId, to: change.replacedByModelId ?? '' })}</li>)}</ul>
        </section>}
        {state.preview!.warnings.length > 0 && <section>
          <h3 className="vst-section-title">{t('warnings')}</h3>
          <ul className="vst-preview-list">{state.preview!.warnings.map(warning => <li key={warning}>{warning}</li>)}</ul>
        </section>}
      </>}
    </div>
  </Modal>;
}

function EditRow({ row, t, onQuick, onPreview }: { row: CatalogRow; t: StatusT; onQuick: (change: CatalogEditChange) => void; onPreview: (change: CatalogEditChange) => void }) {
  const [name, setName] = useState(row.displayName ?? '');
  const changed = name.trim() !== (row.displayName ?? '') && name.trim() !== '';
  return <li className="vst-edit-row">
    <span className="vst-edit-id">{row.wireModelId}{row.origin === 'manual' && <Tag tone="outline" className="vst-manual">{t('manual')}</Tag>}</span>
    <Input aria-label={`${t('displayName')} · ${row.wireModelId}`} value={name} onChange={event => setName(event.target.value)} />
    <Button size="sm" variant="outline" disabled={!changed} onClick={() => onQuick({ action: 'upsert', implementationId: row.implementationId, wireModelId: row.wireModelId, patch: { displayName: name.trim() } })}>{t('rename')}</Button>
    <Button size="sm" variant="danger" title={t('removeHint')} onClick={() => onPreview({ action: 'remove', implementationId: row.implementationId })}>{t('remove')}</Button>
  </li>;
}

function EditDialog({ open, catalog, sourceName, t, onClose, onQuick, onPreview }: {
  open: boolean; catalog: CatalogView; sourceName: string; t: StatusT;
  onClose: () => void; onQuick: (change: CatalogEditChange) => void; onPreview: (change: CatalogEditChange) => void;
}) {
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [wireId, setWireId] = useState('');
  const [display, setDisplay] = useState('');
  const visible = catalog.rows.filter(row => !row.suppressed);
  const hidden = catalog.rows.filter(row => row.suppressed);
  return <Modal open={open} onClose={onClose} title={t('editTitle', { name: sourceName })} closeLabel={t('close')}
    footer={<div className="vst-dialog-actions"><Button variant="outline" onClick={onClose}>{t('close')}</Button></div>}>
    <div className="vst-edit">
      <form className="vst-edit-add" onSubmit={event => { event.preventDefault(); if (!wireId.trim()) return; onQuick({ action: 'upsert', wireModelId: wireId.trim(), patch: display.trim() ? { displayName: display.trim() } : {} }); setWireId(''); setDisplay(''); }}>
        <Input aria-label={t('wireModelId')} placeholder={t('wireModelId')} value={wireId} onChange={event => setWireId(event.target.value)} data-modal-autofocus />
        <Input aria-label={t('displayName')} placeholder={t('displayName')} value={display} onChange={event => setDisplay(event.target.value)} />
        <Button type="submit" size="sm" variant="primary" disabled={!wireId.trim()}>{t('addModel')}</Button>
      </form>
      <ul className="vst-edit-list">{visible.map(row => <EditRow key={row.implementationId} row={row} t={t} onQuick={onQuick} onPreview={onPreview} />)}</ul>
      {hidden.length > 0 && <Disclosure open={hiddenOpen} onOpenChange={setHiddenOpen} label={t('hiddenFold', { n: hidden.length })}>
        <ul className="vst-edit-list">{hidden.map(row => <li key={row.implementationId} className="vst-edit-row">
          <span className="vst-edit-id">{row.displayName ?? row.wireModelId}</span>
          <Button size="sm" variant="outline" onClick={() => onPreview({ action: 'unsuppress', implementationId: row.implementationId })}>{t('unsuppress')}</Button>
        </li>)}</ul>
      </Disclosure>}
    </div>
  </Modal>;
}
