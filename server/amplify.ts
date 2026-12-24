/**
 * Rules for the version hosted on AWS Amplify, applied whatever variables are set in its console.
 * That version reads and writes the same Supabase database as the live app, and never connects to TAI or to the
 * main dashboard itself. A carrier or buy change is queued in Supabase (tai_carrier_assignments) and the poller on
 * Fly sends it to TAI. Anything else TAI owns is refused here, because there is no TAI key.
 * Set ALLOW_LIVE_TAI_WRITES=false in the console to make this version read-only again.
 * amplify-start.mjs sets OPS_HOST, so this does nothing on other hosts. Imported before anything else in index.ts.
 */
export function applyAmplifyRules(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.OPS_HOST !== "amplify") return false;
  // Sign-in is only enforced in production mode, and only that mode skips the Vite dev server.
  env.NODE_ENV = "production";
  // Supabase writes are on unless the console turns them off. With no key below, nothing here can reach TAI.
  env.ALLOW_LIVE_TAI_WRITES = env.ALLOW_LIVE_TAI_WRITES === "false" ? "false" : "true";
  // Amplify sleeps when idle and can run several copies, so the poller only ever runs on Fly.
  env.TAI_WRITEBACK_POLLER_ENABLED = "false";
  delete env.TAI_API_KEY;
  // Without its address, the dashboard gateway refuses every request.
  delete env.PFD_BASE_URL;
  return true;
}

applyAmplifyRules();
