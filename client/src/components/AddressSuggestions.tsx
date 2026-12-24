import React, { useEffect, useRef, useState } from "react";
import { X } from "lucide-react";

export interface AddressPick {
  companyName: string;
  streetAddress: string;
  city: string;
  state: string;
  zipCode: string;
  contactName: string;
  phone: string;
}

interface Suggestion extends AddressPick {
  source: "saved" | "google";
  id: string;
  label: string;
}

interface SuggestResponse {
  saved?: Suggestion[];
  google?: Suggestion[];
  googleStatus?: "ok" | "unconfigured" | "unavailable";
}

interface AddressSuggestionsProps {
  query: string;
  onPick: (address: AddressPick, source: Suggestion["source"]) => void;
  onClose: () => void;
}

function newSession(): string {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `s-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

/** Saved facilities and Google addresses for what is being typed. Google is called by the server. */
export const AddressSuggestions: React.FC<AddressSuggestionsProps> = ({ query, onPick, onClose }) => {
  const [result, setResult] = useState<SuggestResponse | null>(null);
  const [resultFor, setResultFor] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pickingId, setPickingId] = useState<string | null>(null);
  const sessionRef = useRef(newSession());
  const mountedRef = useRef(true);
  const text = query.trim();
  const textRef = useRef(text);
  textRef.current = text;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    setError(null);
    if (text.length < 3) {
      setResult(null);
      return;
    }
    const controller = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const params = new URLSearchParams({ q: text, session: sessionRef.current });
        const res = await fetch(`/api/addresses/suggest?${params}`, {
          credentials: "include",
          signal: controller.signal,
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        setResult((await res.json()) as SuggestResponse);
        setResultFor(text);
      } catch {
        if (!controller.signal.aborted) {
          setResult(null);
          setError("Address suggestions are not available. Keep typing the address.");
        }
      }
    }, 300);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [text]);

  const pick = async (item: Suggestion) => {
    if (item.source === "saved") {
      onPick(item, "saved");
      return;
    }
    const pickedFor = text;
    setPickingId(item.id);
    setError(null);
    try {
      const params = new URLSearchParams({ session: sessionRef.current });
      const res = await fetch(`/api/addresses/place/${encodeURIComponent(item.id)}?${params}`, { credentials: "include" });
      const data = (await res.json().catch(() => ({}))) as { place?: AddressPick; message?: string };
      if (!mountedRef.current || textRef.current !== pickedFor) return; // The person typed something newer.
      if (!res.ok || !data.place) {
        setError(data.message || "Could not load that address. Type it instead.");
        return;
      }
      sessionRef.current = newSession();
      onPick(data.place, "google");
    } catch {
      if (mountedRef.current) setError("Could not load that address. Type it instead.");
    } finally {
      if (mountedRef.current) setPickingId(null);
    }
  };

  const items = [...(result?.saved ?? []), ...(result?.google ?? [])];
  const note = error || (result?.googleStatus === "unavailable" ? "Google Maps did not answer. Showing saved facilities only." : null);
  if (text.length < 3 || (items.length === 0 && !note)) return null;

  return (
    <div
      className="rounded-md text-[11px]"
      style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
      onKeyDown={(e) => e.key === "Escape" && onClose()}
    >
      <div className="flex items-center justify-between px-2 pt-1" style={{ color: "var(--pf-text-muted)" }}>
        <span>Address suggestions</span>
        <button type="button" onClick={onClose} className="p-0.5" aria-label="Close address suggestions">
          <X size={12} />
        </button>
      </div>
      {note && (
        <div className="px-2 py-1" role="status" style={{ color: "var(--pf-warning)" }}>
          {note}
        </div>
      )}
      <ul className="max-h-48 overflow-y-auto pf-scroll pb-1">
        {items.map((item) => (
          <li key={`${item.source}-${item.id}`}>
            <button
              type="button"
              disabled={pickingId !== null || resultFor !== text}
              onClick={() => void pick(item)}
              className="w-full text-left px-2 py-1.5 flex items-center justify-between gap-2 hover:opacity-80"
            >
              <span className="min-w-0 truncate" title={item.label}>
                {item.label}
              </span>
              <span
                className="shrink-0 text-[10px] font-semibold"
                style={{ color: item.source === "saved" ? "var(--pf-primary)" : "var(--pf-info)" }}
              >
                {pickingId === item.id ? "Loading…" : item.source === "saved" ? "Saved" : "Google"}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
};
