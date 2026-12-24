import React from "react";
import type { GmailFeedHealth } from "@shared/tai-webhook-schema";

/** For when the inbox itself could not be loaded. */
export const uncheckedFeed = (prev: GmailFeedHealth | null): GmailFeedHealth => ({
  status: "unknown",
  lastUpdateAt: prev?.lastUpdateAt ?? null,
  message: "Could not check the Gmail feed. This list may be out of date.",
});

/** Shown when the Gmail feed has gone quiet or cannot be checked, so an old inbox is never mistaken for a live one. */
export const GmailFeedNotice: React.FC<{ feed: GmailFeedHealth | null }> = ({ feed }) => {
  if (!feed || feed.status === "live") return null;
  const last = feed.lastUpdateAt
    ? new Date(feed.lastUpdateAt).toLocaleString([], { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
    : null;
  return (
    <div
      role="status"
      className="px-3 py-2 rounded-lg text-xs leading-snug"
      style={{ background: "var(--pf-warning-dim)", color: "var(--pf-text)", border: "1px solid var(--pf-warning)" }}
    >
      <strong>{feed.message}</strong>
      {last ? ` Last feed update: ${last}.` : ""} Check Gmail for anything urgent.
    </div>
  );
};
