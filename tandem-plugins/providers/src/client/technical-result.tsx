/** Tool-name-specific compact results with the native Tool view as the fallback. */
import React, { useId, useMemo } from 'react';
import { GenericToolCard, type GenericToolCardProps } from '@deepseek-ai/dsh-client-ui-tool/src/client/tool/toolviews/GenericToolCard.tsx';
import { TECHNICAL_RESULT_TOOLS, technicalResultModel, technicalResultZh, technicalResultEn, type TechnicalResultModel, type TechnicalTranslate } from './technical-result-data.js';
import styles from './technical-result.css';
import { DetailsBlock, Disclosure as DisclosureRow } from '@deepseek-ai/dsh-client-ui-primitives';

type Disclosure = () => { expanded: boolean; toggle(): void };
export interface TechnicalResultCardProps {
  model: TechnicalResultModel;
  useDisclosure: Disclosure;
  technicalT: TechnicalTranslate;
  inspect?: () => void;
}
function TechnicalIcon({ kind }: { kind: TechnicalResultModel['kind'] }) {
  const path = kind === 'team' || kind === 'runtime'
    ? 'M8 8a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5ZM3 14v-1a4 4 0 0 1 8 0v1M12 3a2 2 0 0 1 0 4M13 10a3 3 0 0 1 2 3v1'
    : kind === 'browser' ? 'M2 3h12v10H2ZM2 6h12M4 4.5h.1M6 4.5h.1'
      : kind === 'schedule' || kind === 'job' ? 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM8 4v4l3 2'
        : 'M2 4h12M2 8h12M2 12h12M5 2v4M11 6v4M6 10v4';
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={path} /></svg>;
}
/** Raw tool output behind a collapsed Disclosure (H-7); the body mounts only while open and is copyable. */
function RawTechnicalResult({ raw, label, copyLabel, copiedLabel }: { raw: string; label: string; copyLabel: string; copiedLabel: string }) {
  const [open, setOpen] = React.useState(false);
  return <DisclosureRow open={open} onOpenChange={setOpen} label={label} className="vsp-technical-raw">
    <DetailsBlock text={raw} copyLabel={copyLabel} copiedLabel={copiedLabel} />
  </DisclosureRow>;
}
/** A disclosure keeps raw output unmounted until opened.
 * @param props - Parsed result, localized labels and native disclosure state.
 * @returns One compact row with optional details.
 */
export function TechnicalResultCard({ model, useDisclosure, technicalT: t, inspect }: TechnicalResultCardProps) {
  const { expanded, toggle } = useDisclosure();
  const bodyId = useId();
  return <div className="vsp-technical-result" data-technical-kind={model.kind}>
    <button type="button" className="vsp-technical-summary" aria-expanded={expanded} aria-controls={bodyId} onClick={toggle} title={`${t(model.title)} · ${model.summary}`}>
      <span className="vsp-technical-icon"><TechnicalIcon kind={model.kind} /></span>
      <span className="vsp-technical-title">{t(model.title)}</span>
      <span className="vsp-technical-separator" aria-hidden="true">·</span>
      <span className="vsp-technical-text">{model.summary}</span>
      <svg className="vsp-technical-chevron" data-open={expanded || undefined} width="12" height="12" viewBox="0 0 16 16" aria-hidden="true"><path d="m6 3 5 5-5 5" fill="none" stroke="currentColor" strokeWidth="1.3" /></svg>
    </button>
    {expanded && <div className="vsp-technical-body" id={bodyId}>
      {model.fields.length > 0 && <dl>{model.fields.map((field, index) => <React.Fragment key={`${field.label}-${index}`}><dt>{t(field.label)}</dt><dd>{field.value}</dd></React.Fragment>)}</dl>}
      {model.rows.length > 0 && <ul>{model.rows.map((row, index) => <li key={index}><span>{row.title}</span>{row.detail && <span className="vsp-technical-detail">{row.detail}</span>}</li>)}</ul>}
      {model.omitted && <p className="vsp-technical-limit">{t('truncated', { count: model.rows.length })}</p>}
      <RawTechnicalResult raw={model.raw} label={t('raw')} copyLabel={t('copy')} copiedLabel={t('copied')} />
      {inspect && <button type="button" className="vsp-technical-inspect" onClick={inspect}>{t('inspect')}</button>}
    </div>}
  </div>;
}
export type TechnicalToolResultProps = GenericToolCardProps & { technicalT: TechnicalTranslate };
/** Preparing, failed, mixed-media and unknown results retain the native card.
 * @param props - Native Tool owner props and technical result translations.
 * @returns The recognized result or its native fallback.
 */
export function TechnicalToolResult(props: TechnicalToolResultProps) {
  const model = useMemo(() => props.phase === 'result' ? technicalResultModel(props.toolName, props.block, props.technicalT) : null, [props.phase, props.toolName, props.block, props.technicalT]);
  return model ? <TechnicalResultCard model={model} useDisclosure={props.useDisclosure} technicalT={props.technicalT} inspect={props.inspect} /> : <GenericToolCard {...props} />;
}
interface TechnicalResultContext {
  effect(setup: () => (() => void), label?: string): void;
  get(name: string): unknown;
  slots: { inject(name: string, setup: () => unknown): void; register(options: unknown, component: React.ComponentType<TechnicalToolResultProps>): unknown };
}
/** Register known technical tools with native fallback rendering.
 * @param ctx - Client slot and locale context.
 * @param nativeCss - Compiled CSS modules used by the native fallback.
 */
export function installTechnicalResults(ctx: TechnicalResultContext, nativeCss: string): void {
  const locale = ctx.get('locale') as { register(namespace: string, values: unknown): () => void; bind(namespace: string): TechnicalTranslate };
  ctx.effect(() => locale.register('vsp.technical', { zh: technicalResultZh, en: technicalResultEn }), 'VSP: technical result copy');
  ctx.effect(() => {
    const style = document.createElement('style');
    style.dataset.plugin = 'vsp-technical'; style.textContent = `${nativeCss}\n${styles}`; document.head.append(style);
    return () => style.remove();
  }, 'VSP: compact technical results');
  ctx.slots.inject('tool.call.toolview', function* () {
    for (const toolName of TECHNICAL_RESULT_TOOLS) yield ctx.slots.register({ name: 'tool.call.toolview', key: toolName, priority: -20, locale: 'conversation', inject: () => ({ technicalT: locale.bind('vsp.technical') }) }, TechnicalToolResult);
  });
}
