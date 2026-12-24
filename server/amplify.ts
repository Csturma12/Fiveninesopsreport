/**
 * Settings that must hold when the app runs on AWS Amplify, whatever variables were or were not set in its console.
 * Imported before anything else in index.ts. Does nothing on other hosts.
 */
export function applyAmplifyDefaults(env: NodeJS.ProcessEnv = process.env): boolean {
  if (!env.AMPLIFY_DEPLOYMENT_ID?.trim()) return false;
  // Sign-in is only enforced in production mode, and only that mode skips the Vite dev server.
  env.NODE_ENV = "production";
  if (env.AMPLIFY_ENVIRONMENT_NAME?.trim() === "production") {
    // The poller is on unless told otherwise, and another host may already be running it.
    env.TAI_WRITEBACK_POLLER_ENABLED ||= "false";
  } else {
    // Test versions use the same TAI account and database as the live app, so they never write to TAI.
    env.ALLOW_LIVE_TAI_WRITES = "false";
    env.TAI_WRITEBACK_POLLER_ENABLED = "false";
  }
  return true;
}

applyAmplifyDefaults();
