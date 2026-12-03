import { Schema, model, models } from "mongoose";
import { auditContextFields } from "../utils/request-context";

const auditLogSchema = new Schema(
  {
    actor: {
      type: Schema.Types.ObjectId,
      ref: "User",
      default: null,
      index: true,
    },
    action: { type: String, required: true, trim: true, index: true },
    entityModel: { type: String, required: true, trim: true, index: true },
    entityId: { type: Schema.Types.ObjectId, required: true, index: true },
    organization: {
      type: Schema.Types.ObjectId,
      ref: "Organization",
      default: null,
      index: true,
    },
    connectorId: {
      type: Schema.Types.ObjectId,
      ref: "Connector",
      default: null,
      index: true,
    },
    department: {
      type: Schema.Types.ObjectId,
      ref: "Department",
      default: null,
      index: true,
    },
    metadata: { type: Schema.Types.Mixed, default: {} },
    ipAddress: { type: String, trim: true },
    userAgent: { type: String, trim: true },
  },
  { timestamps: true },
);

/**
 * AD-45: merges `{via, grantId, tool}` from the request context into
 * `metadata`. Keys a service already set win; without a context the
 * metadata is left untouched.
 */
export const mergeAuditContext = (metadata: unknown, fields = auditContextFields()): unknown => {
  if (!fields) return metadata;
  if (metadata == null) return { ...fields };
  if (typeof metadata !== "object" || Array.isArray(metadata)) return metadata;
  return { ...fields, ...(metadata as Record<string, unknown>) };
};

auditLogSchema.pre("save", function () {
  if (!this.isNew) return;
  const fields = auditContextFields();
  if (!fields) return;
  this.set("metadata", mergeAuditContext(this.get("metadata"), fields));
});

auditLogSchema.pre("insertMany", function (docs: unknown) {
  const fields = auditContextFields();
  if (!fields) return;
  const list = Array.isArray(docs) ? docs : [docs];
  for (const doc of list) {
    if (!doc || typeof doc !== "object") continue;
    if (typeof (doc as any).$isNew === "boolean" && typeof (doc as any).get === "function") {
      (doc as any).set("metadata", mergeAuditContext((doc as any).get("metadata"), fields));
    } else {
      (doc as any).metadata = mergeAuditContext((doc as any).metadata, fields);
    }
  }
});

auditLogSchema.index({ entityModel: 1, entityId: 1, createdAt: -1 });
auditLogSchema.index({ organization: 1, createdAt: -1 });

export const AuditLogModel =
  models.AuditLog || model("AuditLog", auditLogSchema);
export default AuditLogModel;
