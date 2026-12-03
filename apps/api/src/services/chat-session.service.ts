import { ChatContentModel, ChatSessionModel } from '../models';

/**
 * Primary chat session per user and message append, used by the eWork
 * assistant (Epic 10, `assistant/history.ts`).
 */
export type ChatRole = 'USER' | 'ASSISTANT';

export const getOrCreatePrimaryChatSession = async (userId: string) => {
  try {
    return await ChatSessionModel.findOneAndUpdate(
      { user: userId, isPrimary: true },
      {
        $setOnInsert: { user: userId, isPrimary: true, title: null },
      },
      { upsert: true, returnDocument: 'after', setDefaultsOnInsert: true },
    );
  } catch (error: any) {
    // Concurrent first requests can race on the partial unique index.
    if (error?.code !== 11000) throw error;
    const session = await ChatSessionModel.findOne({ user: userId, isPrimary: true });
    if (!session) throw error;
    return session;
  }
};

export const appendChatContent = async (
  sessionId: string,
  role: ChatRole,
  content: string,
  metadata: Record<string, unknown> = {},
) => {
  const normalizedContent = String(content ?? '').normalize('NFC').trim().slice(0, 8000);
  if (!normalizedContent) return null;

  const session = await ChatSessionModel.findOneAndUpdate(
    { _id: sessionId },
    { $inc: { messageCount: 1 }, $set: { lastMessageAt: new Date() } },
    { returnDocument: 'after' },
  );
  if (!session) throw new Error('Chat session was not found.');

  return ChatContentModel.create({
    session: session._id,
    sequence: session.messageCount,
    role,
    content: normalizedContent,
    metadata,
  });
};
