import type { NextFunction, Request, Response } from 'express';
import { mcpConnectionService, type RequestMeta } from '../services/mcp-connection.service';

const actor = (req: Request) => (req as any).currentUser;
const meta = (req: Request): RequestMeta => ({ ipAddress: req.ip ?? null, userAgent: req.get('user-agent') ?? null });

type Handler = (req: Request) => Promise<unknown>;
const handle = (fn: Handler) => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.set('Cache-Control', 'no-store');
    res.json(await fn(req));
  } catch (error) {
    next(error);
  }
};

export const getMyConnection = handle(async (req) => ({ data: await mcpConnectionService.getMine(actor(req)) }));
export const revokeMyConnection = handle(async (req) => ({
  data: await mcpConnectionService.revokeMine(actor(req), meta(req), req.body),
  message: 'Đã thu hồi kết nối Claude.',
}));
export const listMyCalls = handle((req) => mcpConnectionService.listMyCalls(actor(req), req.query as Record<string, unknown>));
export const listConnections = handle((req) => mcpConnectionService.listForAdmin(actor(req), req.query as Record<string, unknown>));
export const revokeConnection = handle(async (req) => ({
  data: await mcpConnectionService.revokeForAdmin(actor(req), String(req.params.id), meta(req)),
  message: 'Đã thu hồi kết nối.',
}));
export const getOrganizationSetting = handle(async (req) => ({
  data: await mcpConnectionService.getOrganizationSetting(actor(req), String(req.params.organizationId)),
}));
export const updateOrganizationSetting = handle(async (req) => ({
  data: await mcpConnectionService.setOrganizationSetting(actor(req), String(req.params.organizationId), req.body, meta(req)),
}));
