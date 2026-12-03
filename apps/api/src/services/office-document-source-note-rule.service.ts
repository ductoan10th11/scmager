import OfficeDocumentContextModel from "../models/office-document-context.model";
import { appendOfficeDocumentManagementNote } from "./office-document-completion.service";

/**
 * A task assigned in eOffice carries the leader's direction as its source note.
 * One that arrives without a note (or only a stub such as "[GV]") was assigned by
 * mistake, so it goes straight to the discarded tasks. "Điểm: x" is a score the
 * leader gave, which marks real work, so it is kept however short it is.
 *
 * Only extension ingest applies this rule: manual tasks and the eOffice manual
 * ingest never record a source note, so for them an empty note means nothing.
 */
export const SOURCE_NOTE_MIN_LENGTH = 10;
export const SOURCE_NOTE_RULE_ACTOR = "Hệ thống (tự động)";
/** The one-off cleanup of 2026-12-03 discarded under this name: treat it alike. */
const RULE_ACTOR_NAMES = new Set([SOURCE_NOTE_RULE_ACTOR, "Hệ thống (loại bỏ hàng loạt)"]);
export const SOURCE_NOTE_DISCARD_REASON =
  "Giao việc nhầm: văn bản không có ghi chú nguồn (ghi chú dưới 10 ký tự).";
const SOURCE_NOTE_RESTORE_NOTE = "Văn bản đã có ghi chú nguồn nên được khôi phục tự động.";

export const lacksSourceNote = (comment: unknown) => {
  const note = String(comment ?? "").trim();
  return note.length < SOURCE_NOTE_MIN_LENGTH && !/^Điểm\s*:/i.test(note);
};

type SourceNoteState = {
  comment: unknown;
  notRequired?: { status?: string | null; history?: Array<{ action?: string; actor?: unknown; actorName?: string }> } | null;
  businessCompleted?: boolean | null;
  complaintStatus?: string | null;
};

const byRule = (entry: { actor?: unknown; actorName?: string } | undefined) =>
  Boolean(entry) && !entry?.actor && RULE_ACTOR_NAMES.has(String(entry?.actorName ?? ""));

/**
 * DISCARD a task without a source note, RESTORE one the rule itself discarded
 * once its note arrives, otherwise leave it. A person's decision always wins: a
 * task a leader restored or kept (a rejected request) is never discarded again,
 * and one a person discarded is never restored by the rule.
 */
export const sourceNoteRuleAction = (state: SourceNoteState): "DISCARD" | "RESTORE" | null => {
  const status = state.notRequired?.status ?? "NONE";
  const history = state.notRequired?.history ?? [];
  const missing = lacksSourceNote(state.comment);
  if (status === "CONFIRMED") {
    return !missing && byRule(history.at(-1)) ? "RESTORE" : null;
  }
  if (!missing || status === "PENDING") return null;
  if (state.businessCompleted === true || state.complaintStatus === "PENDING") return null;
  if (history.some((entry) => entry.action === "RESTORED" || entry.action === "REJECTED")) return null;
  return "DISCARD";
};

export const applySourceNoteRule = async (
  context: { id: string; organizationId?: unknown },
  state: SourceNoteState,
) => {
  const action = sourceNoteRuleAction(state);
  if (!action) return null;
  const now = new Date();
  const note = action === "DISCARD" ? SOURCE_NOTE_DISCARD_REASON : SOURCE_NOTE_RESTORE_NOTE;
  const updated = await OfficeDocumentContextModel.findOneAndUpdate(
    action === "DISCARD"
      ? {
          _id: context.id,
          pageType: "incoming",
          "management.notRequired.status": { $nin: ["PENDING", "CONFIRMED"] },
          "management.businessCompletion.completed": { $ne: true },
          "management.scoreComplaint.status": { $ne: "PENDING" },
        }
      : { _id: context.id, pageType: "incoming", "management.notRequired.status": "CONFIRMED" },
    {
      $set: {
        "management.notRequired.status": action === "DISCARD" ? "CONFIRMED" : "NONE",
        "management.notRequired.reason": action === "DISCARD" ? SOURCE_NOTE_DISCARD_REASON : "",
        "management.notRequired.requestedBy": null,
        "management.notRequired.requestedByName": "",
        "management.notRequired.requestedAt": null,
        "management.notRequired.decisionNote": "",
        "management.notRequired.decidedBy": null,
        "management.notRequired.decidedAt": action === "DISCARD" ? now : null,
      },
      $push: {
        "management.notRequired.history": {
          action: action === "DISCARD" ? "DISCARDED" : "RESTORED",
          actor: null,
          actorName: SOURCE_NOTE_RULE_ACTOR,
          note,
          actedAt: now,
        },
      },
    },
    { new: true, runValidators: true },
  ).lean();
  if (!updated) return null;
  // The note is scoped by tenant; a document whose tenant is unresolved keeps the history only.
  if (context.organizationId) await appendOfficeDocumentManagementNote({
    contextId: context.id,
    organizationId: String(context.organizationId ?? ""),
    entry: action === "DISCARD"
      ? `${SOURCE_NOTE_RULE_ACTOR} loại bỏ nhiệm vụ; văn bản không tính vào KPI. Lý do: ${note}`
      : `${SOURCE_NOTE_RULE_ACTOR} khôi phục nhiệm vụ: ${note}`,
  });
  return action;
};
