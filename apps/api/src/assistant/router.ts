import { randomUUID } from 'node:crypto';
import { Router, type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { requireAuth } from '../middlewares/auth.middleware';
import { requireJsonCsrf } from '../routes/mcp-connection.route';
import type { AuthUser } from '../types/auth';
import { HttpError, toErrorShape } from '../utils/http-error';
import { hitRateLimit, rateLimitedError, type RateScope } from '../utils/rate-limit';
import { STALE_CODES, STALE_MESSAGE, statusFromAction, statusOfError } from './cards';
import { getAiToolWave, isAiEnabled, isVoiceEnabled } from './config';
import { logAssistantCall, parseChatBody, runAssistantChat } from './agent';
import { clearHistory, deleteConversation, listConversations, loadHistory, openConversation, startNewConversation, updateCardStatus } from './history';
import { transcribeAudio } from './llm-client';
import {
  assistantToolSet,
  cancelAssistantAction,
  confirmAssistantAction,
  findAssistantAction,
} from './tools';

/**
 * `/api/assistant` (Epic 10): the eWork assistant for logged-in web users.
 * Session cookie (`requireAuth`); mutations need `X-Requested-With: ework`
 * (plus JSON, or multipart for audio) like the other web mutations. ADMIN is
 * refused (as on MCP); `AI_ENABLED` is the only switch (MCP_ENABLED and the
 * per-organization MCP setting do not apply).
 */

export const MAX_AUDIO_BYTES = 10 * 1024 * 1024;
export const MAX_AUDIO_DURATION_MS = 120_000;

export const ASSISTANT_ERRORS = {
  disabled: 'Trợ lý AI đang tắt trên hệ thống eWork.',
  admin: 'Tài khoản quản trị hệ thống không dùng trợ lý AI.',
  noOrganization: 'Tài khoản chưa thuộc đơn vị nào nên không dùng được trợ lý AI.',
  actionNotFound: 'Không tìm thấy thao tác này (đã hết hạn hoặc không thuộc về bạn).',
  voiceDisabled: 'Nhập bằng giọng nói đang tắt trên hệ thống eWork.',
  audioMissing: 'Chưa nhận được tệp ghi âm.',
  audioTooLarge: 'Đoạn ghi âm quá lớn (tối đa 10 MB).',
  audioTooLong: 'Đoạn ghi âm quá dài (tối đa 2 phút).',
  audioType: 'Định dạng ghi âm không được hỗ trợ.',
} as const;

const currentUser = (req: Request) => (req as any).currentUser as AuthUser;
const traceOf = (req: Request): string => (req as any).traceId ?? randomUUID();

/** Who may use the assistant: any active role but ADMIN, with an organization. */
export const eligibilityOf = (user: AuthUser | null | undefined): { eligible: boolean; code: string | null } => {
  if (!user) return { eligible: false, code: 'UNAUTHORIZED' };
  if (user.role.code === 'ADMIN') return { eligible: false, code: 'AI_ROLE_NOT_ALLOWED' };
  if (!user.organization) return { eligible: false, code: 'AI_NO_ORGANIZATION' };
  return { eligible: true, code: null };
};

const requireAssistant = (req: Request, _res: Response, next: NextFunction) => {
  const { eligible, code } = eligibilityOf(currentUser(req));
  if (!eligible) {
    next(new HttpError(403, code === 'AI_NO_ORGANIZATION' ? ASSISTANT_ERRORS.noOrganization : ASSISTANT_ERRORS.admin, undefined, code!));
    return;
  }
  if (!isAiEnabled()) {
    next(new HttpError(503, ASSISTANT_ERRORS.disabled, undefined, 'AI_DISABLED'));
    return;
  }
  next();
};

const limitPerUser = async (scope: RateScope, user: AuthUser) => {
  const result = await hitRateLimit(scope, user.id);
  if (!result.allowed) throw rateLimitedError(result);
};

/** Multipart variant of `requireJsonCsrf`: the custom header plus a multipart body. */
const requireMultipartCsrf = (req: Request, _res: Response, next: NextFunction) => {
  if (req.get('x-requested-with') !== 'ework') {
    next(new HttpError(403, 'Thiếu header bảo vệ X-Requested-With.', undefined, 'CSRF_REJECTED'));
    return;
  }
  if (!/^multipart\/form-data\s*;/i.test(req.get('content-type') ?? '')) {
    next(new HttpError(415, 'Yêu cầu phải là multipart/form-data.', undefined, 'UNSUPPORTED_MEDIA_TYPE'));
    return;
  }
  next();
};

const asyncRoute = (handler: (req: Request, res: Response) => Promise<void>) =>
  (req: Request, res: Response, next: NextFunction) => {
    handler(req, res).catch(next);
  };

// ---------------------------------------------------------------------------
// Chat (SSE)
// ---------------------------------------------------------------------------

const writeEvent = (res: Response, event: string, data: unknown) => {
  if (res.writableEnded || res.destroyed) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
};

const chat = async (req: Request, res: Response) => {
  const user = currentUser(req);
  const input = parseChatBody(req.body);
  await limitPerUser('ai-message', user);
  const toolSet = assistantToolSet(user, getAiToolWave());

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });
  const traceId = traceOf(req);
  try {
    const outcome = await runAssistantChat(user, input, {
      signal: abort.signal,
      delta: (text) => writeEvent(res, 'delta', { text }),
      tool: (event) => writeEvent(res, 'tool', event),
      action: (card) => writeEvent(res, 'action', card),
    }, { traceId, toolSet });
    writeEvent(res, 'done', { messageId: outcome.messageId, stopped: outcome.stopped });
  } catch (error) {
    const shape = toErrorShape(error);
    if (shape.statusCode >= 500 && !shape.code.startsWith('AI_')) {
      console.error('Assistant chat error:', { traceId, message: (error as Error)?.message });
    }
    writeEvent(res, 'error', { code: shape.code, message: shape.statusCode >= 500 && !shape.code.startsWith('AI_')
      ? 'Trợ lý AI gặp lỗi. Vui lòng thử lại.'
      : shape.message });
  }
  res.end();
};

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------

const actionIdOf = (req: Request) => {
  const id = String(req.params.id ?? '');
  if (!/^[a-f0-9]{24}$/i.test(id)) throw new HttpError(404, ASSISTANT_ERRORS.actionNotFound, undefined, 'ACTION_NOT_FOUND');
  return id;
};

/** Unknown, purged (TTL) or someone else's action: 404, and the user's own card (if any) shows "expired". */
const actionGone = async (user: AuthUser, actionId: string) => {
  await updateCardStatus(user.id, actionId, 'expired');
  return new HttpError(404, ASSISTANT_ERRORS.actionNotFound, { actionId, status: 'expired' }, 'ACTION_NOT_FOUND');
};

const confirm = async (req: Request, res: Response) => {
  const user = currentUser(req);
  const actionId = actionIdOf(req);
  const startedAt = Date.now();
  const traceId = traceOf(req);
  await limitPerUser('ai-confirm', user);
  const action = await findAssistantAction(user, actionId);
  if (!action) throw await actionGone(user, actionId);

  const { isError, body } = await confirmAssistantAction(assistantToolSet(user, getAiToolWave()), user, actionId, traceId);
  const code = String(body.code ?? '');
  if (!isError || code === 'WRITE_DONE_OUTPUT_WITHHELD') {
    await updateCardStatus(user.id, actionId, 'done');
    await logAssistantCall({ authUser: user, kind: 'confirm', tool: action.tool, outcome: 'ok', startedAt, traceId });
    res.json({ data: { actionId, status: 'done', message: 'Đã thực hiện.' } });
    return;
  }
  const status = statusOfError(code);
  const message = STALE_CODES.has(code) ? STALE_MESSAGE : String(body.message ?? 'Thao tác không thành công.');
  // IN_PROGRESS: another click is executing it; the card stays pending.
  if (code !== 'IN_PROGRESS') await updateCardStatus(user.id, actionId, status, message);
  const statusCode = Number(body.statusCode) || 500;
  await logAssistantCall({
    authUser: user, kind: 'confirm', tool: action.tool, outcome: statusCode === 401 || statusCode === 403 ? 'denied' : 'error',
    code, startedAt, traceId,
  });
  throw new HttpError(statusCode, message, { actionId, status: code === 'IN_PROGRESS' ? 'pending' : status }, code || 'ACTION_FAILED');
};

const cancel = async (req: Request, res: Response) => {
  const user = currentUser(req);
  const actionId = actionIdOf(req);
  const startedAt = Date.now();
  if (await cancelAssistantAction(user, actionId)) {
    await updateCardStatus(user.id, actionId, 'cancelled');
    const action = await findAssistantAction(user, actionId);
    await logAssistantCall({ authUser: user, kind: 'cancel', tool: action?.tool ?? null, outcome: 'ok', startedAt, traceId: traceOf(req) });
    res.json({ data: { actionId, status: 'cancelled', message: 'Đã hủy thao tác.' } });
    return;
  }
  const action = await findAssistantAction(user, actionId);
  if (!action) throw await actionGone(user, actionId);
  const live = statusFromAction(action);
  throw new HttpError(409, 'Thao tác này không còn chờ xác nhận nên không hủy được.', { actionId, status: live.status }, 'ACTION_NOT_PENDING');
};

// ---------------------------------------------------------------------------
// Voice
// ---------------------------------------------------------------------------

const AUDIO_TYPES = /^(audio\/(webm|ogg|wav|x-wav|wave|mpeg|mp3|mp4|m4a|x-m4a|aac|flac)|video\/webm)(;.*)?$/i;

const audioUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_AUDIO_BYTES, files: 1, fields: 4 },
  fileFilter: (_req, file, callback) => {
    if (!AUDIO_TYPES.test(file.mimetype)) {
      callback(new HttpError(415, ASSISTANT_ERRORS.audioType, undefined, 'AUDIO_TYPE_NOT_SUPPORTED'));
      return;
    }
    callback(null, true);
  },
}).single('audio');

const receiveAudio = (req: Request, res: Response, next: NextFunction) => {
  audioUpload(req, res, (error: unknown) => {
    if (!error) {
      next();
      return;
    }
    if ((error as { code?: string })?.code === 'LIMIT_FILE_SIZE') {
      next(new HttpError(413, ASSISTANT_ERRORS.audioTooLarge, undefined, 'AUDIO_TOO_LARGE'));
      return;
    }
    if (error instanceof HttpError) {
      next(error);
      return;
    }
    next(new HttpError(400, ASSISTANT_ERRORS.audioMissing, undefined, 'AUDIO_INVALID'));
  });
};

const requireVoice = (_req: Request, _res: Response, next: NextFunction) => {
  if (!isVoiceEnabled()) {
    next(new HttpError(503, ASSISTANT_ERRORS.voiceDisabled, undefined, 'AI_VOICE_DISABLED'));
    return;
  }
  next();
};

const transcribe = async (req: Request, res: Response) => {
  const user = currentUser(req);
  const startedAt = Date.now();
  const traceId = traceOf(req);
  const file = (req as any).file as Express.Multer.File | undefined;
  if (!file?.buffer?.length) throw new HttpError(400, ASSISTANT_ERRORS.audioMissing, undefined, 'AUDIO_MISSING');
  const durationMs = Number((req.body as Record<string, unknown> | undefined)?.durationMs);
  if (Number.isFinite(durationMs) && durationMs > MAX_AUDIO_DURATION_MS) {
    throw new HttpError(413, ASSISTANT_ERRORS.audioTooLong, undefined, 'AUDIO_TOO_LONG');
  }
  await limitPerUser('ai-transcribe', user);
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) abort.abort();
  });
  try {
    const text = await transcribeAudio({
      audio: file.buffer,
      filename: /^[\w.-]{1,64}$/.test(file.originalname) ? file.originalname : 'recording.webm',
      mimeType: file.mimetype,
      language: 'vi',
      signal: abort.signal,
    });
    await logAssistantCall({ authUser: user, kind: 'transcribe', outcome: 'ok', startedAt, traceId });
    res.json({ data: { text: text.slice(0, 4000) } });
  } catch (error) {
    await logAssistantCall({ authUser: user, kind: 'transcribe', outcome: 'error', code: toErrorShape(error).code, startedAt, traceId });
    throw error;
  }
};

// ---------------------------------------------------------------------------

export const createAssistantRouter = () => {
  const router = Router();
  router.use(requireAuth);
  router.get('/status', (req: Request, res: Response) => {
    const { eligible, code } = eligibilityOf(currentUser(req));
    const enabled = isAiEnabled();
    res.json({
      data: {
        enabled,
        eligible,
        available: enabled && eligible,
        voice: enabled && eligible && isVoiceEnabled(),
        reason: !eligible ? code : enabled ? null : 'AI_DISABLED',
      },
    });
  });
  router.use(requireAssistant);
  router.get('/history', asyncRoute(async (req, res) => {
    res.json({ data: await loadHistory(currentUser(req), Number(req.query.limit)) });
  }));
  router.post('/conversations', requireJsonCsrf, asyncRoute(async (req, res) => {
    res.json({ data: await startNewConversation(currentUser(req).id) });
  }));
  router.get('/conversations', asyncRoute(async (req, res) => {
    res.json({ data: await listConversations(currentUser(req).id) });
  }));
  router.post('/conversations/:id/open', requireJsonCsrf, asyncRoute(async (req, res) => {
    res.json({ data: await openConversation(currentUser(req), String(req.params.id)) });
  }));
  router.post('/conversations/:id/delete', requireJsonCsrf, asyncRoute(async (req, res) => {
    res.json({ data: await deleteConversation(currentUser(req), String(req.params.id)), message: 'Đã xóa cuộc trò chuyện.' });
  }));
  router.post('/history/clear', requireJsonCsrf, asyncRoute(async (req, res) => {
    res.json({ data: await clearHistory(currentUser(req).id), message: 'Đã xóa lịch sử trò chuyện.' });
  }));
  router.post('/chat', requireJsonCsrf, asyncRoute(chat));
  router.post('/actions/:id/confirm', requireJsonCsrf, asyncRoute(confirm));
  router.post('/actions/:id/cancel', requireJsonCsrf, asyncRoute(cancel));
  router.post('/transcribe', requireMultipartCsrf, requireVoice, receiveAudio, asyncRoute(transcribe));
  return router;
};

export default createAssistantRouter;
