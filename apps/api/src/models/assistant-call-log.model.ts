import { Schema, model, models } from 'mongoose';

export const ASSISTANT_CALL_KINDS = ['chat', 'tool', 'confirm', 'cancel', 'transcribe'] as const;
export type AssistantCallKind = (typeof ASSISTANT_CALL_KINDS)[number];
export const ASSISTANT_CALL_OUTCOMES = ['ok', 'denied', 'error'] as const;
export type AssistantCallOutcome = (typeof ASSISTANT_CALL_OUTCOMES)[number];

/** Rows are kept one year. */
export const ASSISTANT_CALL_LOG_TTL_SECONDS = 365 * 24 * 60 * 60;

/**
 * Trace of the eWork assistant (Epic 10): one row per chat turn, tool call,
 * confirm/cancel of an action and transcription. Never stores message text,
 * tool arguments or results: only what ran, how long and how it ended.
 */
const assistantCallLogSchema = new Schema(
  {
    user: { type: Schema.Types.ObjectId, ref: 'User', required: true },
    organization: { type: Schema.Types.ObjectId, ref: 'Organization', default: null },
    kind: { type: String, enum: [...ASSISTANT_CALL_KINDS], required: true },
    /** Tool name (`tool`, `confirm`, `cancel`), otherwise null. */
    tool: { type: String, default: null },
    outcome: { type: String, enum: [...ASSISTANT_CALL_OUTCOMES], required: true },
    /** `UPPER_SNAKE` code when the outcome is not `ok`. */
    code: { type: String, default: null },
    durationMs: { type: Number, required: true, min: 0 },
    /** Chat turns: LLM rounds used. */
    rounds: { type: Number, default: null },
    traceId: { type: String, default: null },
  },
  { timestamps: { createdAt: true, updatedAt: false }, versionKey: false },
);

assistantCallLogSchema.index({ user: 1, createdAt: -1 });
assistantCallLogSchema.index({ organization: 1, createdAt: -1 });
assistantCallLogSchema.index({ createdAt: 1 }, { expireAfterSeconds: ASSISTANT_CALL_LOG_TTL_SECONDS });

export const AssistantCallLogModel = models.AssistantCallLog || model('AssistantCallLog', assistantCallLogSchema);
export default AssistantCallLogModel;
