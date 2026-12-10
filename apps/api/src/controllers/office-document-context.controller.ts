import type { NextFunction, Request, Response } from "express";
import {
  createManagedOfficeDocumentContext as createManagedOfficeDocumentContextService,
  deleteManagedOfficeDocumentContext as deleteManagedOfficeDocumentContextService,
  getOfficeDocumentContext as getOfficeDocumentContextService,
  getNextManagedOfficeDocumentReference as getNextManagedOfficeDocumentReferenceService,
  ingestIncomingBySymbol as ingestIncomingBySymbolService,
  listOfficeDocumentContexts,
  lookupIncomingDocument,
  updateManagedOfficeDocumentContext as updateManagedOfficeDocumentContextService,
  upsertOfficeDocumentContext,
} from "../services/office-document-context.service";
import { receiveOutgoingPublication } from "../services/office-document-publication.service";
import {
  cancelOfficeDocumentComplaintService,
  decideOfficeDocumentComplaintService,
  requestOfficeDocumentComplaintService,
} from "../services/office-document-complaint.service";

export const receiveOfficeDocumentContext = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    // A document eOffice has not given an ID yet cannot be matched to anything.
    // Answer 2xx so the extension does not retry it (api-contract B5).
    const documentId = req.body && typeof req.body === "object" ? req.body.documentId : undefined;
    if (typeof documentId !== "string" || !documentId.trim()) {
      res.status(200).json({ data: null, skipped: true, reason: "NO_DOCUMENT_ID" });
      return;
    }
    const result = req.body.pageType === "outgoing_management"
      ? await receiveOutgoingPublication(req.body)
      : await upsertOfficeDocumentContext(req.body);
    res.status(result.data?.created ? 201 : 200).json(result);
  } catch (error) {
    // The extension drops a document after five refusals; leave a trace of why.
    if ((error as { statusCode?: number })?.statusCode === 400) {
      console.warn("[extension] payload refused", JSON.stringify({
        reason: String((error as Error).message).slice(0, 300),
        pageType: String(req.body?.pageType ?? "").slice(0, 40),
        documentId: String(req.body?.documentId ?? "").slice(0, 40),
      }));
    }
    next(error);
  }
};

export const listOfficeDocumentContext = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.json(
      await listOfficeDocumentContexts(actor(req), req.query as Record<string, unknown>),
    );
  } catch (error) {
    next(error);
  }
};

export const getOfficeDocumentContext = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.json(await getOfficeDocumentContextService(actor(req), String(req.params.id)));
  } catch (error) {
    next(error);
  }
};

export const ingestIncomingBySymbol = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res
      .status(201)
      .json(await ingestIncomingBySymbolService(actor(req), req.body));
  } catch (error) {
    next(error);
  }
};

const actor = (req: Request) => (req as any).currentUser;

export const createManagedOfficeDocumentContext = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res
      .status(201)
      .json(
        await createManagedOfficeDocumentContextService(actor(req), req.body),
      );
  } catch (error) {
    next(error);
  }
};

export const getNextManagedOfficeDocumentReference = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.json(await getNextManagedOfficeDocumentReferenceService(actor(req)));
  } catch (error) {
    next(error);
  }
};

export const updateManagedOfficeDocumentContext = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.json(
      await updateManagedOfficeDocumentContextService(
        actor(req),
        String(req.params.id),
        req.body,
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const deleteManagedOfficeDocumentContext = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.json(
      await deleteManagedOfficeDocumentContextService(
        actor(req),
        String(req.params.id),
      ),
    );
  } catch (error) {
    next(error);
  }
};

export const requestOfficeDocumentComplaint = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.status(200).json(await requestOfficeDocumentComplaintService(actor(req), req.params.id, req.body));
  } catch (error) {
    next(error);
  }
};

export const decideOfficeDocumentComplaint = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.status(200).json(await decideOfficeDocumentComplaintService(actor(req), req.params.id, req.body));
  } catch (error) {
    next(error);
  }
};

export const cancelOfficeDocumentComplaint = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.status(200).json(await cancelOfficeDocumentComplaintService(actor(req), req.params.id));
  } catch (error) {
    next(error);
  }
};

export const lookupExtensionIncomingDocument = async (
  req: Request,
  res: Response,
  next: NextFunction,
) => {
  try {
    res.json(await lookupIncomingDocument(req.query.documentId));
  } catch (error) {
    next(error);
  }
};
