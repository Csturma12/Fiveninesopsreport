import type { NextFunction, Request, Response } from "express";
import { store } from "./store";

/** Paths that don't use the store's data, plus TAI's own webhooks, which must never be turned away over it. */
const EXEMPT = /^\/(pfd(\/.*)?|gmail-panel\/session|webhooks\/tai(\/(shipment|invoice))?)\/?$/i;

/**
 * With Supabase configured, no staff request is answered from the built-in sample data: it waits for the first load,
 * and gets an error if that failed.
 * Mounted on /api, so req.path has no /api prefix.
 */
export async function requireLiveData(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (EXEMPT.test(req.path) || (await store.ensureLiveData())) {
    next();
    return;
  }
  // Not 503: the client reads that as sign-in being unavailable.
  res.status(502).json({ ok: false, message: "Could not load live data from Supabase. Check its address and key, then try again." });
}
