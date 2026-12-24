import type { SupabaseClient } from "@supabase/supabase-js";
import type { GmailFeedHealth } from "../shared/tai-webhook-schema";

/**
 * Reads the mail that Gmail Pub/Sub already delivers. The `gmail-push-ingest` Supabase function writes
 * `public.comms_items` and keeps its cursor in `gbots.gmail_sync_state`; this app only reads both.
 * Do not start a second Gmail watch here: Gmail keeps one per mailbox, so it could disable the first.
 */

export interface CommsFeedRow {
  external_id: string;
  thread_url: string | null;
  received_at: string | null;
  from_name: string | null;
  from_address: string | null;
  subject: string | null;
  /** Preview text only; the feed never stores message bodies. */
  summary: string | null;
  category: string | null;
  priority: string | null;
  shipment_refs: string[] | null;
  shipments: { shipment_id: string | number | null; customer_name: string | null } | null;
}

export interface GmailSyncStateRow {
  updated_at: string | null;
  watch_expiration: string | null;
}

/** The cursor moves on any mailbox change, so hours without one means mail has probably stopped. */
export const FEED_STALL_MS = 3 * 60 * 60 * 1000;
const FEED_COLUMNS =
  "external_id,thread_url,received_at,from_name,from_address,subject,summary,category,priority,shipment_refs,shipments(shipment_id,customer_name)";

/** Gmail shows one thread id as decimal (`thread-f:188…`) or hex (`1a29…`). Return hex for both. */
export function normalizeGmailThreadId(raw: string | null | undefined): string {
  const id = String(raw || "").trim().replace(/^#?(?:thread|msg)-f:/i, "");
  if (/^\d{18,20}$/.test(id)) return BigInt(id).toString(16);
  return /^[0-9a-f]{15,17}$/i.test(id) ? id.toLowerCase() : id;
}

export function gmailThreadIdFromUrl(url: string | null | undefined): string {
  const match = String(url || "").match(/#[^/]+\/([^/?]+)$/);
  return match ? normalizeGmailThreadId(match[1]) : "";
}

export function evaluateFeedHealth(state: GmailSyncStateRow | null, now = Date.now()): GmailFeedHealth {
  const updated = Date.parse(state?.updated_at || "");
  if (!Number.isFinite(updated)) {
    return { status: "unknown", lastUpdateAt: null, message: "Gmail feed status is not available." };
  }
  const lastUpdateAt = new Date(updated).toISOString();
  const expires = Date.parse(state?.watch_expiration || "");
  if (Number.isFinite(expires) && expires <= now) {
    return { status: "stalled", lastUpdateAt, message: "The Gmail connection has expired. New mail may be missing." };
  }
  if (now - updated > FEED_STALL_MS) {
    return { status: "stalled", lastUpdateAt, message: "Gmail has stopped updating. New mail may be missing." };
  }
  return { status: "live", lastUpdateAt, message: "Gmail feed is live." };
}

/** `rows` is null when the read failed, so callers can keep the mail they already have. */
export async function fetchCommsFeed(
  sb: SupabaseClient,
  limit = 100,
): Promise<{ rows: CommsFeedRow[] | null; health: GmailFeedHealth }> {
  const [mail, state] = await Promise.all([
    sb
      .from("comms_items")
      .select(FEED_COLUMNS)
      .eq("source", "gmail")
      .order("received_at", { ascending: false })
      .limit(limit),
    sb
      .schema("gbots")
      .from("gmail_sync_state")
      .select("updated_at,watch_expiration")
      .order("updated_at", { ascending: false })
      .limit(1),
  ]);
  if (mail.error) console.warn("[comms-feed] Could not read comms_items:", mail.error.message);
  if (state.error) console.warn("[comms-feed] Could not read gmail_sync_state:", state.error.message);
  return {
    rows: mail.error ? null : ((mail.data || []) as unknown as CommsFeedRow[]),
    health: evaluateFeedHealth(state.error ? null : ((state.data?.[0] as GmailSyncStateRow | undefined) ?? null)),
  };
}
