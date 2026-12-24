/**
 * Rules for the version hosted on AWS Amplify, applied whatever variables are set in its console.
 * That version reads the same database as the live app, so it never connects to TAI or to the main dashboard.
 * amplify-start.mjs sets OPS_HOST, so this does nothing on other hosts. Imported before anything else in index.ts.
 */
export function applyAmplifyRules(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OPS_HOST !== "amplify") return false;
  // Sign-in is only enforced in production mode, and only that mode skips the Vite dev server.
  env.NODE_ENV = "production";
  env.ALLOW_LIVE_TAI_WRITES = "false";
  env.TAI_WRITEBACK_POLLER_ENABLED = "false";
  delete env.TAI_API_KEY;
  // Without its address, the dashboard gateway refuses every request.
  delete env.PFD_BASE_URL;
  return true;
}

applyAmplifyRules();
