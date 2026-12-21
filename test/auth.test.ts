import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import express from "express";
import type { AddressInfo } from "node:net";
import {
  COOKIE_NAME,
  REQUIRED_PRODUCTION_AUTH_ENV,
  allowsLocalDevPreview,
  assertProductionAuthConfig,
  getStaffGmailAccessToken,
  isAuthEnforced,
  isLoopbackAddress,
  isProductionAuthMisconfigured,
  isProductionEnv,
  missingProductionAuthEnv,
  registerAuth,
  resolveSessionSecret,
  setStaffGmailAccessToken,
  signSession,
  verifySessionToken,
} from "../server/auth";

const AUTH_ENV_KEYS = [
  "AUTH_PROVIDER",
  "WORKOS_CLIENT_ID",
  "WORKOS_API_KEY",
  "NODE_ENV",
  "APP_BASE_URL",
  "AUTH_DISABLED",
  "GOOGLE_CLIENT_ID",
  "GOOGLE_CLIENT_SECRET",
  "SESSION_SECRET",
  "SUPABASE_SERVICE_ROLE_KEY",
  "ALLOWED_STAFF_EMAILS",
] as const;

const originalEnv: Record<string, string | undefined> = {};
for (const key of AUTH_ENV_KEYS) originalEnv[key] = process.env[key];

function setEnv(values: Partial<Record<(typeof AUTH_ENV_KEYS)[number], string>>): void {
  for (const key of AUTH_ENV_KEYS) delete process.env[key];
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) process.env[key] = value;
  }
}

const FLY_URL = "https://fivenines-ops.fly.dev";
const LOCAL_URL = "http://127.0.0.1:5090";
const PROD_SECRETS = {
  GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
  GOOGLE_CLIENT_SECRET: "test-client-secret",
  SESSION_SECRET: "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef",
};

beforeEach(() => setEnv({}));
after(() => {
  for (const key of AUTH_ENV_KEYS) {
    if (originalEnv[key] === undefined) delete process.env[key];
    else process.env[key] = originalEnv[key];
  }
});

/** Boots a minimal app with the real auth middleware and a sample protected route on loopback. */
async function withServer<T>(fn: (baseUrl: string) => Promise<T>): Promise<T> {
  const app = express();
  app.set("trust proxy", 1);
  app.use(express.json());
  app.get("/healthz", (_req, res) => {
    res.json({ ok: true });
  });
  registerAuth(app);
  app.get("/api/bootstrap", (req, res) => {
    res.json({ user: req.staffUser || null });
  });
  app.post("/api/webhooks/tai/shipment", (req, res) => {
    res.json({ ok: true, publicRoute: true, user: req.staffUser || null });
  });

  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    return await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("isProductionEnv: NODE_ENV=production or a non-loopback APP_BASE_URL is production-like", () => {
  assert.equal(isProductionEnv({ NODE_ENV: "production" }), true);
  assert.equal(isProductionEnv({ APP_BASE_URL: FLY_URL }), true);
  assert.equal(isProductionEnv({ APP_BASE_URL: "https://ops.example.com" }), true);
  assert.equal(isProductionEnv({ APP_BASE_URL: "not a url" }), true);
  assert.equal(isProductionEnv({ APP_BASE_URL: LOCAL_URL }), false);
  assert.equal(isProductionEnv({ APP_BASE_URL: "http://localhost:5090" }), false);
  assert.equal(isProductionEnv({ NODE_ENV: "development", APP_BASE_URL: LOCAL_URL }), false);
  assert.equal(isProductionEnv({}), false);
});

test("missingProductionAuthEnv reports names only and assertProductionAuthConfig throws in prod", () => {
  assert.deepEqual(missingProductionAuthEnv({ NODE_ENV: "production" }), [...REQUIRED_PRODUCTION_AUTH_ENV]);
  assert.deepEqual(
    missingProductionAuthEnv({ NODE_ENV: "production", GOOGLE_CLIENT_ID: "x", GOOGLE_CLIENT_SECRET: "  " }),
    ["GOOGLE_CLIENT_SECRET", "SESSION_SECRET"],
  );
  assert.deepEqual(missingProductionAuthEnv({ NODE_ENV: "production", ...PROD_SECRETS }), []);

  const secretValue = "super-secret-value-that-must-not-leak";
  const originalError = console.error;
  const logged: string[] = [];
  console.error = (...args: unknown[]) => logged.push(args.map(String).join(" "));
  try {
    assert.throws(
      () => assertProductionAuthConfig({ NODE_ENV: "production", GOOGLE_CLIENT_ID: secretValue }),
      /Missing required production auth env: GOOGLE_CLIENT_SECRET, SESSION_SECRET/,
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(logged.length, 1);
  assert.match(logged[0], /GOOGLE_CLIENT_SECRET, SESSION_SECRET/);
  assert.equal(logged[0].includes(secretValue), false);

  assert.doesNotThrow(() => assertProductionAuthConfig({ NODE_ENV: "production", ...PROD_SECRETS }));
  assert.doesNotThrow(() => assertProductionAuthConfig({ APP_BASE_URL: LOCAL_URL }));
  assert.equal(isProductionAuthMisconfigured({ APP_BASE_URL: FLY_URL }), true);
  assert.equal(isProductionAuthMisconfigured({ APP_BASE_URL: FLY_URL, ...PROD_SECRETS }), false);
  assert.equal(isProductionAuthMisconfigured({ APP_BASE_URL: LOCAL_URL }), false);
});

test("resolveSessionSecret: prod requires SESSION_SECRET; never derives from the service-role key", () => {
  assert.throws(() => resolveSessionSecret({ NODE_ENV: "production" }), /SESSION_SECRET is required in production/);
  assert.throws(() => resolveSessionSecret({ APP_BASE_URL: FLY_URL, SESSION_SECRET: "   " }), /SESSION_SECRET/);
  assert.equal(resolveSessionSecret({ NODE_ENV: "production", SESSION_SECRET: " abc " }), "abc");

  process.env.SUPABASE_SERVICE_ROLE_KEY = "service-role-key";
  const devSecret = resolveSessionSecret({ APP_BASE_URL: LOCAL_URL });
  assert.ok(devSecret.length >= 32);
  assert.equal(devSecret, resolveSessionSecret({ APP_BASE_URL: LOCAL_URL }));
  const legacyDerived = crypto.createHash("sha256").update("service-role-key").digest("hex");
  assert.notEqual(devSecret, legacyDerived);
  assert.notEqual(devSecret, crypto.createHash("sha256").update("fivenines-dev-secret").digest("hex"));
});

test("isAuthEnforced: AUTH_DISABLED=true and missing OAuth only relax auth outside production", () => {
  assert.equal(isAuthEnforced({ NODE_ENV: "production" }), true);
  assert.equal(isAuthEnforced({ NODE_ENV: "production", AUTH_DISABLED: "true" }), true);
  assert.equal(isAuthEnforced({ APP_BASE_URL: FLY_URL, AUTH_DISABLED: "true" }), true);
  assert.equal(isAuthEnforced({ APP_BASE_URL: LOCAL_URL }), false);
  assert.equal(isAuthEnforced({ APP_BASE_URL: LOCAL_URL, AUTH_DISABLED: "true", ...PROD_SECRETS }), false);
  assert.equal(isAuthEnforced({ APP_BASE_URL: LOCAL_URL, ...PROD_SECRETS }), true);
});

test("local dev preview requires non-production AND a loopback socket", () => {
  assert.equal(isLoopbackAddress("127.0.0.1"), true);
  assert.equal(isLoopbackAddress("::1"), true);
  assert.equal(isLoopbackAddress("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackAddress("10.0.0.5"), false);
  assert.equal(isLoopbackAddress("172.19.0.3"), false);
  assert.equal(isLoopbackAddress(undefined), false);

  const dev = { APP_BASE_URL: LOCAL_URL };
  assert.equal(allowsLocalDevPreview("127.0.0.1", dev), true);
  assert.equal(allowsLocalDevPreview("10.0.0.5", dev), false);
  assert.equal(allowsLocalDevPreview("127.0.0.1", { NODE_ENV: "production" }), false);
  assert.equal(allowsLocalDevPreview("127.0.0.1", { APP_BASE_URL: FLY_URL, AUTH_DISABLED: "true" }), false);
});

test("prod-like env without OAuth or SESSION_SECRET: /api/* is 503, no Chris local_dev user, /healthz open", async () => {
  setEnv({ NODE_ENV: "production", APP_BASE_URL: FLY_URL, AUTH_DISABLED: "true" });
  await withServer(async (base) => {
    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);

    const bootstrap = await fetch(`${base}/api/bootstrap`);
    assert.equal(bootstrap.status, 503);
    const body = (await bootstrap.json()) as { authenticated?: boolean; user?: unknown };
    assert.equal(body.authenticated, false);
    assert.equal(body.user, undefined);
    assert.equal(JSON.stringify(body).includes("chriss@primarycompanies.com"), false);

    const me = await fetch(`${base}/api/me`);
    assert.equal(me.status, 503);
    assert.equal(((await me.json()) as { authenticated?: boolean }).authenticated, false);

    const webhook = await fetch(`${base}/api/webhooks/tai/shipment`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal(webhook.status, 200);
  });
});

test("prod-like env with secrets: unauthenticated /api/* is 401, /api/me reports authenticated:false, AUTH_DISABLED ignored", async () => {
  setEnv({ NODE_ENV: "production", APP_BASE_URL: FLY_URL, AUTH_DISABLED: "true", ...PROD_SECRETS });
  await withServer(async (base) => {
    const bootstrap = await fetch(`${base}/api/bootstrap`);
    assert.equal(bootstrap.status, 401);
    const body = (await bootstrap.json()) as { authenticated?: boolean; loginUrl?: string };
    assert.equal(body.authenticated, false);
    assert.match(String(body.loginUrl), /^\/auth\/google\?returnTo=/);

    const me = await fetch(`${base}/api/me`);
    assert.equal(me.status, 200);
    const meBody = (await me.json()) as { authenticated?: boolean; oauthEnabled?: boolean };
    assert.equal(meBody.authenticated, false);
    assert.equal(meBody.oauthEnabled, true);

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);

    const webhook = await fetch(`${base}/api/webhooks/tai/shipment`, { method: "POST" });
    assert.equal(webhook.status, 200);
  });
});

test("prod-like env with secrets: a session signed with SESSION_SECRET authenticates; wrong secret does not", async () => {
  setEnv({ NODE_ENV: "production", APP_BASE_URL: FLY_URL, ...PROD_SECRETS });
  const token = signSession({ email: "chriss@primarycompanies.com", name: "Chris", mode: "google_oauth" });
  assert.equal(verifySessionToken(token)?.email, "chriss@primarycompanies.com");

  await withServer(async (base) => {
    const ok = await fetch(`${base}/api/bootstrap`, { headers: { Cookie: `${COOKIE_NAME}=${encodeURIComponent(token)}` } });
    assert.equal(ok.status, 200);
    const body = (await ok.json()) as { user?: { email: string; mode: string } };
    assert.equal(body.user?.email, "chriss@primarycompanies.com");
    assert.equal(body.user?.mode, "google_oauth");

    process.env.SESSION_SECRET = "a-different-secret-that-did-not-sign-the-cookie";
    const rejected = await fetch(`${base}/api/bootstrap`, {
      headers: { Cookie: `${COOKIE_NAME}=${encodeURIComponent(token)}` },
    });
    assert.equal(rejected.status, 401);
  });
});

test("local dev on loopback without OAuth still gets the local_dev preview user", async () => {
  setEnv({ APP_BASE_URL: LOCAL_URL });
  await withServer(async (base) => {
    const bootstrap = await fetch(`${base}/api/bootstrap`);
    assert.equal(bootstrap.status, 200);
    const body = (await bootstrap.json()) as { user?: { email: string; mode: string } };
    assert.equal(body.user?.mode, "local_dev");
    assert.equal(body.user?.email, "chriss@primarycompanies.com");

    const me = await fetch(`${base}/api/me`);
    const meBody = (await me.json()) as { authenticated?: boolean; authEnforced?: boolean };
    assert.equal(meBody.authenticated, true);
    assert.equal(meBody.authEnforced, false);
  });
});

test("WorkOS preview uses PKCE and admits only verified, permitted users", async () => {
  setEnv({ NODE_ENV: "production", APP_BASE_URL: FLY_URL, AUTH_PROVIDER: "workos",
    SESSION_SECRET: PROD_SECRETS.SESSION_SECRET, WORKOS_CLIENT_ID: "client_test" });
  assert.doesNotThrow(() => assertProductionAuthConfig());
  const realFetch = globalThis.fetch;
  let verified = true;
  let email = "chriss@primarycompanies.com";
  let verifier = "";
  globalThis.fetch = async (input, init) => {
    if (String(input).startsWith("https://api.workos.com/user_management/authenticate")) {
      verifier = JSON.parse(String(init?.body)).code_verifier;
      return Response.json({ user: { email, email_verified: verified }, access_token: "test", refresh_token: "test" });
    }
    return realFetch(input, init);
  };
  try {
    await withServer(async (base) => {
      const fetchLocal = (path: string, cookie = "") =>
        realFetch(base + path, { redirect: "manual", headers: { Cookie: cookie } });
      assert.equal((await fetchLocal("/api/bootstrap")).status, 401);
      assert.match((await (await fetchLocal("/api/me")).json()).loginUrl, /^\/auth\/workos/);
      assert.equal((await fetchLocal("/auth/google/callback")).headers.get("location"), "/auth/workos");
      const start = await fetchLocal("/auth/workos?returnTo=%2Floads");
      const url = new URL(start.headers.get("location")!);
      const flowCookie = start.headers.getSetCookie()[0].split(";")[0];
      assert.equal(url.searchParams.get("redirect_uri"), FLY_URL + "/auth/workos/callback");
      assert.equal(url.searchParams.get("code_challenge_method"), "S256");
      const callback = "/auth/workos/callback?code=test&state=";
      assert.equal((await fetchLocal(callback + "wrong", flowCookie)).status, 400);
      const valid = callback + url.searchParams.get("state");
      assert.equal((await fetchLocal(valid)).status, 400);
      verified = false;
      assert.equal((await fetchLocal(valid, flowCookie)).status, 403);
      verified = true;
      email = "guest@example.org";
      assert.equal((await fetchLocal(valid, flowCookie)).status, 403);
      email = "chriss@primarycompanies.com";
      const signedIn = await fetchLocal(valid, flowCookie);
      assert.equal(signedIn.headers.get("location"), "/loads");
      assert.equal(crypto.createHash("sha256").update(verifier).digest("base64url"), url.searchParams.get("code_challenge"));
      const cookie = signedIn.headers.getSetCookie().find((v) => v.startsWith(COOKIE_NAME + "="))!.split(";")[0];
      assert.equal((await (await fetchLocal("/api/bootstrap", cookie)).json()).user.mode, "workos");
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("assertProductionAuthConfig throws a clear error for an invalid WorkOS APP_BASE_URL", () => {
  assert.throws(
    () =>
      assertProductionAuthConfig({
        NODE_ENV: "production",
        AUTH_PROVIDER: "workos",
        WORKOS_CLIENT_ID: "client_test",
        APP_BASE_URL: "not-a-valid-url",
        SESSION_SECRET: PROD_SECRETS.SESSION_SECRET,
      }),
    /APP_BASE_URL must be a valid URL when AUTH_PROVIDER=workos/,
  );
});

test("Google OAuth enforces signed CSRF state cookie, blocks open redirects, handles errors, and clears Gmail token on logout", async () => {
  setEnv({ NODE_ENV: "production", APP_BASE_URL: FLY_URL, ...PROD_SECRETS });
  const realFetch = globalThis.fetch;
  let tokenFetchSignalPresent = false;
  globalThis.fetch = async (input, init) => {
    const urlStr = String(input);
    if (urlStr === "https://oauth2.googleapis.com/token") {
      tokenFetchSignalPresent = init?.signal instanceof AbortSignal;
      return Response.json({
        id_token: "header.payload.sig",
        access_token: "ya29.test-gmail-token",
        expires_in: 3600,
      });
    }
    if (urlStr.startsWith("https://oauth2.googleapis.com/tokeninfo?id_token=")) {
      return Response.json({
        email: "chriss@primarycompanies.com",
        email_verified: true,
        hd: "primarycompanies.com",
        name: "Chris",
      });
    }
    return realFetch(input, init);
  };
  try {
    await withServer(async (base) => {
      const fetchLocal = (path: string, init: RequestInit = {}) =>
        realFetch(base + path, { redirect: "manual", ...init });

      // Open redirect attempt must be neutralized and state must be random (not returnTo).
      const startEvil = await fetchLocal("/auth/google?returnTo=//evil.com/phish");
      assert.equal(startEvil.status, 302);
      const authUrl = new URL(startEvil.headers.get("location")!);
      assert.equal(authUrl.origin, "https://accounts.google.com");
      const state = authUrl.searchParams.get("state")!;
      assert.ok(state.length >= 24);
      assert.equal(state.includes("evil"), false);
      const setCookie = startEvil.headers.getSetCookie()[0];
      assert.match(setCookie, /^__Host-fivenines_google_login=/);
      assert.match(setCookie, /HttpOnly/i);
      assert.match(setCookie, /Secure/i);
      assert.match(setCookie, /SameSite=Lax/i);
      const loginCookie = setCookie.split(";")[0];

      // Missing cookie, wrong state, or tampered cookie must return 400.
      assert.equal((await fetchLocal(`/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`)).status, 400);
      assert.equal(
        (await fetchLocal("/auth/google/callback?code=abc&state=wrong", { headers: { Cookie: loginCookie } })).status,
        400,
      );
      assert.equal(
        (
          await fetchLocal(`/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`, {
            headers: { Cookie: `${loginCookie}tampered` },
          })
        ).status,
        400,
      );

      // Provider error query parameter returns 400 and clears login cookie.
      const errRes = await fetchLocal("/auth/google/callback?error=access_denied", {
        headers: { Cookie: loginCookie },
      });
      assert.equal(errRes.status, 400);
      assert.match(errRes.headers.getSetCookie().join(";"), /__Host-fivenines_google_login=;/);

      // Valid callback redirects to "/" (not //evil.com/phish), sets session cookie, caches Gmail token, and uses fetch timeout.
      const okEvil = await fetchLocal(`/auth/google/callback?code=abc&state=${encodeURIComponent(state)}`, {
        headers: { Cookie: loginCookie },
      });
      assert.equal(okEvil.status, 302);
      assert.equal(okEvil.headers.get("location"), "/");
      assert.equal(tokenFetchSignalPresent, true);
      assert.match(okEvil.headers.getSetCookie().join(";"), /__Host-fivenines_google_login=;/);
      const sessionCookie = okEvil.headers
        .getSetCookie()
        .find((c) => c.startsWith(`${COOKIE_NAME}=`))!
        .split(";")[0];
      assert.equal(getStaffGmailAccessToken("chriss@primarycompanies.com"), "ya29.test-gmail-token");

      // Valid local returnTo is preserved after callback.
      const startLocal = await fetchLocal("/auth/google?returnTo=%2Floads%3Ftab%3Dopen");
      const localState = new URL(startLocal.headers.get("location")!).searchParams.get("state")!;
      const localLoginCookie = startLocal.headers.getSetCookie()[0].split(";")[0];
      const okLocal = await fetchLocal(`/auth/google/callback?code=abc&state=${encodeURIComponent(localState)}`, {
        headers: { Cookie: localLoginCookie },
      });
      assert.equal(okLocal.status, 302);
      assert.equal(okLocal.headers.get("location"), "/loads?tab=open");

      // Logout clears the session cookie and deletes the cached Gmail access token.
      setStaffGmailAccessToken("chriss@primarycompanies.com", "ya29.logout-check", 3600);
      const logoutRes = await fetchLocal("/auth/logout", {
        method: "POST",
        headers: { Cookie: sessionCookie },
      });
      assert.equal(logoutRes.status, 200);
      assert.deepEqual(await logoutRes.json(), { ok: true });
      assert.equal(getStaffGmailAccessToken("chriss@primarycompanies.com"), null);
    });
  } finally {
    globalThis.fetch = realFetch;
  }
});
