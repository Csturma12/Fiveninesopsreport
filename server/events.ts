import type { Response } from "express";

const clients = new Set<Response>();
const KEEPALIVE_INTERVAL_MS = 25_000;
let keepaliveTimer: NodeJS.Timeout | null = null;

function stopKeepaliveTimer(): void {
  if (keepaliveTimer) {
    clearInterval(keepaliveTimer);
    keepaliveTimer = null;
  }
}

function ensureKeepaliveTimer(): void {
  if (keepaliveTimer || clients.size === 0) return;
  keepaliveTimer = setInterval(() => {
    for (const res of clients) {
      try {
        res.write(": keepalive\n\n");
      } catch {
        clients.delete(res);
      }
    }
    if (clients.size === 0) stopKeepaliveTimer();
  }, KEEPALIVE_INTERVAL_MS);
  keepaliveTimer.unref();
}

export function addSseClient(res: Response): void {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();
  res.write(`event: connected\ndata: ${JSON.stringify({ ts: Date.now() })}\n\n`);
  clients.add(res);
  ensureKeepaliveTimer();
  res.on("close", () => {
    clients.delete(res);
    if (clients.size === 0) stopKeepaliveTimer();
  });
}

export function broadcastOpsEvent(eventType: string, payload: unknown = {}): void {
  const msg = `event: ${eventType}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of clients) {
    try {
      res.write(msg);
    } catch {
      clients.delete(res);
    }
  }
  if (clients.size === 0) stopKeepaliveTimer();
}

export function closeAllSseClients(): void {
  stopKeepaliveTimer();
  for (const res of Array.from(clients)) {
    clients.delete(res);
    try {
      res.end();
    } catch {
      // ignore already-closed sockets
    }
  }
}
