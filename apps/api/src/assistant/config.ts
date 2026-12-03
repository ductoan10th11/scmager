import { getMcpWave, type McpWave } from '../configs/mcp';

/**
 * Configuration of the eWork assistant and of every other LLM call (Epic 10).
 * Read lazily from env on every call, so tests and operators can change it
 * without a restart of the module graph.
 *
 * Env:
 * - `AI_BASE_URL`: OpenAI-compatible gateway, ending in `/v1`
 *   (e.g. `https://ai.example.vn/v1`). Required for any AI call.
 * - `AI_API_KEY`: bearer key of that gateway. Required for any AI call.
 * - `AI_LLM_MODEL`: chat model (e.g. `qwen3.8-flash`). Required for chat.
 * - `AI_ASR_MODEL`: speech-to-text model (e.g. `magicvoice-asr`); unset = voice input off.
 * - `AI_ENABLED`: global switch of the assistant. Default: on when
 *   `AI_BASE_URL`, `AI_API_KEY` and `AI_LLM_MODEL` are set; `false` turns it off.
 *   Independent of `MCP_ENABLED` and of the per-organization MCP switch.
 * - `AI_TOOL_WAVE`: `1` or `2`, tool wave offered to the assistant; default `MCP_WAVE`.
 *
 * The legacy names `BASE_URL`, `API_KEY`, `MODEL`, `ASSIGNMENT_AI_*` are no
 * longer read; nothing has a built-in endpoint or key.
 */
export type AiConfig = {
  baseUrl: string | null;
  apiKey: string | null;
  llmModel: string | null;
  asrModel: string | null;
};

/** Sent on every gateway call: the CDN in front of the gateway refuses library default agents (error 1010). */
export const AI_USER_AGENT = 'eWork-API/1.0';

const clean = (value: string | undefined) => {
  const text = value?.trim();
  return text ? text : null;
};

export const getAiConfig = (env: NodeJS.ProcessEnv = process.env): AiConfig => ({
  baseUrl: clean(env.AI_BASE_URL)?.replace(/\/+$/, '') ?? null,
  apiKey: clean(env.AI_API_KEY),
  llmModel: clean(env.AI_LLM_MODEL),
  asrModel: clean(env.AI_ASR_MODEL),
});

/** Gateway reachable with a key and a chat model. */
export const isAiConfigured = (env: NodeJS.ProcessEnv = process.env) => {
  const config = getAiConfig(env);
  return Boolean(config.baseUrl && config.apiKey && config.llmModel);
};

/** `AI_ENABLED` (default on once configured); never on without a configuration. */
export const isAiEnabled = (env: NodeJS.ProcessEnv = process.env) => {
  const flag = clean(env.AI_ENABLED)?.toLowerCase();
  if (flag === 'false' || flag === '0' || flag === 'off') return false;
  return isAiConfigured(env);
};

export const isVoiceEnabled = (env: NodeJS.ProcessEnv = process.env) => isAiEnabled(env) && Boolean(getAiConfig(env).asrModel);

/** `AI_TOOL_WAVE`, falling back to `MCP_WAVE` (itself defaulting to 1). */
export const getAiToolWave = (env: NodeJS.ProcessEnv = process.env): McpWave => {
  const raw = clean(env.AI_TOOL_WAVE);
  if (raw === '1' || raw === '2') return Number(raw) as McpWave;
  return getMcpWave(env);
};

/** One startup line without secrets. */
export const describeAiStartup = (env: NodeJS.ProcessEnv = process.env) => {
  const config = getAiConfig(env);
  let host = 'unset';
  try {
    if (config.baseUrl) host = new URL(config.baseUrl).host;
  } catch {
    host = 'invalid';
  }
  return `[ai] enabled=${isAiEnabled(env)} gateway=${host} model=${config.llmModel ?? 'unset'} `
    + `asr=${config.asrModel ? 'on' : 'off'} toolWave=${getAiToolWave(env)}`;
};
