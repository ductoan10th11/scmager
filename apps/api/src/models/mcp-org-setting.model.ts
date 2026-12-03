import { Schema, model, models } from 'mongoose';

/**
 * Per-organization MCP switch (AD-48). Missing, or failing to read, means off.
 * Changed only by the MCP admin endpoints (Story 8.12).
 */
const mcpOrgSettingSchema = new Schema(
  {
    organization: { type: Schema.Types.ObjectId, ref: 'Organization', required: true, unique: true },
    enabled: { type: Boolean, default: false },
    updatedBy: { type: Schema.Types.ObjectId, ref: 'User', default: null },
  },
  { timestamps: true },
);

export const McpOrgSettingModel = models.McpOrgSetting || model('McpOrgSetting', mcpOrgSettingSchema);
export default McpOrgSettingModel;
