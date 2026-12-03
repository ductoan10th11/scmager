import { Types } from 'mongoose';
import { ChatContentModel, ChatSessionModel } from '../models';
import { getOrCreatePrimaryChatSession } from '../services/chat-session.service';
import type { AuthUser } from '../types/auth';
import { HttpError } from '../utils/http-error';
import { statusFromAction, type ActionCard, type ActionCardStatus } from './cards';
import { findAssistantAction } from './tools';
import type { LlmMessage } from './llm-client';

/**
 * Conversation history of the assistant (Story 10.3) on `ChatSession` /
 * `ChatContent`: one primary session per user, "Cuộc trò chuyện mới" leaves
 * it behind, "Xóa lịch sử" deletes every message. Contents expire after 90
 * days (TTL index). The model sees only the last `MEMORY_TURNS` messages,
 * each cut, with a one-line note of the tools and cards of past answers.
 */

export const HISTORY_VIEW_LIMIT = 100;
export const MEMORY_MESSAGES = 12;
const MEMORY_MESSAGE_CHARS = 2000;

export type AssistantMeta = {
  assistant?: boolean;
  tools?: Array<{ name: string; ok: boolean }>;
  actions?: ActionCard[];
  stopped?: boolean;
};

const idOf = (value: any) => String(value?._id ?? value ?? '');

export const primarySessionOf = (userId: string) => getOrCreatePrimaryChatSession(userId);

const CARD_STATUS_TEXT: Record<ActionCardStatus, string> = {
  pending: 'chờ người dùng bấm Xác nhận',
  done: 'đã thực hiện',
  stale: 'không thực hiện vì dữ liệu đã đổi',
  failed: 'thất bại',
  cancelled: 'người dùng đã hủy',
  expired: 'đã hết hạn',
};

/** Last messages of the session as model messages (tool notes inline, no tool payloads). */
export const memoryOf = async (sessionId: string): Promise<LlmMessage[]> => {
  const contents = await ChatContentModel.find({ session: sessionId })
    .sort({ sequence: -1 })
    .limit(MEMORY_MESSAGES)
    .select('role content metadata')
    .lean();
  return contents.reverse().map((content: any) => {
    const text = String(content.content ?? '').slice(0, MEMORY_MESSAGE_CHARS);
    if (content.role === 'USER') return { role: 'user' as const, content: text };
    const meta = (content.metadata ?? {}) as AssistantMeta;
    const notes: string[] = [];
    if (meta.tools?.length) notes.push(`[Đã dùng công cụ: ${[...new Set(meta.tools.map((tool) => tool.name))].join(', ')}]`);
    for (const card of meta.actions ?? []) notes.push(`[Thẻ xem trước "${card.title}": ${CARD_STATUS_TEXT[card.status] ?? card.status}]`);
    return { role: 'assistant' as const, content: [text, ...notes].filter(Boolean).join('\n') };
  });
};

const serialize = (content: any) => {
  const meta = (content.metadata ?? {}) as AssistantMeta;
  return {
    id: idOf(content),
    role: content.role === 'USER' ? 'user' : 'assistant',
    content: String(content.content ?? ''),
    actions: Array.isArray(meta.actions) ? meta.actions : [],
    tools: Array.isArray(meta.tools) ? meta.tools : [],
    stopped: meta.stopped === true,
    createdAt: content.createdAt,
  };
};

/** History for the panel; cards still `pending` get their live status. */
export const loadHistory = async (authUser: AuthUser, limit = HISTORY_VIEW_LIMIT) => {
  const session = await primarySessionOf(authUser.id);
  const safeLimit = Math.min(Math.max(Number(limit) || HISTORY_VIEW_LIMIT, 1), HISTORY_VIEW_LIMIT);
  const contents = await ChatContentModel.find({ session: session._id }).sort({ sequence: -1 }).limit(safeLimit).lean();
  const messages = contents.reverse().map(serialize);
  const now = new Date();
  for (const message of messages) {
    for (const card of message.actions) {
      if (card.status !== 'pending') continue;
      const live = statusFromAction(await findAssistantAction(authUser, card.actionId), now);
      card.status = live.status;
      if (live.message) card.message = live.message;
    }
  }
  return { sessionId: idOf(session), messages };
};

/** "Cuộc trò chuyện mới": the current conversation stays stored (until its TTL) but is no longer sent. */
export const startNewConversation = async (userId: string) => {
  await ChatSessionModel.updateMany({ user: userId, isPrimary: true }, { $set: { isPrimary: false } });
  const session = await primarySessionOf(userId);
  return { sessionId: idOf(session), messages: [] };
};

/** "Xóa lịch sử": every message of every conversation of the user. */
export const clearHistory = async (userId: string) => {
  const sessions = await ChatSessionModel.find({ user: userId }).select('_id isPrimary').lean();
  const ids = sessions.map((session: any) => session._id);
  await ChatContentModel.deleteMany({ session: { $in: ids } });
  await ChatSessionModel.deleteMany({ user: userId, isPrimary: false });
  await ChatSessionModel.updateMany({ user: userId, isPrimary: true }, { $set: { messageCount: 0, lastMessageAt: new Date() } });
  const session = await primarySessionOf(userId);
  return { sessionId: idOf(session), messages: [] };
};

export const CONVERSATION_LIST_LIMIT = 30;
const TITLE_CHARS = 80;

const titleOf = (text: string) => {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length <= TITLE_CHARS ? line : `${line.slice(0, TITLE_CHARS - 1)}…`;
};

/** Conversations with at least one message, newest first; the title is the first question. */
export const listConversations = async (userId: string) => {
  const sessions: any[] = await ChatSessionModel.find({ user: userId, messageCount: { $gt: 0 } })
    .sort({ lastMessageAt: -1 })
    .limit(CONVERSATION_LIST_LIMIT)
    .select('_id title isPrimary messageCount lastMessageAt')
    .lean();
  const untitled = sessions.filter((session) => !session.title).map((session) => session._id);
  const firstQuestions = new Map<string, string>();
  if (untitled.length) {
    const rows: any[] = await ChatContentModel.aggregate([
      { $match: { session: { $in: untitled }, role: 'USER' } },
      { $sort: { sequence: 1 } },
      { $group: { _id: '$session', content: { $first: '$content' } } },
    ]);
    for (const row of rows) firstQuestions.set(idOf(row._id), String(row.content ?? ''));
  }
  return {
    conversations: sessions
      .map((session) => ({
        id: idOf(session),
        title: titleOf(session.title || firstQuestions.get(idOf(session)) || '') || 'Cuộc trò chuyện',
        current: session.isPrimary === true,
        messageCount: session.messageCount ?? 0,
        lastMessageAt: session.lastMessageAt,
      })),
  };
};

const ownSession = async (userId: string, sessionId: string) => {
  if (!Types.ObjectId.isValid(sessionId)) return null;
  return ChatSessionModel.findOne({ _id: sessionId, user: userId }).select('_id isPrimary').lean();
};

const notFound = () => new HttpError(404, 'Không tìm thấy cuộc trò chuyện.', undefined, 'CONVERSATION_NOT_FOUND');

/** Makes a past conversation the current one again and returns its messages. */
export const openConversation = async (authUser: AuthUser, sessionId: string) => {
  const session: any = await ownSession(authUser.id, sessionId);
  if (!session) throw notFound();
  if (!session.isPrimary) {
    // Unique partial index on {user, isPrimary:true}: release the current one first.
    await ChatSessionModel.updateMany({ user: authUser.id, isPrimary: true, _id: { $ne: session._id } }, { $set: { isPrimary: false } });
    await ChatSessionModel.updateOne({ _id: session._id, user: authUser.id }, { $set: { isPrimary: true } });
  }
  return loadHistory(authUser);
};

/** Deletes one conversation and its messages; deleting the current one starts an empty conversation. */
export const deleteConversation = async (authUser: AuthUser, sessionId: string) => {
  const session: any = await ownSession(authUser.id, sessionId);
  if (!session) throw notFound();
  await ChatContentModel.deleteMany({ session: session._id });
  await ChatSessionModel.deleteOne({ _id: session._id, user: authUser.id });
  return { deleted: idOf(session), current: session.isPrimary === true };
};

/** Sets the title from the first question of a conversation (once). */
export const titleConversation = async (sessionId: string, question: string) => {
  await ChatSessionModel.updateOne({ _id: sessionId, $or: [{ title: null }, { title: '' }] }, { $set: { title: titleOf(question) } });
};

/** Stores the outcome of a card on the message that showed it. */
export const updateCardStatus = async (userId: string, actionId: string, status: ActionCardStatus, message: string | null = null) => {
  const sessions = await ChatSessionModel.find({ user: userId }).select('_id').lean();
  await ChatContentModel.updateOne(
    {
      session: { $in: sessions.map((session: any) => session._id) },
      // A cancelled or done card keeps its outcome (a later click only replays it).
      'metadata.actions': { $elemMatch: { actionId, status: { $nin: ['done', 'cancelled'] } } },
    },
    { $set: { 'metadata.actions.$.status': status, 'metadata.actions.$.message': message } },
  );
};
