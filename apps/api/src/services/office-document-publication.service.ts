import OfficeDocumentContextModel from "../models/office-document-context.model";
import { completeIncomingFromPublication, normalizeOfficeDocumentSymbol } from "./office-document-completion.service";
import {
  normalizeOfficeDocumentContext,
  productScoring,
  publishedDocumentForm,
  upsertOfficeDocumentContext,
} from "./office-document-context.service";
import { parseOfficeDate } from "./office-document-projection.service";

const PRODUCT_PAGE_TYPES = ["outgoing", "outgoing_c2"];

/**
 * "Văn thư ban hành" (pageType outgoing_management, decisions B4, F1–F4).
 *
 * The payload is not stored as a record of its own. It updates the outgoing
 * product with the same eOffice ID, creating that product when the extension
 * never saw the draft (F3), and completes the incoming task the product answers.
 * Its sender is the clerk, never the drafter, so sender, score, rework count and
 * notes on the product are left alone.
 */
export const receiveOutgoingPublication = async (payload: unknown) => {
  const normalized = normalizeOfficeDocumentContext(payload);
  const observation = normalized.observation;
  const receivedAt = new Date();
  const filter = {
    sourceHost: normalized.sourceHost,
    pageType: { $in: PRODUCT_PAGE_TYPES },
    externalDocumentId: normalized.externalDocumentId,
  };

  let created = false;
  const previous: any = await OfficeDocumentContextModel.findOne(filter)
    .sort({ observedAt: -1 })
    .select("management.publication observation.documentForm")
    .lean();
  if (!previous) {
    // F3: the publication arrived first. Build the product from what it carries.
    const result = await upsertOfficeDocumentContext({
      ...(payload as Record<string, unknown>),
      pageType: "outgoing",
      point: null,
      reworkCount: 0,
    });
    created = Boolean(result.data?.created);
  }

  // F1: the task is completed on the publication date, or on receipt without one.
  const publishedAt = parseOfficeDate(observation.publishedDate, true) ?? receivedAt;
  const set: Record<string, unknown> = {
    "observation.publishedDate": observation.publishedDate,
    "observation.documentCategory": observation.documentCategory,
    "observation.signer": observation.signer,
    "management.publication": {
      published: true,
      publishedDate: observation.publishedDate,
      publishedAt,
      // A repeat that could not read the type keeps the one already published.
      // A type known only from a draft is not trusted, so it stays empty.
      documentForm: observation.documentForm || publishedDocumentForm(previous),
      clerk: observation.sender,
      receivedAt,
    },
  };
  // The number is issued at publication; other fields fill only what is known.
  if (observation.soKyHieu) {
    set["observation.soKyHieu"] = observation.soKyHieu;
    set.normalizedSoKyHieu = normalizeOfficeDocumentSymbol(observation.soKyHieu);
  }
  for (const field of [
    "subject",
    "documentForm",
    "draftingUnit",
    "draftingUnitId",
    "draftingUser",
    "draftingUserId",
    "relatedIncomingDocumentId",
    "relatedIncomingSoKyHieu",
  ] as const) {
    if (observation[field]) set[`observation.${field}`] = observation[field];
  }
  if (observation.timeline.length) set["observation.timeline"] = observation.timeline;

  const product: any = await OfficeDocumentContextModel.findOneAndUpdate(
    filter,
    { $set: set },
    { new: true, sort: { observedAt: -1 } },
  ).lean();
  if (!product) throw new Error("Published outgoing document could not be stored.");

  // The publication settles an automatic score by its documentForm, or by the
  // subject when it has none. A hand-set or eOffice score is left as it is (A5).
  if (product.management?.product?.scoreSource === "AUTO_TYPE") {
    const scoring = await productScoring(product, {
      point: null,
      documentForm: publishedDocumentForm(product),
      subject: product.observation?.subject ?? "",
    }, product.organizationId);
    // Written even when the points are equal: the type it was scored by may differ.
    if (!scoring.manual) {
      await OfficeDocumentContextModel.updateOne(
        { _id: product._id },
        {
          $set: {
            "management.manualScore": scoring.point,
            "management.product.proposedPoint": scoring.point,
            "management.product.scoreBasis": scoring.basis,
            "management.product.scoreForm": scoring.form,
          },
        },
      );
    }
  }

  const relatedId = product.observation?.relatedIncomingDocumentId ?? "";
  if (relatedId && product.management?.product?.classification !== "LINKED_RESULT") {
    await OfficeDocumentContextModel.updateOne(
      { _id: product._id },
      {
        $set: {
          "management.product.classification": "PENDING_RELATION",
          "management.product.relatedIncomingExternalIds": [relatedId],
        },
      },
    );
  }

  // F4: without a related incoming ID only the product is updated.
  let completedIncomingId: string | null = null;
  if (relatedId) {
    const incoming: any = await OfficeDocumentContextModel.findOne({
      sourceHost: normalized.sourceHost,
      pageType: "incoming",
      externalDocumentId: relatedId,
    }).lean();
    if (incoming && (await completeIncomingFromPublication(incoming, product))) {
      completedIncomingId = String(incoming._id);
    }
  }

  return {
    data: {
      id: String(product._id),
      created,
      sourceHost: normalized.sourceHost,
      pageType: "outgoing_management",
      externalDocumentId: normalized.externalDocumentId,
      completedIncomingId,
    },
  };
};
