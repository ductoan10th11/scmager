import { Router } from "express";
import {
  createManagedOfficeDocumentContext,
  deleteManagedOfficeDocumentContext,
  getOfficeDocumentContext,
  getNextManagedOfficeDocumentReference,
  ingestIncomingBySymbol,
  listOfficeDocumentContext,
  lookupExtensionIncomingDocument,
  receiveOfficeDocumentContext,
  updateManagedOfficeDocumentContext,
  requestOfficeDocumentComplaint,
  decideOfficeDocumentComplaint,
  cancelOfficeDocumentComplaint,
} from "../controllers/office-document-context.controller";
import {
  cancelOfficeDocumentNotRequired,
  decideOfficeDocumentNotRequired,
  discardOfficeDocument,
  requestOfficeDocumentNotRequired,
  restoreOfficeDocumentNotRequired,
} from "../controllers/office-document-not-required.controller";
import {
  completeOfficeDocumentManually,
  undoOfficeDocumentManualCompletion,
} from "../controllers/office-document-manual-completion.controller";
import { publicExtensionVersion } from "../controllers/config.controller";
import { requireAuth } from "../middlewares/auth.middleware";
import { verifyExtensionSignature } from "../middlewares/extension-auth.middleware";

export const extensionOfficeDocumentContextRoutes = Router();
extensionOfficeDocumentContextRoutes.get("/version", publicExtensionVersion);
extensionOfficeDocumentContextRoutes.get(
  "/incoming-documents/lookup",
  lookupExtensionIncomingDocument,
);
extensionOfficeDocumentContextRoutes.post(
  "/office-contexts",
  verifyExtensionSignature,
  receiveOfficeDocumentContext,
);

export const officeDocumentContextRoutes = Router();
officeDocumentContextRoutes.get("/", requireAuth, listOfficeDocumentContext);
officeDocumentContextRoutes.get(
  "/manual-reference",
  requireAuth,
  getNextManagedOfficeDocumentReference,
);
officeDocumentContextRoutes.post(
  "/",
  requireAuth,
  createManagedOfficeDocumentContext,
);
officeDocumentContextRoutes.post(
  "/ingest-incoming",
  requireAuth,
  ingestIncomingBySymbol,
);
officeDocumentContextRoutes.post(
  "/:id/complaint/request",
  requireAuth,
  requestOfficeDocumentComplaint,
);
officeDocumentContextRoutes.post(
  "/:id/complaint/decide",
  requireAuth,
  decideOfficeDocumentComplaint,
);
officeDocumentContextRoutes.post(
  "/:id/complaint/cancel",
  requireAuth,
  cancelOfficeDocumentComplaint,
);
officeDocumentContextRoutes.post(
  "/:id/not-required/request",
  requireAuth,
  requestOfficeDocumentNotRequired,
);
officeDocumentContextRoutes.post(
  "/:id/not-required/decide",
  requireAuth,
  decideOfficeDocumentNotRequired,
);
officeDocumentContextRoutes.post(
  "/:id/not-required/cancel",
  requireAuth,
  cancelOfficeDocumentNotRequired,
);
officeDocumentContextRoutes.post(
  "/:id/not-required/discard",
  requireAuth,
  discardOfficeDocument,
);
officeDocumentContextRoutes.post(
  "/:id/not-required/restore",
  requireAuth,
  restoreOfficeDocumentNotRequired,
);
officeDocumentContextRoutes.post(
  "/:id/manual-completion",
  requireAuth,
  completeOfficeDocumentManually,
);
officeDocumentContextRoutes.post(
  "/:id/manual-completion/undo",
  requireAuth,
  undoOfficeDocumentManualCompletion,
);
officeDocumentContextRoutes.get("/:id", requireAuth, getOfficeDocumentContext);
officeDocumentContextRoutes.patch(
  "/:id",
  requireAuth,
  updateManagedOfficeDocumentContext,
);
officeDocumentContextRoutes.delete(
  "/:id",
  requireAuth,
  deleteManagedOfficeDocumentContext,
);
