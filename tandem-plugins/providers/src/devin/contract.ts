export type Content = { type: 'text'; text: string } | { type: 'think'; think: string; encrypted?: string; redacted?: boolean } | { type: 'image_url'; imageUrl: { url: string } };
export interface Message { role: string; content: Content[]; toolCalls: { id: string; name: string; arguments?: string }[]; toolCallId?: string }
export interface Tool { name: string; description: string; parameters: Record<string, unknown> }
export type StreamedMessagePart =
  | { type: 'think'; think: string; encrypted?: string; redacted?: boolean; _streamIndex: number }
  | { type: 'text'; text: string; _streamIndex: number }
  | { type: 'function'; id: string; name: string; arguments: string; _streamIndex: number }
  | { type: 'tool_call_part'; index: number; argumentsPart: string };
export interface ModelRecord {
  provider: string; protocol: string; model: string; displayName?: string;
  maxContextSize?: number; maxOutputSize?: number; capabilities?: string[];
  effortMapping?: Record<string, string>;
  thinking?: { availability: string; canDisable: boolean; controls: string[]; efforts?: string[]; defaultEffort?: string };
}
export interface ProtocolAdapterConfig {
  modelName: string; apiKey?: string; baseUrl?: string; defaultHeaders?: Record<string, string>;
  thinking?: { defaultEffort?: string }; effortMapping?: Record<string, string>;
  providerOptions?: { defaultMaxTokens?: number };
}
export interface GenerateOptions {
  responseFormat?: unknown; signal?: AbortSignal; cacheKey?: string;
  thinking?: { effort?: string }; maxCompletionTokens?: number;
  sampling?: { temperature?: number; topP?: number };
  auth?: { apiKey?: string; baseUrl?: string; headers?: Record<string, string> };
  onProtocolProgress?: (phase: string) => void; onRequestSent?: () => void; onStreamEnd?: () => void;
}
export interface StreamedMessage extends AsyncIterable<StreamedMessagePart> {
  id: string | null;
  usage: { inputOther: number; output: number; inputCacheCreation: number; inputCacheRead: number } | null;
  finishReason: string | null; rawFinishReason: string | null;
  diagnostics?: { frames: number; signatureChars: number; thinkingRedacted: boolean; actualModelUidSeen: boolean; unknownFields: { scope: string; field: number; wireType: number; length: number; count: number }[]; droppedUnknownFields: number };
  actualModelUid?: string;
}
export interface ChatProvider { generate(system: string, tools: Tool[], history: Message[], options?: GenerateOptions): Promise<StreamedMessage> }
