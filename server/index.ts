import "dotenv/config";
import express from "express";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertProductionAuthConfig, isAuthEnforced, isProductionEnv, registerAuth } from "./auth";
import { registerApiRoutes } from "./routes";
import { registerPfdGateway } from "./pfd-gateway";
import { store } from "./store";
import { closeAllSseClients } from "./events";
import { startTaiWritebackPollerIfEnabled, stopTaiWritebackPoller } from "./tai-writeback-poller";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function startServer() {
  // Fail loudly at boot: production must never run without OAuth + SESSION_SECRET.
  assertProductionAuthConfig();
  if (!isAuthEnforced()) {
    console.warn(
      "[auth] Local dev preview: Google OAuth not enforced; loopback requests run as the local preview user.",
    );
  }

  const app = express();
  app.set("trust proxy", 1);
  if (process.env.OPS_AMPLIFY_PREVIEW === "true") {
    // Preview is for sign-in and read checks only. Never accept webhook or freight writes.
    app.use((req, res, next) => {
      res.set("Cache-Control", "private, no-store");
      if (/^\/(?:index\.js|deployment-manifest\.json|compute|public|\.env)(?:\/|$)/i.test(req.path)) {
        res.sendStatus(404);
        return;
      }
      if (!["GET", "HEAD", "OPTIONS"].includes(req.method) && !(req.method === "POST" && req.path === "/auth/logout")) {
        res.sendStatus(405);
        return;
      }
      next();
    });
  }
  app.use(express.json({ limit: "2mb" }));

  // Allow Chrome Gmail side-panel extension to talk to /api and /gmail-panel with credentials
  app.use((req, res, next) => {
    const origin = req.headers.origin || "";
    if (origin.startsWith("chrome-extension://") || origin === "https://mail.google.com") {
      res.vary("Origin");
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Credentials", "true");
      res.setHeader("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, x-csrf-token, x-gmail-panel-expected-email",
      );
    }
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  registerAuth(app);
  registerApiRoutes(app);
  // /api/pfd/* → Primary Freight Dashboard staff APIs (see server/pfd-gateway.ts)
  registerPfdGateway(app);
  app.all("/api/{*splat}", (_req, res) => {
    res.status(404).json({ ok: false, message: "API endpoint not found." });
  });

  // Hydrate Supabase & Realtime in background on startup, and start poller if enabled
  if (process.env.OPS_AMPLIFY_PREVIEW !== "true") {
    store.initSupabaseSyncAndRealtime().catch(() => {});
    startTaiWritebackPollerIfEnabled();
  }

  const isProd = process.env.NODE_ENV === "production";
  if (!isProd) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      configFile: path.resolve(__dirname, "../vite.config.ts"),
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const publicDir = path.resolve(__dirname, "public");
    app.use(express.static(publicDir));
    app.get("/{*splat}", (_req, res) => {
      res.sendFile(path.join(publicDir, "index.html"));
    });
  }

  app.use(
    (
      err: { status?: number; statusCode?: number; message?: string } | undefined,
      _req: express.Request,
      res: express.Response,
      next: express.NextFunction,
    ) => {
      if (res.headersSent) {
        next(err);
        return;
      }
      const status = err?.status === 400 || err?.statusCode === 400 ? 400 : 500;
      if (status === 400) {
        res.status(400).json({ ok: false, message: "Invalid request payload." });
        return;
      }
      console.error("[server] Unhandled request error:", err);
      res.status(500).json({
        ok: false,
        message: isProd ? "Internal server error." : err?.message || "Internal server error.",
      });
    },
  );

  const port = Number(process.env.PORT) || 5090;
  const host = isProd ? (process.env.HOST || "0.0.0.0") : "127.0.0.1";
  const server = app.listen(port, host, () => {
    console.log(
      `[FiveNines Ops v2] Listening on http://${host}:${port} ` +
        `(auth: ${isProductionEnv() ? "production, enforced" : isAuthEnforced() ? "enforced" : "local dev preview"})`,
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: NodeJS.Signals) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[FiveNines Ops v2] Received ${signal}, shutting down gracefully...`);
    stopTaiWritebackPoller();
    closeAllSseClients();
    const forceTimer = setTimeout(() => {
      console.error("[FiveNines Ops v2] Forced shutdown after 10s timeout.");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();
    server.close((err) => {
      clearTimeout(forceTimer);
      if (err) {
        console.error("[FiveNines Ops v2] Error closing HTTP server:", err);
        process.exit(1);
      }
      process.exit(0);
    });
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}

startServer().catch((err) => {
  console.error("Failed to start FiveNines Ops server:", err);
  process.exit(1);
});
