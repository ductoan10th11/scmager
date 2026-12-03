import assert from "node:assert/strict";
import test from "node:test";
import OfficeDocumentContextModel from "../models/office-document-context.model";
import {
  SOURCE_NOTE_RULE_ACTOR,
  applySourceNoteRule,
  lacksSourceNote,
  sourceNoteRuleAction,
} from "../services/office-document-source-note-rule.service";

const stub = (target: any, overrides: Record<string, unknown>) => {
  const originals = Object.fromEntries(Object.keys(overrides).map((key) => [key, target[key]]));
  Object.assign(target, overrides);
  return () => Object.assign(target, originals);
};
const query = (rows: unknown) => {
  const chain: any = { then: (resolve: (value: unknown) => unknown) => resolve(rows), lean: async () => rows };
  for (const method of ["select", "sort", "limit", "session"]) chain[method] = () => chain;
  return chain;
};

const ruleEntry = { action: "DISCARDED", actor: null, actorName: SOURCE_NOTE_RULE_ACTOR };

test("a note under 10 characters is missing, a score is not", () => {
  for (const note of ["", "   ", "[GV]", "Nhất trí", null, undefined]) assert.equal(lacksSourceNote(note), true, String(note));
  for (const note of ["Điểm: 5", "Điểm: 0.3", "Giao đ/c Vững tổng hợp", "Điểm: 0.3 [GV]"]) {
    assert.equal(lacksSourceNote(note), false, note);
  }
});

test("a task without a source note is discarded", () => {
  assert.equal(sourceNoteRuleAction({ comment: "[GV]" }), "DISCARD");
  assert.equal(sourceNoteRuleAction({ comment: "", notRequired: { status: "NONE", history: [] } }), "DISCARD");
  assert.equal(sourceNoteRuleAction({ comment: "Điểm: 3" }), null);
  assert.equal(sourceNoteRuleAction({ comment: "Giao đ/c Trung thực hiện" }), null);
});

test("the rule leaves alone what the discard button would refuse", () => {
  assert.equal(sourceNoteRuleAction({ comment: "", notRequired: { status: "PENDING" } }), null);
  assert.equal(sourceNoteRuleAction({ comment: "", businessCompleted: true }), null);
  assert.equal(sourceNoteRuleAction({ comment: "", complaintStatus: "PENDING" }), null);
});

test("a leader's decision that the task is real work is never overridden", () => {
  for (const action of ["RESTORED", "REJECTED"]) {
    assert.equal(
      sourceNoteRuleAction({ comment: "", notRequired: { status: "NONE", history: [ruleEntry, { action, actor: "u1", actorName: "Lãnh đạo" }] } }),
      null,
      action,
    );
  }
});

test("a task the rule discarded comes back once its note arrives, one a person discarded does not", () => {
  const byRule = { status: "CONFIRMED", history: [ruleEntry] };
  const byCleanup = { status: "CONFIRMED", history: [{ ...ruleEntry, actorName: "Hệ thống (loại bỏ hàng loạt)" }] };
  const byLeader = { status: "CONFIRMED", history: [{ action: "DISCARDED", actor: "u1", actorName: "Lãnh đạo" }] };
  assert.equal(sourceNoteRuleAction({ comment: "Giao đ/c Trung thực hiện", notRequired: byRule }), "RESTORE");
  assert.equal(sourceNoteRuleAction({ comment: "Điểm: 2", notRequired: byCleanup }), "RESTORE");
  assert.equal(sourceNoteRuleAction({ comment: "Giao đ/c Trung thực hiện", notRequired: byLeader }), null);
  assert.equal(sourceNoteRuleAction({ comment: "[GV]", notRequired: byRule }), null);
});

test("a discard writes the same state and trail as the discard button, under the rule's name", async () => {
  const writes: any[] = [];
  const notes: any[] = [];
  const restore = stub(OfficeDocumentContextModel, {
    findOneAndUpdate: (filter: any, update: any) => {
      if (update.$set["management.note"] !== undefined) notes.push(update.$set["management.note"]);
      else writes.push({ filter, update });
      return query({ _id: filter._id });
    },
    findOne: () => query({ management: { note: "" } }),
    findByIdAndUpdate: (_id: unknown, update: any) => {
      notes.push(update.$set["management.note"]);
      return query({});
    },
  });
  try {
    const action = await applySourceNoteRule(
      { id: "64b000000000000000000020", organizationId: "64b000000000000000000001" },
      { comment: "[GV]" },
    );
    assert.equal(action, "DISCARD");
  } finally {
    restore();
  }
  assert.equal(writes.length, 1);
  const { filter, update } = writes[0];
  assert.deepEqual(filter["management.notRequired.status"], { $nin: ["PENDING", "CONFIRMED"] });
  assert.equal(update.$set["management.notRequired.status"], "CONFIRMED");
  assert.equal(update.$push["management.notRequired.history"].action, "DISCARDED");
  assert.equal(update.$push["management.notRequired.history"].actorName, SOURCE_NOTE_RULE_ACTOR);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /loại bỏ nhiệm vụ/);
});

test("nothing is written when the rule has nothing to do", async () => {
  let written = false;
  const restore = stub(OfficeDocumentContextModel, {
    findOneAndUpdate: () => {
      written = true;
      return query(null);
    },
  });
  try {
    assert.equal(await applySourceNoteRule({ id: "64b000000000000000000020" }, { comment: "Điểm: 5" }), null);
  } finally {
    restore();
  }
  assert.equal(written, false);
});
