import assert from "node:assert/strict";
import test from "node:test";
// Before tai-push-log: the two import each other, and this is the order the app loads them in.
import { verifyWebhookSecretIfConfigured } from "../server/tai-service";
import { applyAmplifyRules } from "../server/amplify";
import { isAuthEnforced } from "../server/auth";
import { readPfdGatewayConfig } from "../server/pfd-gateway";
import { taiApiKey } from "../server/tai-push-log";

const unsafe = {
  NODE_ENV: "development",
  AUTH_DISABLED: "true",
  ALLOW_LIVE_TAI_WRITES: "true",
  TAI_WRITEBACK_POLLER_ENABLED: "true",
  TAI_API_KEY: "test-placeholder",
  PFD_BASE_URL: "https://dashboard.example.com",
  PFD_GATEWAY_TOKEN: "x".repeat(64),
};

test("other hosts are left alone", () => {
  const env: NodeJS.ProcessEnv = { ...unsafe };
  assert.equal(applyAmplifyRules(env), false);
  assert.deepEqual(env, unsafe);
});

test("on Amplify sign-in is required and TAI and the dashboard are unreachable, whatever is set", () => {
  const env: NodeJS.ProcessEnv = { ...unsafe, OPS_HOST: "amplify" };
  assert.equal(readPfdGatewayConfig(env).ok, true);
  assert.equal(applyAmplifyRules(env), true);
  assert.equal(isAuthEnforced(env), true);
  // Supabase writes stay on so changes can be queued for the Fly poller; the key and the poller are still removed.
  assert.equal(env.ALLOW_LIVE_TAI_WRITES, "true");
  assert.equal(env.TAI_WRITEBACK_POLLER_ENABLED, "false");
  assert.equal(taiApiKey(env), "");
  assert.equal(readPfdGatewayConfig(env).ok, false);
});

test("on Amplify Supabase writes are on by default and the console can turn them off", () => {
  const unset: NodeJS.ProcessEnv = { OPS_HOST: "amplify" };
  applyAmplifyRules(unset);
  assert.equal(unset.ALLOW_LIVE_TAI_WRITES, "true");
  assert.equal(unset.TAI_WRITEBACK_POLLER_ENABLED, "false");

  const off: NodeJS.ProcessEnv = { ...unsafe, OPS_HOST: "amplify", ALLOW_LIVE_TAI_WRITES: "false" };
  applyAmplifyRules(off);
  assert.equal(off.ALLOW_LIVE_TAI_WRITES, "false");
  assert.equal(taiApiKey(off), "");
});

test("on Amplify TAI webhooks are refused without a configured secret", () => {
  const saved = { host: process.env.OPS_HOST, secret: process.env.TAI_WEBHOOK_SECRET };
  try {
    process.env.OPS_HOST = "amplify";
    delete process.env.TAI_WEBHOOK_SECRET;
    assert.equal(verifyWebhookSecretIfConfigured({}), false);
    process.env.TAI_WEBHOOK_SECRET = "webhook-test-value";
    assert.equal(verifyWebhookSecretIfConfigured({ "x-tai-webhook-secret": "wrong" }), false);
    assert.equal(verifyWebhookSecretIfConfigured({ "x-tai-webhook-secret": "webhook-test-value" }), true);
  } finally {
    for (const [key, value] of [["OPS_HOST", saved.host], ["TAI_WEBHOOK_SECRET", saved.secret]] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
