import express from "express";
import cors from "cors";
import apiRoutes from "./routes/api.route";
import { duplicateConflict, isUnexpectedError, toErrorShape } from "./utils/http-error";
import { correlationMiddleware } from "./middlewares/correlation.middleware";
import { isTrustedProxy } from "./configs/mcp";
import { createWellKnownRouter } from "./oauth/metadata";
import { createOAuthRouter } from "./oauth/router";
import { createMcpRouter } from "./mcp/router";

export const app = express();

export { duplicateConflict };

app.set("etag", false);
// AD-47: believe X-Forwarded-* only from peers listed in TRUST_PROXY (default
// loopback), capped by TRUST_PROXY_HOPS when set.
app.set("trust proxy", (address: string, hop: number) => isTrustedProxy(address, hop));

// AD-54: OAuth discovery and endpoints run before the global CORS, parsers and
// API routes; they answer only when MCP_ENABLED=true (404 otherwise).
app.use(correlationMiddleware);
app.use(createWellKnownRouter());
app.use("/api/oauth", createOAuthRouter());
// AD-47: MCP endpoint (only /api/mcp, no alias) with its own 1 MiB parser,
// Origin/HTTPS checks and bearer auth; answers 403 while MCP_ENABLED is not true.
app.use("/api/mcp", createMcpRouter());

app.use(cors());
app.use(express.json({
  limit: "50mb",
  // The extension signs the exact bytes it sends; keep them for the signature check.
  verify: (req, _res, buf) => {
    // nginx may strip the /api prefix, so match both mounts.
    if (/^\/(api\/)?extension\//.test(req.url ?? "")) (req as any).rawBody = buf;
  },
}));
app.use(express.urlencoded({ limit: "50mb", extended: true }));
app.use((req, res, next) => {
  res.set("Cache-Control", "no-store, no-cache, must-revalidate, proxy-revalidate");
  res.set("Pragma", "no-cache");
  res.set("Expires", "0");
  next();
});

app.get("/", (req, res) => {
  res.json({ message: "eWork Backend API is running!" });
});

app.use("/api", apiRoutes); // nginx strips /api prefix → also mount at root
app.use("/", apiRoutes);

// 404 handler
app.use((req: express.Request, res: express.Response) => {
  res
    .status(404)
    .json({ error: { code: "NOT_FOUND", message: "Route not found." } });
});

// Global error handler — must be last and have 4 args
app.use(
  (
    err: Error,
    req: express.Request,
    res: express.Response,
    next: express.NextFunction,
  ) => {
    if (res.headersSent) {
      next(err);
      return;
    }

    const shape = toErrorShape(err);
    if (isUnexpectedError(err)) {
      console.error("Unhandled API error:", {
        traceId: (req as any).traceId,
        message: err.message,
      });
    }
    res.status(shape.statusCode).json({
      error: {
        code: shape.code,
        message: shape.message,
        ...(shape.details !== undefined ? { details: shape.details } : {}),
      },
    });
  },
);

export default app;
