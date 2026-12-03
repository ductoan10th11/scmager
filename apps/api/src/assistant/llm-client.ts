import { HttpError } from '../utils/http-error';
import { AI_USER_AGENT, getAiConfig, type AiConfig } from './config';

/**
 * Client of the OpenAI-compatible AI gateway (Epic 10), shared by the
 * assistant and every other LLM use (commune statistics). Always sends
 * `User-Agent: eWork-API/1.0`, bounds every call with a timeout and the
 * caller's abort signal, and maps failures to Vietnamese `HttpError`s.
 * Reasoning output (`reasoning_content`, `<think>…</think>`) is dropped.
 */

export type LlmToolCall = { id: string; type: 'function'; function: { name: string; arguments: string } };
export type LlmMessage =
  | { role: 'system' | 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: LlmToolCall[] }
  | { role: 'tool'; tool_call_id: string; content: string };
export type LlmToolSpec = {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export const AI_ERROR_MESSAGES = {
  notConfigured: 'Trợ lý AI chưa được cấu hình trên máy chủ (thiếu AI_BASE_URL, AI_API_KEY hoặc AI_LLM_MODEL).',
  asrNotConfigured: 'Nhập bằng giọng nói chưa được cấu hình trên máy chủ (thiếu AI_ASR_MODEL).',
  timeout: 'Máy chủ AI phản hồi quá lâu. Vui lòng thử lại.',
  aborted: 'Yêu cầu đã bị dừng.',
  unreachable: 'Không kết nối được máy chủ AI. Vui lòng thử lại sau.',
  rejected: 'Máy chủ AI từ chối yêu cầu. Vui lòng báo quản trị viên kiểm tra cấu hình AI.',
  busy: 'Máy chủ AI đang quá tải. Vui lòng thử lại sau ít phút.',
  upstream: 'Máy chủ AI gặp lỗi. Vui lòng thử lại sau.',
  badResponse: 'Máy chủ AI trả về dữ liệu không đọc được.',
} as const;

export const aiNotConfigured = () => new HttpError(503, AI_ERROR_MESSAGES.notConfigured, undefined, 'AI_NOT_CONFIGURED');
const aiTimeout = () => new HttpError(504, AI_ERROR_MESSAGES.timeout, undefined, 'AI_TIMEOUT');
const aiAborted = () => new HttpError(499, AI_ERROR_MESSAGES.aborted, undefined, 'AI_ABORTED');
const aiBadResponse = () => new HttpError(502, AI_ERROR_MESSAGES.badResponse, undefined, 'AI_BAD_RESPONSE');

/** Upstream HTTP status → our error (never echoing the upstream body, which may name the key). */
const upstreamError = (status: number) => {
  if (status === 429) return new HttpError(503, AI_ERROR_MESSAGES.busy, { upstreamStatus: status }, 'AI_BUSY');
  if (status === 401 || status === 403) return new HttpError(502, AI_ERROR_MESSAGES.rejected, { upstreamStatus: status }, 'AI_UPSTREAM_REJECTED');
  return new HttpError(502, AI_ERROR_MESSAGES.upstream, { upstreamStatus: status }, 'AI_UPSTREAM_ERROR');
};

export const DEFAULT_LLM_TIMEOUT_MS = 60_000;
export const DEFAULT_ASR_TIMEOUT_MS = 60_000;

/** One abort signal for a call: the caller's signal plus a timeout; tells which one fired. */
const callSignal = (signal: AbortSignal | undefined, timeoutMs: number) => {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref?.();
  const onAbort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  else signal?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    /** Error for an abort: timeout or caller. */
    abortError: () => (timedOut ? aiTimeout() : aiAborted()),
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
};

const requireConfig = (config: AiConfig, needs: 'chat' | 'asr') => {
  if (!config.baseUrl || !config.apiKey) throw aiNotConfigured();
  if (needs === 'chat' && !config.llmModel) throw aiNotConfigured();
  if (needs === 'asr' && !config.asrModel) {
    throw new HttpError(503, AI_ERROR_MESSAGES.asrNotConfigured, undefined, 'AI_ASR_NOT_CONFIGURED');
  }
  return config as Required<{ [K in keyof AiConfig]: string }>;
};

const authHeaders = (apiKey: string) => ({
  Authorization: `Bearer ${apiKey}`,
  'User-Agent': AI_USER_AGENT,
});

/** `fetch` with our error mapping for network failures and aborts. */
const send = async (url: string, init: RequestInit, call: ReturnType<typeof callSignal>) => {
  try {
    return await fetch(url, { ...init, signal: call.signal });
  } catch {
    if (call.signal.aborted) throw call.abortError();
    throw new HttpError(502, AI_ERROR_MESSAGES.unreachable, undefined, 'AI_UNREACHABLE');
  }
};

// ---------------------------------------------------------------------------
// Reasoning filter
// ---------------------------------------------------------------------------

const OPEN = '<think>';
const CLOSE = '</think>';

/** Length of the longest prefix of `tag` that `text` ends with (a tag split across chunks). */
const partialTagSuffix = (text: string, tag: string) => {
  for (let size = Math.min(tag.length - 1, text.length); size > 0; size -= 1) {
    if (text.endsWith(tag.slice(0, size))) return size;
  }
  return 0;
};

/** Removes `<think>…</think>` blocks (and a stray `</think>`) from streamed text. */
export class ThinkFilter {
  private inside = false;
  private buffer = '';

  push(chunk: string): string {
    this.buffer += chunk;
    let out = '';
    for (;;) {
      if (this.inside) {
        const end = this.buffer.indexOf(CLOSE);
        if (end === -1) {
          this.buffer = this.buffer.slice(this.buffer.length - partialTagSuffix(this.buffer, CLOSE));
          return out;
        }
        this.buffer = this.buffer.slice(end + CLOSE.length);
        this.inside = false;
        continue;
      }
      const stray = this.buffer.indexOf(CLOSE);
      const start = this.buffer.indexOf(OPEN);
      if (stray !== -1 && (start === -1 || stray < start)) {
        out += this.buffer.slice(0, stray);
        this.buffer = this.buffer.slice(stray + CLOSE.length);
        continue;
      }
      if (start === -1) {
        const keep = Math.max(partialTagSuffix(this.buffer, OPEN), partialTagSuffix(this.buffer, CLOSE));
        out += this.buffer.slice(0, this.buffer.length - keep);
        this.buffer = this.buffer.slice(this.buffer.length - keep);
        return out;
      }
      out += this.buffer.slice(0, start);
      this.buffer = this.buffer.slice(start + OPEN.length);
      this.inside = true;
    }
  }

  flush(): string {
    const rest = this.inside ? '' : this.buffer;
    this.buffer = '';
    this.inside = false;
    return rest;
  }
}

export const stripReasoning = (text: string) => {
  const filter = new ThinkFilter();
  return (filter.push(text) + filter.flush()).trim();
};

// ---------------------------------------------------------------------------
// Chat completions
// ---------------------------------------------------------------------------

export type ChatRequest = {
  messages: LlmMessage[];
  tools?: LlmToolSpec[];
  toolChoice?: 'auto' | 'none';
  maxTokens?: number;
  temperature?: number;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** Visible text as it streams (reasoning already removed). */
  onDelta?: (text: string) => void;
  /** Extra body fields understood by the gateway. */
  extraBody?: Record<string, unknown>;
  env?: NodeJS.ProcessEnv;
};

export type ChatResult = {
  content: string;
  toolCalls: LlmToolCall[];
  finishReason: string | null;
};

type ToolCallDraft = { id: string; name: string; arguments: string };

const collectToolCalls = (drafts: Map<number, ToolCallDraft>): LlmToolCall[] =>
  [...drafts.entries()]
    .sort(([a], [b]) => a - b)
    .map(([index, draft]) => ({
      id: draft.id || `call_${index}`,
      type: 'function' as const,
      function: { name: draft.name, arguments: draft.arguments || '{}' },
    }))
    .filter((call) => call.function.name);

const mergeToolCallDeltas = (drafts: Map<number, ToolCallDraft>, deltas: unknown) => {
  if (!Array.isArray(deltas)) return;
  deltas.forEach((delta: any, position) => {
    const index = Number.isInteger(delta?.index) ? Number(delta.index) : position;
    const draft = drafts.get(index) ?? { id: '', name: '', arguments: '' };
    if (typeof delta?.id === 'string' && delta.id) draft.id = delta.id;
    if (typeof delta?.function?.name === 'string') draft.name += delta.function.name;
    if (typeof delta?.function?.arguments === 'string') draft.arguments += delta.function.arguments;
    else if (delta?.function?.arguments && typeof delta.function.arguments === 'object') {
      draft.arguments += JSON.stringify(delta.function.arguments);
    }
    drafts.set(index, draft);
  });
};

/** A non-streamed answer (gateway ignored `stream`, or a plain completion). */
const resultFromJson = (body: any, onDelta?: (text: string) => void): ChatResult => {
  const choice = body?.choices?.[0];
  if (!choice) throw aiBadResponse();
  const content = stripReasoning(typeof choice.message?.content === 'string' ? choice.message.content : '');
  if (content) onDelta?.(content);
  const drafts = new Map<number, ToolCallDraft>();
  mergeToolCallDeltas(drafts, choice.message?.tool_calls);
  return { content, toolCalls: collectToolCalls(drafts), finishReason: choice.finish_reason ?? null };
};

/**
 * `POST {AI_BASE_URL}/chat/completions` with `stream: true`; returns the
 * visible text and the tool calls of the answer.
 */
export const streamChatCompletion = async (request: ChatRequest): Promise<ChatResult> => {
  const config = requireConfig(getAiConfig(request.env), 'chat');
  const call = callSignal(request.signal, request.timeoutMs ?? DEFAULT_LLM_TIMEOUT_MS);
  try {
    const body: Record<string, unknown> = {
      ...(request.extraBody ?? {}),
      model: config.llmModel,
      messages: request.messages,
      stream: true,
      temperature: request.temperature ?? 0.2,
      max_tokens: request.maxTokens ?? 1500,
    };
    if (request.tools?.length) {
      body.tools = request.tools;
      body.tool_choice = request.toolChoice ?? 'auto';
    }
    const response = await send(`${config.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: { ...authHeaders(config.apiKey), 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
    }, call);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw upstreamError(response.status);
    }
    const type = response.headers.get('content-type') ?? '';
    if (!type.includes('text/event-stream')) {
      let json: unknown;
      try {
        json = await response.json();
      } catch {
        if (call.signal.aborted) throw call.abortError();
        throw aiBadResponse();
      }
      return resultFromJson(json, request.onDelta);
    }
    return await readStream(response, request.onDelta, call);
  } finally {
    call.done();
  }
};

const readStream = async (
  response: Response,
  onDelta: ((text: string) => void) | undefined,
  call: ReturnType<typeof callSignal>,
): Promise<ChatResult> => {
  if (!response.body) throw aiBadResponse();
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const filter = new ThinkFilter();
  const drafts = new Map<number, ToolCallDraft>();
  let buffer = '';
  let content = '';
  let finishReason: string | null = null;
  let finished = false;

  const emit = (text: string) => {
    if (!text) return;
    content += text;
    onDelta?.(text);
  };
  const handleLine = (line: string) => {
    if (!line.startsWith('data:')) return;
    const data = line.slice(5).trim();
    if (!data) return;
    if (data === '[DONE]') {
      finished = true;
      return;
    }
    let event: any;
    try {
      event = JSON.parse(data);
    } catch {
      return;
    }
    if (event?.error) throw new HttpError(502, AI_ERROR_MESSAGES.upstream, undefined, 'AI_UPSTREAM_ERROR');
    const choice = event?.choices?.[0];
    if (!choice) return;
    const delta = choice.delta ?? choice.message ?? {};
    // `reasoning_content` / `reasoning` are ignored on purpose.
    if (typeof delta.content === 'string') emit(filter.push(delta.content));
    mergeToolCallDeltas(drafts, delta.tool_calls);
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };

  try {
    while (!finished) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value ?? new Uint8Array(), { stream: !done });
      const lines = buffer.split(/\r?\n/);
      buffer = done ? '' : lines.pop() ?? '';
      for (const line of lines) {
        handleLine(line);
        if (finished) break;
      }
      if (done) break;
    }
  } catch (error) {
    if (call.signal.aborted) throw call.abortError();
    if (error instanceof HttpError) throw error;
    throw new HttpError(502, AI_ERROR_MESSAGES.unreachable, undefined, 'AI_UNREACHABLE');
  } finally {
    reader.cancel().catch(() => undefined);
  }
  emit(filter.flush());
  return { content: content.trim(), toolCalls: collectToolCalls(drafts), finishReason };
};

/** Plain completion (no tools) returning the visible text; for extraction jobs such as commune statistics. */
export const completeChatText = async (request: Omit<ChatRequest, 'tools' | 'toolChoice' | 'onDelta'>): Promise<string> =>
  (await streamChatCompletion(request)).content;

// ---------------------------------------------------------------------------
// Speech to text
// ---------------------------------------------------------------------------

export type TranscribeRequest = {
  audio: Buffer;
  filename: string;
  mimeType: string;
  language?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
};

/** `POST {AI_BASE_URL}/audio/transcriptions` (multipart, `model=AI_ASR_MODEL`, `language=vi`). */
export const transcribeAudio = async (request: TranscribeRequest): Promise<string> => {
  const config = requireConfig(getAiConfig(request.env), 'asr');
  const call = callSignal(request.signal, request.timeoutMs ?? DEFAULT_ASR_TIMEOUT_MS);
  try {
    const form = new FormData();
    form.append('file', new Blob([new Uint8Array(request.audio)], { type: request.mimeType }), request.filename);
    form.append('model', config.asrModel);
    form.append('language', request.language ?? 'vi');
    form.append('response_format', 'json');
    const response = await send(`${config.baseUrl}/audio/transcriptions`, {
      method: 'POST',
      headers: { ...authHeaders(config.apiKey), Accept: 'application/json' },
      body: form,
    }, call);
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      throw upstreamError(response.status);
    }
    const raw = await response.text().catch(() => {
      if (call.signal.aborted) throw call.abortError();
      throw aiBadResponse();
    });
    let text: unknown;
    try {
      text = JSON.parse(raw)?.text;
    } catch {
      text = raw;
    }
    if (typeof text !== 'string') throw aiBadResponse();
    return stripReasoning(text);
  } finally {
    call.done();
  }
};
