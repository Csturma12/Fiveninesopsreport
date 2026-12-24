import assert from "node:assert/strict";
import test from "node:test";
import { applyAmplifyDefaults } from "../server/amplify";
import { isAuthEnforced } from "../server/auth";

const unsafe = { ALLOW_LIVE_TAI_WRITES: "true", TAI_WRITEBACK_POLLER_ENABLED: "true", AUTH_DISABLED: "true" };

test("other hosts are left alone", () => {
  const env: NodeJS.ProcessEnv = { ...unsafe };
  assert.equal(applyAmplifyDefaults(env), false);
  assert.deepEqual(env, unsafe);
});

test("an Amplify test version requires sign-in and never writes to TAI, whatever is set", () => {
  for (const name of ["preview", "staging", undefined]) {
    const env: NodeJS.ProcessEnv = { ...unsafe, NODE_ENV: "development", AMPLIFY_DEPLOYMENT_ID: "d1", AMPLIFY_ENVIRONMENT_NAME: name };
    applyAmplifyDefaults(env);
    assert.equal(isAuthEnforced(env), true);
    assert.equal(env.ALLOW_LIVE_TAI_WRITES, "false");
    assert.equal(env.TAI_WRITEBACK_POLLER_ENABLED, "false");
  }
});

test("Amplify production requires sign-in and keeps the poller off unless it is turned on", () => {
  const env: NodeJS.ProcessEnv = { AMPLIFY_DEPLOYMENT_ID: "d1", AMPLIFY_ENVIRONMENT_NAME: "production" };
  applyAmplifyDefaults(env);
  assert.equal(isAuthEnforced(env), true);
  assert.equal(env.TAI_WRITEBACK_POLLER_ENABLED, "false");
  const on: NodeJS.ProcessEnv = { ...env, TAI_WRITEBACK_POLLER_ENABLED: "true" };
  applyAmplifyDefaults(on);
  assert.equal(on.TAI_WRITEBACK_POLLER_ENABLED, "true");
});
