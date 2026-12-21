import crypto from "node:crypto";
import cookieParser from "cookie-parser";
import type { Express } from "express";
import { WorkOS } from "@workos-inc/node";
import { isStaffGoogleIdentity } from "../shared/staff-domains";
import type { StaffUser } from "./auth";
import type { Response } from "express";

/** Keep post-login navigation on this app, including links from /api/me. */
export function localReturnPath(target: unknown, origin: string): string {
  if (typeof target !== "string") return "/";
  try {
    const url = new URL(target, origin);
    if (url.origin !== origin || url.pathname.startsWith("//")) return "/";
    return url.pathname + url.search + url.hash;
  } catch {
    return "/";
  }
}

export function registerWorkosAuth(
  app: Express,
  sessionSecret: string,
  startSession: (res: Response, user: StaffUser, secure: boolean) => void,
): void {
  const origin = new URL(process.env.APP_BASE_URL!).origin;
  const secure = origin.startsWith("https://");
  const callback = "/auth/workos/callback";
  const clientId = process.env.WORKOS_CLIENT_ID!.trim();
  const apiKey = process.env.WORKOS_API_KEY?.trim();
  const workos = apiKey ? new WorkOS(apiKey, { clientId }) : new WorkOS({ clientId });
  const flowCookie = secure ? "__Host-fivenines_workos_login" : "fivenines_workos_login";
  const options = { path: "/", httpOnly: true, secure, sameSite: "lax" as const };
  const ttl = 10 * 60 * 1000;

  app.use("/auth/workos", cookieParser(sessionSecret), (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.set("Referrer-Policy", "no-referrer");
    next();
  });
  app.get("/auth/workos", async (req, res) => {
    try {
      const { url, state, codeVerifier } = await workos.userManagement.getAuthorizationUrlWithPKCE({
        provider: "authkit",
        clientId,
        redirectUri: origin + callback,
      });
      res.cookie(flowCookie, {
        state, codeVerifier, returnTo: localReturnPath(req.query.returnTo, origin), expiresAt: Date.now() + ttl,
      }, { ...options, signed: true, maxAge: ttl });
      res.redirect(url);
    } catch {
      res.status(502).send("Sign-in provider is temporarily unavailable. Please try again.");
    }
  });
  app.get(callback, async (req, res) => {
    const flow = req.signedCookies[flowCookie];
    res.clearCookie(flowCookie, options);
    const queryState = typeof req.query.state === "string" ? req.query.state : "";
    const flowState = typeof flow?.state === "string" ? flow.state : "";
    const queryStateBuf = Buffer.from(queryState);
    const flowStateBuf = Buffer.from(flowState);
    const stateMatches =
      queryStateBuf.length > 0 &&
      queryStateBuf.length === flowStateBuf.length &&
      crypto.timingSafeEqual(queryStateBuf, flowStateBuf);
    if (!flow || typeof req.query.code !== "string" || !stateMatches ||
        typeof flow.codeVerifier !== "string" || !(flow.expiresAt > Date.now())) {
      res.status(400).send("Sign-in expired or could not be verified. Start sign-in again.");
      return;
    }
    try {
      const { user } = await workos.userManagement.authenticateWithCode({
        clientId, code: req.query.code, codeVerifier: flow.codeVerifier,
      });
      if (!user.emailVerified || !isStaffGoogleIdentity(user.email)) {
        res.status(403).send("Access is restricted to approved, verified staff accounts.");
        return;
      }
      const email = user.email.trim().toLowerCase();
      const name = [user.firstName, user.lastName].filter(Boolean).join(" ") || email;
      startSession(res, { email, name, mode: "workos" }, secure);
      res.redirect(localReturnPath(flow.returnTo, origin));
    } catch {
      res.status(401).send("WorkOS could not complete sign-in. Start sign-in again.");
    }
  });
}
