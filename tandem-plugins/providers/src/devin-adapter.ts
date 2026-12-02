import { createHash } from 'node:crypto';
import { LlmAdapter, LlmError, ReasoningEffortId, ToolCallId, attributionHeaders, type GenerateOptions, type LlmResolvedModelInfo, type ContentBlock, type StreamChunk } from '@deepseek-ai/dsh-llm';
import type { CredentialProvider } from '@deepseek-ai/dsh-credentials';
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment';
import { readAccess } from './auth.js';
import { DevinChatProvider } from './devin/chatProvider.js';
import { DEVIN_BASE_URL, DEVIN_CHAT_PATH } from './devin/wire.js';
import { fetchDevinModels } from './devin/catalog.js';
import type { ModelRecord, Message, Content } from './devin/contract.js';

export class DevinAdapter extends LlmAdapter {
  private catalog: Record<string, ModelRecord> = {};
  private expires = 0;
  private hasSuccessfulCatalog = false;
  private account = '';
  private pending?: Promise<Record<string, ModelRecord>>;
  catalogError?: string;
  constructor(private credentials: CredentialProvider, private request: typeof fetch, private attachments: () => AttachmentStore | undefined,
    private network?: (purpose: 'catalog' | 'refresh' | 'inference', model: string | undefined, onDispatch?: () => void) => typeof fetch | undefined) { super(); }
  providerInfo() { return { id: 'devin', name: 'Devin' }; }
  clear(): void { this.catalog = {}; this.expires = 0; this.account = ''; this.pending = undefined; this.catalogError = undefined; this.hasSuccessfulCatalog = false; }
  async refreshCatalog() { this.expires = 0; return this.listModels(); }
  async records(signal?: AbortSignal): Promise<Record<string, ModelRecord>> {
    signal?.throwIfAborted();
    const request = this.network?.('catalog', undefined) ?? this.request;
    const access = await readAccess(this.credentials, 'devin');
    signal?.throwIfAborted();
    if (!access) return {};
    const account = createHash('sha256').update(access.token).digest('hex');
    if (account !== this.account) { this.clear(); this.account = account; }
    if (this.expires > Date.now()) return this.catalog;
    if (this.pending) return this.waitCatalog(this.pending, account, signal);
    const pending = fetchDevinModels(access.token, 'devin', undefined, undefined, request).then(records => {
      if (this.account === account) {
        const available = Object.keys(records).length > 0;
        this.catalog = records; this.hasSuccessfulCatalog = available;
        this.expires = Date.now() + (available ? 300_000 : 30_000);
        this.catalogError = available ? undefined : 'catalogUnavailable';
      }
      if (this.account !== account) throw LlmError.fromFailure({ message: 'Devin account changed while discovering models.', code: 'AUTH_CHANGED' });
      return records;
    }).catch(error => {
      if (this.account !== account) throw LlmError.fromFailure({ message: 'Devin account changed while discovering models.', code: 'AUTH_CHANGED' });
      if (error instanceof LlmError && ['AUTH', 'AUTH_CHANGED', 'ABORTED'].includes(error.failure.code)) throw error;
      if (this.account === account) {
        if (this.hasSuccessfulCatalog) this.catalogError = 'catalogStale';
        else { this.catalog = {}; this.catalogError = 'catalogUnavailable'; }
        this.expires = Date.now() + 30_000;
      }
      return this.account === account ? this.catalog : {};
    }).finally(() => { if (this.pending === pending) this.pending = undefined; });
    this.pending = pending;
    return this.waitCatalog(pending, account, signal);
  }
  private waitCatalog(pending: Promise<Record<string, ModelRecord>>, account: string, signal?: AbortSignal): Promise<Record<string, ModelRecord>> {
    return new Promise((resolve, reject) => {
      const abort = () => reject(signal?.reason ?? new Error('Model discovery cancelled.'));
      if (signal?.aborted) { abort(); return; }
      signal?.addEventListener('abort', abort, { once: true });
      pending.then(value => { if (signal?.aborted) abort(); else if (this.account !== account) reject(LlmError.fromFailure({ message: 'Devin account changed while discovering models.', code: 'AUTH_CHANGED' })); else resolve(value); }, reject).finally(() => signal?.removeEventListener('abort', abort));
    });
  }
  async listModels() { return Object.entries(await this.records()).map(([alias, model]) => this.describe(alias.slice(6), model)); }
  private describe(id: string, value: ModelRecord): LlmResolvedModelInfo {
    const efforts = value.thinking?.efforts;
    return {
      provider: 'devin', id, name: value.displayName ?? id,
      context: { contextWindow: value.maxContextSize ?? 200000 }, defaultMaxTokens: value.maxOutputSize ?? 64000,
      inputModalities: value.capabilities?.includes('image_in') ? ['text', 'image'] : ['text'],
      reasoning: efforts?.length ? { efforts: efforts.map(effort => ({ id: ReasoningEffortId(effort), name: effort })), defaultEffort: value.thinking?.defaultEffort ? ReasoningEffortId(value.thinking.defaultEffort) : undefined } : undefined,
    };
  }
  async resolveModel(_provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const record = (await this.records(signal))[`devin/${model}`];
    if (!record) throw new LlmError('Devin model is unavailable. Sign in and refresh the model catalog.', 'UNKNOWN_MODEL');
    return this.describe(model, record);
  }
  async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    this.network?.('inference', model);
    const record = (await this.records(signal))[`devin/${model}`];
    if (!record) throw new LlmError('Devin model is unavailable. Sign in and refresh the model catalog.', 'UNKNOWN_MODEL');
    return { model: this.describe(model, record), stream: (options: GenerateOptions) => this.generate(options, record) };
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const prepared = await this.prepareCall(options.provider, options.model, options.signal);
    yield* prepared.stream(options);
  }
  private async *generate(options: GenerateOptions, model: ModelRecord): AsyncIterable<StreamChunk> {
    if (options.stop?.length) throw new LlmError('Devin does not support configured stop sequences.', 'UNSUPPORTED_OPTION');
    if (options.reasoningEffort && !model.thinking?.efforts?.includes(options.reasoningEffort)) throw new LlmError('This Devin model does not support the selected effort.', 'UNSUPPORTED_REASONING_EFFORT');
    const onDispatch = () => options.reportDispatch?.({ kind: 'transport' });
    const scoped = this.network?.('refresh', options.model);
    const chat = this.network?.('inference', options.model, onDispatch);
    const request: typeof fetch = (input, init) => {
      const url = new URL(input instanceof Request ? input.url : String(input), DEVIN_BASE_URL);
      if (url.pathname !== DEVIN_CHAT_PATH) return scoped ? scoped(input, { ...init, redirect: 'error' }) : this.request(input, init);
      if (chat) return chat(input, { ...init, redirect: 'error' });
      init?.signal?.throwIfAborted();
      const pending = this.request(input, init);
      onDispatch();
      return pending;
    };
    const access = await readAccess(this.credentials, 'devin');
    if (!access) throw new LlmError('Sign in to Devin first.', 'MISSING_CREDENTIAL');
    const history: Message[] = [];
    let system = options.system ?? '';
    for (const row of options.messages) {
      if (row.role === 'system') { system += `${system ? '\n\n' : ''}${row.content.filter(part => part.type === 'text').map(part => part.text).join('\n')}`; continue; }
      const content: Content[] = [];
      const toolCalls: Message['toolCalls'] = [];
      for (const part of row.content) {
        if (part.type === 'text') content.push({ type: 'text', text: part.text });
        else if (part.type === 'reasoning') content.push({ type: 'think', think: part.text });
        else if (part.type === 'tool-call') toolCalls.push({ id: part.id, name: part.name, arguments: part.arguments });
        else if (part.type === 'image') {
          if (part.offloaded) { content.push({ type: 'text', text: '[Earlier image omitted from context]' }); continue; }
          const attachments = this.attachments();
          if (!attachments) throw LlmError.fromFailure({ message: 'Image attachment storage is unavailable.', code: 'NO_ATTACHMENT_STORE' });
          const image = await attachments.readImage(part.attachment, options.signal);
          content.push({ type: 'image_url', imageUrl: { url: `data:${image.ref.mediaType};base64,${Buffer.from(image.data).toString('base64')}` } });
        } else throw new LlmError(`Unsupported Devin message content: ${part.type}`, 'UNSUPPORTED_CONTENT');
      }
      if (row.role === 'assistant') {
        const replay = row.source.replayState as { response?: { model?: string; signatures?: string[]; signature?: string; thinkingRedacted?: boolean } } | undefined;
        if (replay?.response?.model === options.model) {
          const signatures = replay.response.signatures ?? (replay.response.signature ? [replay.response.signature] : []);
          for (const signature of signatures) if (typeof signature === 'string') content.push({ type: 'think', think: '', encrypted: signature });
          if (replay.response.thinkingRedacted) content.push({ type: 'think', think: '', redacted: true });
        }
      }
      history.push({ role: row.role === 'developer' ? 'system' : row.role, content, toolCalls, toolCallId: row.role === 'tool' ? row.toolCallId : undefined });
    }
    const transport = new DevinChatProvider({ modelName: model.model, effortMapping: model.effortMapping, thinking: { defaultEffort: model.thinking?.defaultEffort }, apiKey: access.token, defaultHeaders: attributionHeaders() }, request);
    const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
    let hasUsage = false;
    // One provider attempt only; native policy decides whether another model may recover.
    options.signal?.throwIfAborted();
    const response = await transport.generate(system, options.tools ?? [], history, { signal: options.signal, cacheKey: options.sessionId, thinking: { effort: options.reasoningEffort }, maxCompletionTokens: options.maxTokens, sampling: { temperature: options.temperature } });
    const blocks = new Map<string, { index: number; block: ContentBlock }>();
    const signatures: string[] = [];
    for await (const part of response) {
      if (part.type === 'think' && part.encrypted) { signatures.push(part.encrypted); if (!part.think && !part.redacted) continue; }
      const kind = part.type === 'function' || part.type === 'tool_call_part' ? 'tool-call' : part.type === 'think' ? 'reasoning' : 'text';
      const key = `${kind}:${part.type === 'tool_call_part' ? part.index : part._streamIndex}`;
      let entry = blocks.get(key);
      if (!entry) {
        if (part.type === 'tool_call_part') throw LlmError.fromFailure({ message: 'Devin tool argument delta arrived without its call.', code: 'PROTOCOL' });
        const block: ContentBlock = part.type === 'function' ? { type: 'tool-call', id: ToolCallId(part.id), name: part.name, arguments: '' } : { type: kind as 'text' | 'reasoning', text: '' };
        entry = { index: blocks.size, block }; blocks.set(key, entry);
        yield { type: 'block-start', index: entry.index, blockType: entry.block.type };
      }
      if (entry.block.type === 'tool-call') {
        const delta = part.type === 'function' ? part.arguments : part.type === 'tool_call_part' ? part.argumentsPart : '';
        entry.block.arguments += delta;
        yield { type: 'tool-call-delta', index: entry.index, id: entry.block.id, name: entry.block.name, argumentsDelta: delta };
      } else if (entry.block.type === 'text' || entry.block.type === 'reasoning') {
        const text = part.type === 'text' ? part.text : part.type === 'think' ? part.think : '';
        entry.block.text += text;
        yield entry.block.type === 'text' ? { type: 'text-delta', index: entry.index, text } : { type: 'reasoning-delta', index: entry.index, text };
      }
    }
    for (const { index, block } of blocks.values()) yield { type: 'block-end', index, block };
    if (response.usage) {
      hasUsage = true;
      usage.inputTokens += response.usage.inputOther;
      usage.outputTokens += response.usage.output;
      usage.cacheReadTokens += response.usage.inputCacheRead;
      usage.cacheWriteTokens += response.usage.inputCacheCreation;
    }
    const usable = [...blocks.values()].some(({ block }) => block.type === 'tool-call' || (block.type === 'text' && block.text.trim().length > 0));
    const emptyStop = !usable && response.finishReason !== 'filtered' && response.finishReason !== 'truncated';
    if (hasUsage) yield { type: 'usage', usage };
    options.signal?.throwIfAborted();
    const diagnostic = `finish=${response.rawFinishReason ?? 'missing'}, blocks=${blocks.size}, outputTokens=${usage.outputTokens}, protocol=${JSON.stringify(response.diagnostics)}`;
    if (response.finishReason === 'unknown') throw LlmError.fromFailure({ message: `Devin returned an unrecognized stop reason (${diagnostic}).`, code: 'DEVIN_UNKNOWN_STOP_REASON' });
    if (response.finishReason === 'upstream_error') throw LlmError.fromFailure({ message: `Devin reported an upstream generation error (${diagnostic}).`, code: 'PROVIDER_ERROR' });
    if (response.finishReason === 'filtered') throw LlmError.fromFailure({ message: `Devin filtered the response (${diagnostic}).`, code: 'CONTENT_FILTER' });
    if (emptyStop) {
      const reasoningOnly = blocks.size > 0 && [...blocks.values()].every(({ block }) => block.type === 'reasoning');
      const emptyKind = blocks.size === 0 && usage.outputTokens > 0 ? 'BILLED_WITHOUT_PARSED_CONTENT' : reasoningOnly ? 'REASONING_ONLY' : 'NO_USABLE_CONTENT';
      throw new LlmError(`Devin/${options.model} returned no answer or tool call (attempts=1, ${diagnostic}, emptyKind=${emptyKind}). This does not establish whether content was withheld upstream or unrecognized by the parser.`, 'EMPTY_RESPONSE');
    }
    if (response.rawFinishReason === '0') throw LlmError.fromFailure({ message: `Devin returned content without a terminal stop reason (${diagnostic}).`, code: 'DEVIN_MISSING_STOP_REASON' });
    yield { type: 'finish', reason: { kind: response.finishReason === 'tool_calls' ? 'tool-calls' : response.finishReason === 'truncated' ? 'max-tokens' : 'stop' }, replayState: jsonSafe({ response: { model: options.model, signatures, rawFinishReason: response.rawFinishReason, attempts: 1, thinkingRedacted: response.diagnostics?.thinkingRedacted, actualModelUid: response.actualModelUid, protocolDiagnostics: response.diagnostics } }) };
  }
}

/** Session journals require lossless JSON: drop undefined/functions, coerce bigint, and reject non-finite numbers. */
function jsonSafe<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_key, item) => {
    if (typeof item === 'bigint') return item.toString();
    if (typeof item === 'number' && !Number.isFinite(item)) return null;
    if (item instanceof Map) return Object.fromEntries(item);
    if (item instanceof Set) return [...item];
    if (ArrayBuffer.isView(item)) return Array.from(item as unknown as ArrayLike<number>);
    return item;
  })) as T;
}
