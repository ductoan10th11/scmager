import { Schema, model, models } from 'mongoose';

/**
 * Fixed-window rate counter shared by every API instance (AD-44).
 * One document per `{scope, subject, windowStart}`; removed by TTL after the window.
 */
const mcpRateBucketSchema = new Schema(
  {
    scope: { type: String, required: true },
    subject: { type: String, required: true },
    windowStart: { type: Date, required: true },
    count: { type: Number, default: 0, min: 0 },
    expiresAt: { type: Date, required: true },
  },
  { versionKey: false },
);

mcpRateBucketSchema.index({ scope: 1, subject: 1, windowStart: 1 }, { unique: true });
mcpRateBucketSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const McpRateBucketModel = models.McpRateBucket || model('McpRateBucket', mcpRateBucketSchema);
export default McpRateBucketModel;
