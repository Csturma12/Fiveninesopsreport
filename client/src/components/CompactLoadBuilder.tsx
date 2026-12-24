import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  TAI_CREATE_PACKAGING_TYPES,
  TAI_CREATE_TRAILER_TYPES,
} from "@shared/tai-booking-enums";
import {
  QUICK_ACCESSORIALS,
  TAI_ACCESSORIAL_COUNT,
  searchTaiAccessorials,
  type AccessorialScope,
  type TaiAccessorialCatalogItem,
} from "@shared/accessorial-options";
import { validateStateZipMatch } from "@shared/us-zip-ranges";
import {
  buildTaiShipmentRequest,
  loadEntryTotals,
  validateTaiLoadEntry,
  type LoadEntry,
  type LoadEntryStop,
} from "@shared/load-entry";
import type { CarrierOption, CustomerOption, SavedFacility } from "@shared/tai-webhook-schema";
import { lookupZipCityState } from "../lib/zip-lookup";
import { AddressSuggestions } from "./AddressSuggestions";
import { AlertTriangle, BookmarkPlus, ChevronDown, ChevronRight, FileText, MoreHorizontal, Plus, Rocket, Sparkles, X } from "lucide-react";

interface CompactLoadBuilderProps {
  compact?: boolean; // true inside the 420px Gmail Panel -> ultra-short zero-bloat layout!
  entry: LoadEntry;
  onChange: (next: LoadEntry) => void;
  facilities: SavedFacility[];
  customers: CustomerOption[];
  carriers: CarrierOption[];
  onBooked: (createdIds: string[], msg: string) => void;
  onToast: (msg: string, kind?: "ok" | "error") => void;
  onExtractSampleTender?: () => void;
  onFacilitySaved?: () => Promise<void> | void;
  onOpenBolGenerator?: () => void;
  onOpenQuoteBuilder?: () => void;
  externalCreateSignal?: number;
}

const INSTRUCTION_CHIPS = [
  "4ft Tarps Required",
  "8ft Tarps Required",
  "Call 1 hr Prior",
  "MacroPoint Tracking",
  "Driver Assist",
  "No Touch Freight",
];

const COMMON_TRAILERS = [
  "48 ft Flatbed | Tarp",
  "48 ft Flatbed",
  "53 ft Flatbed | Tarp",
  "53 ft Flatbed",
  "53 ft Van | Dry",
  "48 ft Step Deck",
  "53 ft Step Deck",
  "53 ft Reefer",
  "40 ft HotShot",
  "Sprinter Van | Dry",
  "48 ft Conestoga / Curtain Side",
  "Power Only",
];

const FREIGHT_CLASSES = [
  "No Class",
  "50",
  "55",
  "60",
  "65",
  "70",
  "77.5",
  "85",
  "92.5",
  "100",
  "110",
  "125",
  "150",
  "175",
  "200",
  "250",
  "300",
  "400",
  "500",
];

interface FacilitySearchCandidate {
  id: string;
  companyName: string;
  streetAddress: string;
  city: string;
  state: string;
  zipCode: string;
  phone: string;
  source: string;
  mapsUrl: string;
}

interface StopMapsPanelState {
  openStopIdx: number | null;
  loading: boolean;
  error: string | null;
  query: string;
  candidates: FacilitySearchCandidate[];
}

interface TaiPreviewModalContext {
  previewToken: string;
  customerId: number | string | null;
  carrierMasterId: number | string | null;
}

interface DuplicateBookingWarning {
  duplicateOf: string;
  matchedOn: string;
  message: string;
}

export const CompactLoadBuilder: React.FC<CompactLoadBuilderProps> = ({
  compact = false,
  entry,
  onChange,
  facilities,
  customers,
  carriers,
  onBooked,
  onToast,
  onExtractSampleTender,
  onFacilitySaved,
  onOpenBolGenerator,
  onOpenQuoteBuilder,
  externalCreateSignal = 0,
}) => {
  const [expandedStopIdx, setExpandedStopIdx] = useState<number | null>(null);
  const [savingStopIdx, setSavingStopIdx] = useState<number | null>(null);
  const [mapsPanel, setMapsPanel] = useState<StopMapsPanelState>({
    openStopIdx: null,
    loading: false,
    error: null,
    query: "",
    candidates: [],
  });
  const mapsSearchSeqRef = useRef(0);
  const [suggestStopIdx, setSuggestStopIdx] = useState<number | null>(null);
  // Address lookups finish later, so they must apply to the entry as it is then, not as it was when they started.
  const entryRef = useRef(entry);
  entryRef.current = entry;
  const previewSeqRef = useRef(0);
  const [showItemDims, setShowItemDims] = useState<boolean>(false);
  const [showAccessorialPicker, setShowAccessorialPicker] = useState<boolean>(false);
  const [accQuery, setAccQuery] = useState<string>("");
  const [showExtras, setShowExtras] = useState<boolean>(false);
  const [showMoreMenu, setShowMoreMenu] = useState<boolean>(false);
  const [showJsonPreview, setShowJsonPreview] = useState<boolean>(false);
  const [showConfirmModal, setShowConfirmModal] = useState<boolean>(false);
  const [previewLoading, setPreviewLoading] = useState<boolean>(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewCtx, setPreviewCtx] = useState<TaiPreviewModalContext | null>(null);
  const [duplicateWarning, setDuplicateWarning] = useState<DuplicateBookingWarning | null>(null);
  const [bookingAlert, setBookingAlert] = useState<string | null>(null);
  const [duplicateCount, setDuplicateCount] = useState<number>(1);
  const [submitting, setSubmitting] = useState<boolean>(false);

  useEffect(() => {
    if (!showConfirmModal) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !submitting) {
        previewSeqRef.current += 1;
        setShowConfirmModal(false);
        setDuplicateWarning(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [showConfirmModal, submitting]);

  const issues = useMemo(() => validateTaiLoadEntry(entry), [entry]);
  const totals = useMemo(() => loadEntryTotals(entry), [entry]);
  const taiRequestPreview = useMemo(() => buildTaiShipmentRequest(entry), [entry]);
  const filteredTaiAccessorials = useMemo(() => searchTaiAccessorials(accQuery, 80), [accQuery]);

  const updateStop = (idx: number, patch: Partial<LoadEntryStop>) => {
    const current = entryRef.current;
    const nextStops = current.stops.map((s, i) => (i === idx ? { ...s, ...patch } : s));
    onChange({ ...current, stops: nextStops });
  };

  const handleZipChange = (idx: number, zipVal: string) => {
    const hit = lookupZipCityState(zipVal);
    const trimmed = zipVal.trim();
    const zip5Match = trimmed.match(/^(\d{5})/);
    const savedHit = zip5Match
      ? facilities.find((f) => String(f.zipCode || "").trim().slice(0, 5) === zip5Match[1])
      : undefined;
    const currentStop = entry.stops[idx];
    const currentState = String(currentStop.state || "").trim().toUpperCase();
    if (
      savedHit &&
      !String(currentStop.companyName || "").trim() &&
      (!currentState || String(savedHit.state || "").trim().toUpperCase() === currentState)
    ) {
      updateStop(idx, {
        zipCode: zipVal,
        companyName: savedHit.companyName,
        streetAddress: savedHit.streetAddress,
        city: hit?.city ?? savedHit.city,
        state: hit?.state ?? savedHit.state,
        contactName: savedHit.contactName,
        phone: savedHit.phone,
        savedFacilityMatched: true,
      });
      return;
    }
    updateStop(idx, {
      zipCode: zipVal,
      ...(hit ? { city: hit.city, state: hit.state } : {}),
    });
  };

  const runFacilitySearch = async (idx: number, customQuery?: string) => {
    const st = entry.stops[idx];
    if (!st) return;
    const seq = ++mapsSearchSeqRef.current;
    const defaultQuery = [st.companyName, st.city, st.state].filter(Boolean).join(" ").trim();
    const activeQuery = customQuery !== undefined ? customQuery.trim() : defaultQuery;

    setMapsPanel((prev) => ({
      openStopIdx: idx,
      loading: true,
      error: null,
      query: customQuery !== undefined ? customQuery : defaultQuery,
      candidates: prev.openStopIdx === idx ? prev.candidates : [],
    }));

    const params = new URLSearchParams();
    if (customQuery !== undefined) {
      if (activeQuery) {
        params.set("q", activeQuery);
        params.set("query", activeQuery);
      }
    } else {
      if (st.companyName.trim()) params.set("companyName", st.companyName.trim());
      if (st.streetAddress.trim()) params.set("streetAddress", st.streetAddress.trim());
      if (st.city.trim()) params.set("city", st.city.trim());
      if (st.state.trim()) params.set("state", st.state.trim());
      if (st.zipCode.trim()) params.set("zipCode", st.zipCode.trim());
    }

    try {
      const res = await fetch(`/api/facilities/search?${params.toString()}`, {
        credentials: "include",
      });
      const data = (await res.json()) as {
        ok?: boolean;
        message?: string;
        candidates?: FacilitySearchCandidate[];
      };
      if (seq !== mapsSearchSeqRef.current) return;
      if (!res.ok || data.ok === false) {
        setMapsPanel((prev) => ({
          ...prev,
          loading: false,
          error: data.message || "Facility & Google Maps lookup failed.",
          candidates: [],
        }));
        return;
      }
      setMapsPanel((prev) => ({
        ...prev,
        loading: false,
        error: null,
        candidates: Array.isArray(data.candidates) ? data.candidates : [],
      }));
    } catch {
      if (seq !== mapsSearchSeqRef.current) return;
      setMapsPanel((prev) => ({
        ...prev,
        loading: false,
        error: "Network error searching Google Maps & TAI facilities.",
        candidates: [],
      }));
    }
  };

  const applyMapsCandidate = (idx: number, cand: FacilitySearchCandidate) => {
    updateStop(idx, {
      companyName: cand.companyName,
      streetAddress: cand.streetAddress,
      city: cand.city,
      state: cand.state,
      zipCode: cand.zipCode,
      phone: cand.phone || "",
      savedFacilityMatched: true,
    });
    setMapsPanel((prev) => ({ ...prev, openStopIdx: null }));
    onToast(`Applied ${cand.companyName} (${cand.city}, ${cand.state} ${cand.zipCode})`);
  };

  const applySavedFacility = (stopIdx: number, facId: string) => {
    const f = facilities.find((x) => x.id === facId);
    if (!f) return;
    updateStop(stopIdx, {
      companyName: f.companyName,
      streetAddress: f.streetAddress,
      city: f.city,
      state: f.state,
      zipCode: f.zipCode,
      contactName: f.contactName,
      phone: f.phone,
      savedFacilityMatched: true,
    });
    onToast(`Matched saved TAI location: ${f.companyName} (${f.zipCode})`);
  };

  const addStop = (kind: "Pick" | "Drop") => {
    const blank: LoadEntryStop = {
      stopType: kind,
      companyName: "",
      streetAddress: "",
      city: "",
      state: "",
      zipCode: "",
      country: "USA",
      contactName: "",
      phone: "",
      instructions: "",
      readyDate: entry.stops[entry.stops.length - 1]?.readyDate || new Date().toISOString().slice(0, 10),
      timeOpen: "08:00",
      timeClose: "15:00",
      appointmentRequired: false,
    };
    const next = [...entry.stops];
    if (kind === "Pick") {
      next.splice(next.length - 1, 0, blank);
    } else {
      next[next.length - 1] = { ...next[next.length - 1], stopType: "Drop" };
      next.push({ ...blank, stopType: "Last Drop" });
    }
    setSuggestStopIdx(null);
    onChange({ ...entry, stops: next });
  };

  const removeStop = (idx: number) => {
    if (entry.stops.length <= 2) return;
    setSuggestStopIdx(null);
    const next = entry.stops.filter((_, i) => i !== idx);
    next[0] = { ...next[0], stopType: "First Pickup" };
    next[next.length - 1] = { ...next[next.length - 1], stopType: "Last Drop" };
    if (mapsPanel.openStopIdx === idx) {
      setMapsPanel((prev) => ({ ...prev, openStopIdx: null }));
    }
    onChange({ ...entry, stops: next });
  };

  const updateItem = (idx: number, patch: Partial<LoadEntry["items"][number]>) => {
    const nextItems = entry.items.map((it, i) => (i === idx ? { ...it, ...patch } : it));
    onChange({ ...entry, items: nextItems });
  };

  const addItem = () => {
    onChange({
      ...entry,
      items: [
        ...entry.items,
        {
          description: "",
          packagingType: "Pallet",
          handlingQuantity: 1,
          piecesTotal: 1,
          weightTotal: 0,
          hazardousMaterial: Boolean(entry.items[0]?.hazardousMaterial),
          freightClass: "No Class",
          referenceNumber: "",
        },
      ],
    });
  };

  const removeItem = (idx: number) => {
    if (entry.items.length <= 1) return;
    onChange({ ...entry, items: entry.items.filter((_, i) => i !== idx) });
  };

  const toggleAccessorial = (scope: AccessorialScope, name: string) => {
    const exists = entry.accessorials.some((a) => a.scope === scope && a.name === name);
    const nextAcc = exists
      ? entry.accessorials.filter((a) => !(a.scope === scope && a.name === name))
      : [...entry.accessorials, { scope, code: "CUSTOM", name, sell: 0, buy: 0 }];
    onChange({ ...entry, accessorials: nextAcc });
  };

  const isCatalogAccessorialSelected = (item: TaiAccessorialCatalogItem) =>
    entry.accessorials.some(
      (a) =>
        (a.code && a.code !== "CUSTOM" && a.code === item.code) ||
        (a.scope === item.scope && a.name === item.name),
    );

  const toggleCatalogAccessorial = (item: TaiAccessorialCatalogItem) => {
    const exists = isCatalogAccessorialSelected(item);
    const nextAcc = exists
      ? entry.accessorials.filter(
          (a) =>
            !(
              (a.code && a.code !== "CUSTOM" && a.code === item.code) ||
              (a.scope === item.scope && a.name === item.name)
            ),
        )
      : [...entry.accessorials, { scope: item.scope, code: item.code, name: item.name, sell: 0, buy: 0 }];
    onChange({ ...entry, accessorials: nextAcc });
  };

  const updateAccessorialPrice = (idx: number, patch: { sell?: number; buy?: number }) => {
    const nextAcc = entry.accessorials.map((a, i) => (i === idx ? { ...a, ...patch } : a));
    onChange({ ...entry, accessorials: nextAcc });
  };

  const removeAccessorial = (idx: number) => {
    onChange({ ...entry, accessorials: entry.accessorials.filter((_, i) => i !== idx) });
  };

  const saveStopToAddressBook = async (idx: number) => {
    const st = entry.stops[idx];
    if (!st || !st.companyName.trim() || !st.city.trim() || !st.state.trim() || !st.zipCode.trim()) {
      onToast("Enter stop company, city, state, and 5-digit ZIP before saving to Address Book.", "error");
      return;
    }
    setSavingStopIdx(idx);
    try {
      const res = await fetch("/api/facilities/save", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          companyName: st.companyName.trim(),
          streetAddress: st.streetAddress.trim(),
          city: st.city.trim(),
          state: st.state.trim().toUpperCase(),
          zipCode: st.zipCode.trim(),
          contactName: st.contactName.trim(),
          phone: st.phone.trim(),
          customerName: entry.customer.name.trim(),
          customerOrganizationId: entry.customer.taiOrganizationId || undefined,
          taiOrganizationId: entry.customer.taiOrganizationId || undefined,
        }),
      });
      const out = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string };
      if (!res.ok || out.ok === false) {
        onToast(out.message || "Could not save stop to Address Book.", "error");
        return;
      }
      updateStop(idx, { savedFacilityMatched: true });
      await onFacilitySaved?.();
      onToast(out.message || `Saved ${st.companyName} (${st.city}, ${st.state}) to Address Book!`);
    } catch {
      onToast("Network error saving stop to Address Book.", "error");
    } finally {
      setSavingStopIdx(null);
    }
  };

  const fetchTaiPreview = async (targetEntry: LoadEntry) => {
    const seq = ++previewSeqRef.current;
    setPreviewLoading(true);
    setPreviewError(null);
    try {
      const res = await fetch("/api/loads/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ entry: { ...targetEntry, sendToTai: true } }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        message?: string;
        previewToken?: string;
        context?: {
          customerId?: number | string | null;
          carrierMasterId?: number | string | null;
        };
      };
      if (seq !== previewSeqRef.current) return;
      if (!res.ok || data.ok === false) {
        setPreviewCtx({
          previewToken: "",
          customerId: targetEntry.customer.taiOrganizationId || null,
          carrierMasterId: null,
        });
        setPreviewError(data.message || `Preview failed (HTTP ${res.status})`);
        return;
      }
      setPreviewCtx({
        previewToken: String(data.previewToken || ""),
        customerId: data.context?.customerId ?? (targetEntry.customer.taiOrganizationId || null),
        carrierMasterId: data.context?.carrierMasterId ?? null,
      });
    } catch {
      if (seq !== previewSeqRef.current) return;
      setPreviewCtx({
        previewToken: "",
        customerId: targetEntry.customer.taiOrganizationId || null,
        carrierMasterId: null,
      });
      setPreviewError("Network error while generating TAI booking preview.");
    } finally {
      if (seq === previewSeqRef.current) {
        setPreviewLoading(false);
      }
    }
  };

  const requestTaiBookingConfirm = () => {
    if (issues.length > 0) {
      onToast(`Complete required TAI field: ${issues[0].message}`, "error");
      return;
    }
    setDuplicateWarning(null);
    setBookingAlert(null);
    setPreviewError(null);
    setShowConfirmModal(true);
    void fetchTaiPreview(entry);
  };

  useEffect(() => {
    if (externalCreateSignal > 0) {
      requestTaiBookingConfirm();
    }
  }, [externalCreateSignal]);

  const executeTaiBooking = async (confirmDuplicate = false) => {
    setSubmitting(true);
    setBookingAlert(null);
    try {
      const res = await fetch("/api/loads/book", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({
          entry: { ...entry, sendToTai: true },
          previewToken: previewCtx?.previewToken || undefined,
          duplicateCount,
          confirmDuplicate,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        shipmentId?: string;
        createdIds?: string[];
        message?: string;
        requiresDuplicateConfirmation?: boolean;
        requiresPreviewRefresh?: boolean;
        needsHumanReconciliation?: boolean;
        duplicateOf?: string | { id?: string; po?: string; customer?: string };
        matchedOn?: string;
      };

      if (res.status === 409 && data.requiresDuplicateConfirmation) {
        const dupRef =
          typeof data.duplicateOf === "string"
            ? data.duplicateOf
            : data.duplicateOf?.id
            ? `#${data.duplicateOf.id}${data.duplicateOf.po ? ` (PO ${data.duplicateOf.po})` : ""}`
            : "Existing Shipment";
        setDuplicateWarning({
          duplicateOf: dupRef,
          matchedOn: String(data.matchedOn || "customer + PO / lane-date"),
          message:
            data.message ||
            `Matching shipment (${dupRef}) already exists in TAI (${data.matchedOn || "duplicate check"}).`,
        });
        return;
      }

      if (res.status === 409 && data.requiresPreviewRefresh) {
        await fetchTaiPreview(entry);
        setBookingAlert(
          data.message || "Draft changed since preview — refreshed preview token. Please review and confirm.",
        );
        return;
      }

      if (data.needsHumanReconciliation || res.status === 502) {
        setBookingAlert(
          data.message ||
            "TAI returned an ambiguous or unverified response — halted without blind retry. Reconcile in TAI before re-booking.",
        );
        return;
      }

      if (!res.ok || !data.ok) {
        const errMsg = data.message || "TAI validation blocked booking";
        setBookingAlert(errMsg);
        onToast(errMsg, "error");
      } else {
        const ids =
          Array.isArray(data.createdIds) && data.createdIds.length > 0
            ? data.createdIds
            : data.shipmentId
            ? [String(data.shipmentId)]
            : [];
        setShowConfirmModal(false);
        setDuplicateWarning(null);
        setBookingAlert(null);
        onBooked(ids, data.message || `Created load #${ids.join(", #")} in TAI`);
      }
    } catch (err) {
      const errMsg = `Network error while booking load in TAI: ${err instanceof Error ? err.message : String(err)}`;
      setBookingAlert(errMsg);
      onToast(errMsg, "error");
    } finally {
      setSubmitting(false);
    }
  };

  const trailerChoices = Array.from(new Set([...COMMON_TRAILERS, ...TAI_CREATE_TRAILER_TYPES]));
  const matchedCustomer = customers.find(
    (c) => c.name.trim().toLowerCase() === entry.customer.name.trim().toLowerCase(),
  );

  return (
    <div className={compact ? "space-y-2.5" : "space-y-3.5"}>
      {/* 1. ULTRA-COMPACT TOP STATUS + EXTRACT BAR */}
      <div
        className="px-3 py-2 rounded-lg flex items-center justify-between gap-2 text-xs"
        style={{
          background: issues.length === 0 ? "var(--pf-primary-dim)" : "var(--pf-danger-dim)",
          color: issues.length === 0 ? "var(--pf-primary)" : "var(--pf-danger)",
          border: `1px solid ${issues.length === 0 ? "rgba(62,191,130,0.35)" : "rgba(226,75,74,0.4)"}`,
        }}
      >
        <div className="truncate font-semibold">
          {issues.length === 0
            ? `✓ TAI Ready · ${entry.stops.length} Stops · ${totals.totalPieces} pcs · ${totals.totalWeight.toLocaleString()} lbs`
            : `⚠ ${issues[0].message}${issues.length > 1 ? ` (+${issues.length - 1} more)` : ""}`}
        </div>
        {onExtractSampleTender && (
          <button
            type="button"
            onClick={onExtractSampleTender}
            className="shrink-0 inline-flex items-center gap-1 px-2 py-0.5 rounded font-medium"
            style={{ background: "var(--pf-surface)", color: "var(--pf-text)", border: "1px solid var(--pf-border)" }}
          >
            <Sparkles size={11} /> Auto-Fill
          </button>
        )}
      </div>

      {/* 2. CUSTOMER (OPTIONAL TAI LINK) + CONTACT / EMAIL + PO / BOL */}
      <div
        className="p-3 rounded-xl space-y-2"
        style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
      >
        <div className="flex items-center justify-between">
          <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em]" style={{ color: "var(--pf-text-muted)" }}>
            CUSTOMER
          </span>
          <button
            type="button"
            disabled={!entry.customer.taiOrganizationId && !matchedCustomer?.taiOrgId}
            onClick={() =>
              onChange({
                ...entry,
                customer: {
                  ...entry.customer,
                  taiOrganizationId: entry.customer.taiOrganizationId ? "" : matchedCustomer?.taiOrgId || "",
                },
              })
            }
            className="font-mono text-[10px] px-1.5 py-0.5 rounded disabled:opacity-80"
            style={{
              background: entry.customer.taiOrganizationId ? "var(--pf-primary-dim)" : "var(--pf-surface-raised)",
              color: entry.customer.taiOrganizationId ? "var(--pf-primary)" : "var(--pf-text-muted)",
            }}
            title={
              entry.customer.taiOrganizationId
                ? "Click to unlink TAI Organization ID"
                : matchedCustomer?.taiOrgId
                ? `Click to link ${matchedCustomer.name} (TAI Org #${matchedCustomer.taiOrgId})`
                : "No TAI Org ID match — unlinked customers still register in TAI"
            }
          >
            {entry.customer.taiOrganizationId ? `TAI Org #${entry.customer.taiOrganizationId}` : "Unlinked OK"}
          </button>
        </div>

        <div className="grid grid-cols-12 gap-2 items-end">
          <div className={compact ? "col-span-7" : "col-span-6"}>
            <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
              Company
            </label>
            <input
              list="pf-customer-list"
              value={entry.customer.name}
              onChange={(e) => {
                const val = e.target.value;
                const match = customers.find((c) => c.name.trim().toLowerCase() === val.trim().toLowerCase());
                onChange({
                  ...entry,
                  customer: {
                    ...entry.customer,
                    name: val,
                    taiOrganizationId: match ? match.taiOrgId : "",
                  },
                });
              }}
              placeholder="Customer company name"
              className="pf-input font-medium"
            />
            <datalist id="pf-customer-list">
              {customers.map((c) => (
                <option key={c.name} value={c.name} />
              ))}
            </datalist>
          </div>

          <div className={compact ? "col-span-5" : "col-span-3"}>
            <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
              Customer PO #
            </label>
            <input
              value={entry.references.customerPO}
              onChange={(e) =>
                onChange({
                  ...entry,
                  references: { ...entry.references, customerPO: e.target.value, bolNumber: entry.references.bolNumber || e.target.value },
                })
              }
              placeholder="PO #"
              className="pf-input font-mono"
            />
          </div>

          {!compact && (
            <div className="col-span-3">
              <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
                BOL / Ref #
              </label>
              <input
                value={entry.references.bolNumber}
                onChange={(e) => onChange({ ...entry, references: { ...entry.references, bolNumber: e.target.value } })}
                placeholder="BOL #"
                className="pf-input font-mono"
              />
            </div>
          )}
        </div>

        <div className="grid grid-cols-12 gap-2">
          <div className="col-span-5">
            <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
              Contact
            </label>
            <input
              value={entry.customer.contactName || ""}
              onChange={(e) =>
                onChange({ ...entry, customer: { ...entry.customer, contactName: e.target.value } })
              }
              placeholder="Contact name"
              className="pf-input"
            />
          </div>
          <div className="col-span-7">
            <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
              Email
            </label>
            <input
              type="email"
              value={entry.customer.email || ""}
              onChange={(e) =>
                onChange({ ...entry, customer: { ...entry.customer, email: e.target.value } })
              }
              placeholder="shipping@customer.com"
              className="pf-input"
            />
          </div>
        </div>
      </div>

      {/* 3. COMPACT STOPS & REQUIRED ZIPS (2-line inline rows — NO scroll wall!) */}
      <div
        className="p-2.5 rounded-lg space-y-2"
        style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
      >
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--pf-text-muted)" }}>
            Stops ({entry.stops.length}) · ZIP Required
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={() => addStop("Pick")}
              className="px-2 py-0.5 rounded text-[11px] font-medium"
              style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
            >
              + Pick
            </button>
            <button
              type="button"
              onClick={() => addStop("Drop")}
              className="px-2 py-0.5 rounded text-[11px] font-medium"
              style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
            >
              + Drop
            </button>
          </div>
        </div>

        <div className="space-y-1.5">
          {entry.stops.map((st, idx) => {
            const isPick = st.stopType.toLowerCase().includes("pick");
            const badgeText = idx === 0 ? "PU1" : idx === entry.stops.length - 1 ? "DEL" : isPick ? `PU${idx + 1}` : `DP${idx + 1}`;
            const isExpanded = expandedStopIdx === idx;
            const isMapsOpen = mapsPanel.openStopIdx === idx;
            const zipInvalid = !/^\d{5}(-\d{4})?$/.test(String(st.zipCode || "").trim());
            const zipStateCheck = validateStateZipMatch(st.state, st.zipCode);
            const streetSuspicious = st.streetAddress.trim().length > 0 && st.streetAddress.trim().length <= 3;
            const hasStopWarning = !zipStateCheck.valid || streetSuspicious;
            const warningMessages: string[] = [];
            if (!zipStateCheck.valid) {
              warningMessages.push(
                zipStateCheck.message || `ZIP ${st.zipCode} does not match ${st.state.toUpperCase()}`,
              );
            }
            if (streetSuspicious) {
              warningMessages.push(`Street "${st.streetAddress.trim()}" looks incomplete`);
            }

            return (
              <div
                key={idx}
                className="p-2 rounded-md space-y-1.5"
                style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
              >
                {/* Row 1: Badge + Company + ZIP* + Maps + ... */}
                <div className="flex items-center gap-1.5">
                  <span
                    className="px-1.5 py-0.5 rounded font-mono text-[10px] font-bold shrink-0"
                    style={{
                      background: isPick ? "var(--pf-info-dim)" : "var(--pf-primary-dim)",
                      color: isPick ? "var(--pf-info)" : "var(--pf-primary)",
                    }}
                  >
                    {badgeText}
                  </span>
                  <input
                    value={st.companyName}
                    onChange={(e) => {
                      updateStop(idx, { companyName: e.target.value });
                      setSuggestStopIdx(idx);
                    }}
                    onKeyDown={(e) => e.key === "Escape" && setSuggestStopIdx(null)}
                    autoComplete="off"
                    placeholder="Facility / Company or address *"
                    className={`pf-input flex-1 min-w-0 ${!st.companyName.trim() ? "pf-input-missing" : ""}`}
                  />
                  <input
                    value={st.zipCode}
                    onChange={(e) => handleZipChange(idx, e.target.value)}
                    placeholder="ZIP *"
                    maxLength={10}
                    className={`pf-input font-mono font-semibold !w-[64px] shrink-0 ${
                      zipInvalid || !zipStateCheck.valid ? "pf-input-missing" : ""
                    }`}
                    title="5-digit ZIP (auto-fills City & State)"
                  />
                  <button
                    type="button"
                    onClick={() => {
                      if (isMapsOpen) {
                        setMapsPanel((prev) => ({ ...prev, openStopIdx: null }));
                      } else {
                        runFacilitySearch(idx);
                      }
                    }}
                    className="px-1.5 py-1 rounded text-[11px] font-medium shrink-0 whitespace-nowrap"
                    style={{
                      background: isMapsOpen ? "var(--pf-info-dim)" : "var(--pf-surface)",
                      color: isMapsOpen ? "var(--pf-info)" : "var(--pf-text)",
                      border: `1px solid ${isMapsOpen ? "var(--pf-info)" : "var(--pf-border)"}`,
                    }}
                    title="Search Google Maps & TAI Verified Facilities"
                  >
                    📍 Maps
                  </button>
                  {/* Save to Address Book Button (POST /api/facilities/save) */}
                  <button
                    type="button"
                    disabled={savingStopIdx === idx}
                    onClick={() => void saveStopToAddressBook(idx)}
                    className="px-1.5 py-1 rounded text-[11px] font-medium shrink-0 inline-flex items-center gap-0.5"
                    style={{
                      background: st.savedFacilityMatched ? "var(--pf-primary-dim)" : "var(--pf-surface)",
                      color: st.savedFacilityMatched ? "var(--pf-primary)" : "var(--pf-text-muted)",
                      border: "1px solid var(--pf-border)",
                    }}
                    title="Save stop facility to Address Book"
                  >
                    <BookmarkPlus size={12} />
                    {!compact && <span>{savingStopIdx === idx ? "…" : "Save"}</span>}
                  </button>
                  <button
                    type="button"
                    onClick={() => setExpandedStopIdx(isExpanded ? null : idx)}
                    className="p-1 rounded shrink-0"
                    style={{ color: "var(--pf-text-muted)" }}
                    title="Saved location, street address & contact"
                  >
                    <MoreHorizontal size={13} />
                  </button>
                  {entry.stops.length > 2 && (
                    <button
                      type="button"
                      onClick={() => removeStop(idx)}
                      className="p-0.5 rounded shrink-0"
                      style={{ color: "var(--pf-danger)" }}
                      title="Remove stop"
                    >
                      <X size={13} />
                    </button>
                  )}
                </div>

                {suggestStopIdx === idx && (
                  <AddressSuggestions
                    query={st.companyName}
                    onClose={() => setSuggestStopIdx(null)}
                    onPick={(a, source) => {
                      updateStop(idx, {
                        companyName: a.companyName || entryRef.current.stops[idx]?.companyName || a.streetAddress,
                        streetAddress: a.streetAddress,
                        city: a.city,
                        state: a.state,
                        zipCode: a.zipCode,
                        contactName: a.contactName,
                        phone: a.phone,
                        savedFacilityMatched: source === "saved",
                      });
                      setSuggestStopIdx(null);
                      onToast(`Filled ${[a.companyName || a.streetAddress, `${a.city}, ${a.state} ${a.zipCode}`.trim()].filter(Boolean).join(" · ")}`);
                    }}
                  />
                )}

                {/* Row 2: City + ST + Date + Window (Compact single strip) */}
                <div className="grid grid-cols-12 gap-1.5">
                  <input
                    value={st.city}
                    onChange={(e) => updateStop(idx, { city: e.target.value })}
                    placeholder="City *"
                    className={`pf-input col-span-5 ${!st.city.trim() ? "pf-input-missing" : ""}`}
                  />
                  <input
                    value={st.state}
                    maxLength={2}
                    onChange={(e) => updateStop(idx, { state: e.target.value.toUpperCase() })}
                    placeholder="ST"
                    className={`pf-input font-mono text-center col-span-2 ${
                      !st.state.trim() || !zipStateCheck.valid ? "pf-input-missing" : ""
                    }`}
                  />
                  <input
                    type="date"
                    value={st.readyDate}
                    onChange={(e) => updateStop(idx, { readyDate: e.target.value })}
                    className="pf-input font-mono col-span-5"
                  />
                </div>

                {/* Cross-State ZIP Mismatch or Suspicious Street Warning Strip */}
                {hasStopWarning && (
                  <div
                    className="px-2 py-1.5 rounded flex items-center justify-between gap-2 text-[11px]"
                    style={{
                      background: !zipStateCheck.valid ? "var(--pf-danger-dim)" : "var(--pf-warning-dim)",
                      border: `1px solid ${!zipStateCheck.valid ? "var(--pf-danger)" : "var(--pf-warning)"}`,
                      color: !zipStateCheck.valid ? "var(--pf-danger)" : "var(--pf-warning)",
                    }}
                  >
                    <span className="font-medium leading-snug">
                      ⚠ {warningMessages.join(" · ")}
                    </span>
                    <button
                      type="button"
                      onClick={() => runFacilitySearch(idx)}
                      className="shrink-0 px-2 py-0.5 rounded font-semibold whitespace-nowrap"
                      style={{
                        background: "var(--pf-surface)",
                        color: "var(--pf-text)",
                        border: `1px solid ${!zipStateCheck.valid ? "var(--pf-danger)" : "var(--pf-warning)"}`,
                      }}
                    >
                      📍 Verify on Maps
                    </button>
                  </div>
                )}

                {/* Inline Google Maps & Facility Matches Card */}
                {isMapsOpen && (
                  <div
                    className="p-2 rounded-md space-y-2 text-xs"
                    style={{
                      background: "var(--pf-surface)",
                      border: "1px solid var(--pf-info)",
                    }}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-semibold text-[11px]" style={{ color: "var(--pf-text)" }}>
                        📍 Google Maps &amp; Facility Matches ({mapsPanel.candidates.length})
                      </span>
                      <button
                        type="button"
                        onClick={() => setMapsPanel((prev) => ({ ...prev, openStopIdx: null }))}
                        className="p-0.5 rounded"
                        style={{ color: "var(--pf-text-muted)" }}
                        title="Close Maps matches"
                      >
                        <X size={13} />
                      </button>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <input
                        value={mapsPanel.query}
                        onChange={(e) => setMapsPanel((prev) => ({ ...prev, query: e.target.value }))}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            runFacilitySearch(idx, mapsPanel.query);
                          }
                        }}
                        placeholder="Search facility name, street, city, state or ZIP…"
                        className="pf-input flex-1 min-w-0 text-[11px]"
                      />
                      <button
                        type="button"
                        disabled={mapsPanel.loading}
                        onClick={() => runFacilitySearch(idx, mapsPanel.query)}
                        className="px-2.5 py-1 rounded text-[11px] font-semibold shrink-0"
                        style={{
                          background: "var(--pf-info-dim)",
                          color: "var(--pf-info)",
                          border: "1px solid rgba(107,143,191,0.4)",
                        }}
                      >
                        {mapsPanel.loading ? "…" : "Search"}
                      </button>
                    </div>

                    {mapsPanel.loading && (
                      <div className="text-[11px] py-1" style={{ color: "var(--pf-text-muted)" }}>
                        Searching TAI verified facilities &amp; Google Maps…
                      </div>
                    )}

                    {mapsPanel.error && (
                      <div className="text-[11px] py-1" style={{ color: "var(--pf-danger)" }}>
                        {mapsPanel.error}
                      </div>
                    )}

                    {!mapsPanel.loading && !mapsPanel.error && mapsPanel.candidates.length === 0 && (
                      <div className="text-[11px] py-1" style={{ color: "var(--pf-text-muted)" }}>
                        No facility matches found — try a different company, street, or city/state query.
                      </div>
                    )}

                    {!mapsPanel.loading && mapsPanel.candidates.length > 0 && (
                      <div className="space-y-1.5 max-h-56 overflow-y-auto pf-scroll">
                        {mapsPanel.candidates.map((cand) => {
                          const isTaiVerified = cand.source === "TAI Verified Facility";
                          const fullAddress = [cand.streetAddress, cand.city, cand.state, cand.zipCode]
                            .filter(Boolean)
                            .join(", ");
                          return (
                            <div
                              key={cand.id}
                              className="p-2 rounded space-y-1"
                              style={{
                                background: "var(--pf-surface-raised)",
                                border: "1px solid var(--pf-border)",
                              }}
                            >
                              <div className="flex items-start justify-between gap-1.5">
                                <div className="min-w-0">
                                  <div className="font-semibold text-[11px] truncate" style={{ color: "var(--pf-text)" }}>
                                    {cand.companyName}
                                  </div>
                                  <div className="text-[11px]" style={{ color: "var(--pf-text-muted)" }}>
                                    {fullAddress}
                                  </div>
                                  {cand.phone && (
                                    <div className="text-[10px] font-mono" style={{ color: "var(--pf-text-subtle)" }}>
                                      📞 {cand.phone}
                                    </div>
                                  )}
                                </div>
                                <span
                                  className="px-1.5 py-0.5 rounded text-[10px] font-semibold shrink-0 whitespace-nowrap"
                                  style={
                                    isTaiVerified
                                      ? {
                                          background: "var(--pf-primary-dim)",
                                          color: "var(--pf-primary)",
                                          border: "1px solid rgba(62,191,130,0.35)",
                                        }
                                      : {
                                          background: "var(--pf-info-dim)",
                                          color: "var(--pf-info)",
                                          border: "1px solid rgba(107,143,191,0.35)",
                                        }
                                  }
                                >
                                  {cand.source}
                                </span>
                              </div>

                              <div className="flex items-center justify-end gap-1.5 pt-0.5">
                                {cand.mapsUrl && (
                                  <a
                                    href={cand.mapsUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="px-2 py-0.5 rounded text-[10px] font-medium"
                                    style={{
                                      background: "var(--pf-surface)",
                                      color: "var(--pf-info)",
                                      border: "1px solid var(--pf-border)",
                                    }}
                                  >
                                    ↗ Map
                                  </a>
                                )}
                                <button
                                  type="button"
                                  onClick={() => applyMapsCandidate(idx, cand)}
                                  className="px-2 py-0.5 rounded text-[10px] font-bold"
                                  style={{
                                    background: "var(--pf-primary-dim)",
                                    color: "var(--pf-primary)",
                                    border: "1px solid rgba(62,191,130,0.45)",
                                  }}
                                >
                                  ✓ Apply All
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {/* Optional On-Demand Stop Drawer (Saved TAI Location, Street, Window, Contact) */}
                {isExpanded && (
                  <div className="pt-1.5 space-y-1.5" style={{ borderTop: "1px dashed var(--pf-border)" }}>
                    <select
                      value=""
                      onChange={(e) => e.target.value && applySavedFacility(idx, e.target.value)}
                      className="pf-input text-[11px]"
                    >
                      <option value="">⚡ Fill from Saved TAI Facility…</option>
                      {facilities.map((f) => (
                        <option key={f.id} value={f.id}>
                          {f.label}
                        </option>
                      ))}
                    </select>
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        value={st.streetAddress}
                        onChange={(e) => updateStop(idx, { streetAddress: e.target.value })}
                        placeholder="Street address"
                        className="pf-input"
                      />
                      <div className="grid grid-cols-2 gap-1">
                        <input
                          value={st.timeOpen}
                          onChange={(e) => updateStop(idx, { timeOpen: e.target.value })}
                          placeholder="08:00"
                          className="pf-input font-mono"
                        />
                        <input
                          value={st.timeClose}
                          onChange={(e) => updateStop(idx, { timeClose: e.target.value })}
                          placeholder="15:00"
                          className="pf-input font-mono"
                        />
                      </div>
                    </div>
                    <div className="grid grid-cols-2 gap-1.5">
                      <input
                        value={st.contactName}
                        onChange={(e) => updateStop(idx, { contactName: e.target.value })}
                        placeholder="Contact name"
                        className="pf-input"
                      />
                      <input
                        value={st.phone}
                        onChange={(e) => updateStop(idx, { phone: e.target.value })}
                        placeholder="Facility phone"
                        className="pf-input font-mono"
                      />
                    </div>
                    <button
                      type="button"
                      disabled={savingStopIdx === idx}
                      onClick={() => void saveStopToAddressBook(idx)}
                      className="w-full py-1 px-2 rounded text-[11px] font-semibold inline-flex items-center justify-center gap-1"
                      style={{
                        background: "var(--pf-primary-dim)",
                        color: "var(--pf-primary)",
                        border: "1px solid rgba(62,191,130,0.35)",
                      }}
                    >
                      <BookmarkPlus size={11} />
                      {savingStopIdx === idx ? "Saving to Address Book…" : "Save Stop Facility to Address Book"}
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* 4. ULTRA-COMPACT COMMODITIES (Piece Count + Pkg + Weight + Description in 1 single row!) */}
      <div
        className="p-2.5 rounded-lg space-y-1.5"
        style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
      >
        <div className="flex items-center justify-between">
          <span className="text-[11px] font-semibold uppercase tracking-wider" style={{ color: "var(--pf-action)" }}>
            Commodities · Pcs, Lbs &amp; Desc *
          </span>
          <div className="flex items-center gap-2">
            <span className="font-mono text-[11px]" style={{ color: "var(--pf-text-muted)" }}>
              {totals.totalPieces} pcs · {totals.totalWeight.toLocaleString()} lbs
            </span>
            <button
              type="button"
              onClick={addItem}
              className="px-1.5 py-0.5 rounded text-[11px] font-semibold inline-flex items-center gap-0.5"
              style={{ background: "var(--pf-primary-dim)", color: "var(--pf-primary)" }}
            >
              <Plus size={11} /> Line
            </button>
          </div>
        </div>

        <div className="space-y-1.5">
          {entry.items.map((it, idx) => (
            <div key={idx} className="space-y-1">
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={1}
                  value={it.piecesTotal || ""}
                  onChange={(e) => {
                    const n = Number(e.target.value) || 0;
                    updateItem(idx, { piecesTotal: n, handlingQuantity: n });
                  }}
                  placeholder="Pcs*"
                  title="Piece count (required by TAI)"
                  className={`pf-input font-mono !w-[54px] shrink-0 ${it.piecesTotal <= 0 ? "pf-input-missing" : ""}`}
                />
                <select
                  value={it.packagingType}
                  onChange={(e) => updateItem(idx, { packagingType: e.target.value })}
                  className="pf-input !w-[82px] shrink-0"
                  title="TAI Packaging Type"
                >
                  {it.packagingType && !TAI_CREATE_PACKAGING_TYPES.slice(0, 14).includes(it.packagingType as (typeof TAI_CREATE_PACKAGING_TYPES)[number]) && (
                    <option value={it.packagingType}>{it.packagingType}</option>
                  )}
                  {TAI_CREATE_PACKAGING_TYPES.slice(0, 14).map((p) => (
                    <option key={p} value={p}>
                      {p}
                    </option>
                  ))}
                </select>
                <input
                  type="number"
                  min={1}
                  value={it.weightTotal || ""}
                  onChange={(e) => updateItem(idx, { weightTotal: Number(e.target.value) || 0 })}
                  placeholder="Lbs *"
                  title="Total Weight in lbs (required by TAI)"
                  className={`pf-input font-mono !w-[76px] shrink-0 ${it.weightTotal <= 0 ? "pf-input-missing" : ""}`}
                />
                <input
                  value={it.description}
                  onChange={(e) => updateItem(idx, { description: e.target.value })}
                  placeholder={`Description * (Line ${idx + 1})`}
                  className={`pf-input flex-1 min-w-0 ${!it.description.trim() ? "pf-input-missing" : ""}`}
                />
                {entry.items.length > 1 && (
                  <button
                    type="button"
                    onClick={() => removeItem(idx)}
                    className="p-0.5 shrink-0"
                    style={{ color: "var(--pf-danger)" }}
                  >
                    <X size={13} />
                  </button>
                )}
              </div>

              {showItemDims && (
                <div className="grid grid-cols-5 gap-1 pl-1">
                  <div>
                    <label className="block text-[10px] truncate" style={{ color: "var(--pf-text-subtle)" }}>
                      Length (in)
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={it.length || ""}
                      onChange={(e) =>
                        updateItem(idx, { length: e.target.value ? Number(e.target.value) : undefined })
                      }
                      placeholder="L"
                      className="pf-input font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] truncate" style={{ color: "var(--pf-text-subtle)" }}>
                      Width (in)
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={it.width || ""}
                      onChange={(e) =>
                        updateItem(idx, { width: e.target.value ? Number(e.target.value) : undefined })
                      }
                      placeholder="W"
                      className="pf-input font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] truncate" style={{ color: "var(--pf-text-subtle)" }}>
                      Height (in)
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={it.height || ""}
                      onChange={(e) =>
                        updateItem(idx, { height: e.target.value ? Number(e.target.value) : undefined })
                      }
                      placeholder="H"
                      className="pf-input font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] truncate" style={{ color: "var(--pf-text-subtle)" }}>
                      Handling Qty
                    </label>
                    <input
                      type="number"
                      min={0}
                      value={it.handlingQuantity || ""}
                      onChange={(e) => updateItem(idx, { handlingQuantity: Number(e.target.value) || 0 })}
                      placeholder="Qty"
                      className="pf-input font-mono text-[11px]"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] truncate" style={{ color: "var(--pf-text-subtle)" }}>
                      Freight Class
                    </label>
                    <select
                      value={it.freightClass || "No Class"}
                      onChange={(e) => updateItem(idx, { freightClass: e.target.value })}
                      className="pf-input text-[11px]"
                    >
                      {it.freightClass && !FREIGHT_CLASSES.includes(it.freightClass) && (
                        <option value={it.freightClass}>{it.freightClass}</option>
                      )}
                      {FREIGHT_CLASSES.map((fc) => (
                        <option key={fc} value={fc}>
                          {fc}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              )}
            </div>
          ))}
        </div>

        {/* Hazmat Checkbox + Optional Commodity Dimensions / Class Toggle */}
        <div
          className="pt-1.5 flex items-center justify-between gap-2 text-[11px]"
          style={{ borderTop: "1px dashed var(--pf-border)" }}
        >
          <label
            className="inline-flex items-center gap-1.5 cursor-pointer min-w-0"
            style={{
              color: entry.items[0]?.hazardousMaterial ? "var(--pf-warning)" : "var(--pf-text-muted)",
            }}
          >
            <input
              type="checkbox"
              checked={Boolean(entry.items[0]?.hazardousMaterial)}
              onChange={(e) => {
                const checked = e.target.checked;
                onChange({
                  ...entry,
                  items: entry.items.map((it) => ({ ...it, hazardousMaterial: checked })),
                });
              }}
              className="rounded shrink-0"
              style={{ accentColor: "var(--pf-warning)" }}
            />
            <span className={entry.items[0]?.hazardousMaterial ? "font-semibold" : ""}>
              Hazmat — SDS &amp; 24hr contact (adds &quot;HAZMAT&quot; to TAI comments)
            </span>
          </label>
          <button
            type="button"
            onClick={() => setShowItemDims(!showItemDims)}
            className="shrink-0 font-medium whitespace-nowrap"
            style={{ color: showItemDims ? "var(--pf-primary)" : "var(--pf-text-muted)" }}
          >
            {showItemDims ? "▾ Dims / Class" : "▸ Dims / Class"}
          </button>
        </div>
      </div>

      {/* 5. EQUIPMENT + LIVE MARGIN CALCULATOR IN ONE COMPACT CARD */}
      <div
        className="p-2.5 rounded-lg space-y-2"
        style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
      >
        <div className="grid grid-cols-12 gap-1.5 items-end">
          <div className={compact ? "col-span-8" : "col-span-5"}>
            <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
              TAI Equipment *
            </label>
            <select
              value={entry.equipment.trailerType}
              onChange={(e) => onChange({ ...entry, equipment: { ...entry.equipment, trailerType: e.target.value } })}
              className="pf-input font-semibold"
            >
              {entry.equipment.trailerType && !trailerChoices.includes(entry.equipment.trailerType) && (
                <option value={entry.equipment.trailerType}>{entry.equipment.trailerType}</option>
              )}
              {trailerChoices.map((eq) => (
                <option key={eq} value={eq}>
                  {eq}
                </option>
              ))}
            </select>
          </div>

          <div className={compact ? "col-span-4" : "col-span-2"}>
            <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
              Size
            </label>
            <select
              value={entry.equipment.trailerSize}
              onChange={(e) =>
                onChange({ ...entry, equipment: { ...entry.equipment, trailerSize: e.target.value as "Full" | "Partial" } })
              }
              className="pf-input"
            >
              <option value="Full">Full (FTL)</option>
              <option value="Partial">Partial</option>
            </select>
          </div>

          <div className={compact ? "col-span-4" : "col-span-2"}>
            <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
              Sell ($)
            </label>
            <input
              type="number"
              value={entry.pricing.linehaulSell || ""}
              onChange={(e) =>
                onChange({ ...entry, pricing: { ...entry.pricing, linehaulSell: Number(e.target.value) || 0 } })
              }
              className="pf-input font-mono font-bold"
            />
          </div>

          <div className={compact ? "col-span-4" : "col-span-2"}>
            <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
              Buy ($)
            </label>
            <input
              type="number"
              value={entry.pricing.linehaulBuy || ""}
              onChange={(e) =>
                onChange({ ...entry, pricing: { ...entry.pricing, linehaulBuy: Number(e.target.value) || 0 } })
              }
              className="pf-input font-mono font-bold"
            />
          </div>

          <div
            className={`${compact ? "col-span-4" : "col-span-1"} px-2 py-1.5 rounded text-right font-mono`}
            style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
          >
            <div className="text-[10px]" style={{ color: "var(--pf-text-muted)" }}>
              Margin ({totals.marginPct}%)
            </div>
            <div
              className="text-xs font-bold"
              style={{ color: totals.totalMargin >= 0 ? "var(--pf-primary)" : "var(--pf-danger)" }}
            >
              {totals.totalMargin >= 0 ? "+" : "-"}${Math.abs(Math.round(totals.totalMargin)).toLocaleString()}
            </div>
          </div>
        </div>

        {/* Dedicated 563 Active TAI Accessorials Searchable Picker */}
        <button
          type="button"
          onClick={() => setShowAccessorialPicker(!showAccessorialPicker)}
          className="w-full pt-1.5 flex items-center justify-between gap-2 text-[11px] font-medium"
          style={{
            borderTop: "1px solid var(--pf-border)",
            color: entry.accessorials.length > 0 ? "var(--pf-primary)" : "var(--pf-text-muted)",
          }}
        >
          <span className="truncate text-left">
            {showAccessorialPicker ? "▾" : "▸"} Accessorials ({TAI_ACCESSORIAL_COUNT} active TAI charges) — Selected:{" "}
            {entry.accessorials.length === 0 ? "None" : entry.accessorials.length}
          </span>
          {totals.accessorialSell !== 0 || totals.accessorialBuy !== 0 ? (
            <span className="font-mono text-[10px] shrink-0">
              +${totals.accessorialSell.toLocaleString()} / -${totals.accessorialBuy.toLocaleString()}
            </span>
          ) : (
            <span className="font-mono text-[10px] shrink-0">Search</span>
          )}
        </button>

        {showAccessorialPicker && (
          <div className="pt-2 space-y-2 text-xs" style={{ borderTop: "1px dashed var(--pf-border)" }}>
            <input
              value={accQuery}
              onChange={(e) => setAccQuery(e.target.value)}
              placeholder="Search all 563 TAI accessorials by name, ID, or context (e.g. Tarp, 223, Detention, Pier Pass)..."
              className="pf-input"
            />

            <div
              className="max-h-44 overflow-y-auto pf-scroll flex flex-wrap gap-1 p-1.5 rounded"
              style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
            >
              {filteredTaiAccessorials.length === 0 ? (
                <div className="text-[11px] px-1 py-1" style={{ color: "var(--pf-text-muted)" }}>
                  No TAI accessorial matched &quot;{accQuery}&quot;.
                </div>
              ) : (
                filteredTaiAccessorials.map((item) => {
                  const active = isCatalogAccessorialSelected(item);
                  return (
                    <button
                      key={`${item.backOfficeId}-${item.scope}`}
                      type="button"
                      onClick={() => toggleCatalogAccessorial(item)}
                      className="px-2 py-0.5 rounded-full text-[11px] text-left transition-colors"
                      style={{
                        background: active ? "var(--pf-primary-dim)" : "var(--pf-surface)",
                        color: active ? "var(--pf-primary)" : "var(--pf-text-muted)",
                        border: `1px solid ${active ? "var(--pf-primary)" : "var(--pf-border)"}`,
                      }}
                    >
                      {active ? "✓ " : ""}
                      {`${item.name} #${item.backOfficeId} [${item.scope.toUpperCase()}]`}
                    </button>
                  );
                })
              )}
            </div>

            {entry.accessorials.length > 0 && (
              <div className="space-y-1">
                {entry.accessorials.map((acc, accIdx) => (
                  <div
                    key={`${acc.scope}-${acc.code}-${acc.name}-${accIdx}`}
                    className="flex items-center gap-1.5 p-1.5 rounded"
                    style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
                  >
                    <div className="flex-1 min-w-0">
                      <div className="text-[11px] font-medium truncate" style={{ color: "var(--pf-text)" }}>
                        {acc.name}
                        {acc.code && acc.code !== "CUSTOM" ? ` #${acc.code}` : ""}
                      </div>
                      <div className="text-[10px] font-mono uppercase" style={{ color: "var(--pf-text-subtle)" }}>
                        [{acc.scope}]
                      </div>
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="text-[10px]" style={{ color: "var(--pf-text-muted)" }}>
                        Sell
                      </span>
                      <input
                        type="number"
                        value={acc.sell || ""}
                        onChange={(e) => updateAccessorialPrice(accIdx, { sell: Number(e.target.value) || 0 })}
                        placeholder="0"
                        title="Accessorial Sell ($)"
                        className="pf-input font-mono !w-[60px] text-right"
                      />
                    </div>
                    <div className="flex items-center gap-1 shrink-0">
                      <span className="text-[10px]" style={{ color: "var(--pf-text-muted)" }}>
                        Buy
                      </span>
                      <input
                        type="number"
                        value={acc.buy || ""}
                        onChange={(e) => updateAccessorialPrice(accIdx, { buy: Number(e.target.value) || 0 })}
                        placeholder="0"
                        title="Accessorial Buy ($)"
                        className="pf-input font-mono !w-[60px] text-right"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => removeAccessorial(accIdx)}
                      className="px-1 rounded text-sm font-bold shrink-0"
                      style={{ color: "var(--pf-danger)" }}
                      title="Remove accessorial"
                    >
                      ×
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Collapsible Extras Toggle (keeps panel short by default!) */}
        <button
          type="button"
          onClick={() => setShowExtras(!showExtras)}
          className="w-full pt-1.5 flex items-center justify-between text-[11px] font-medium"
          style={{ borderTop: "1px solid var(--pf-border)", color: "var(--pf-text-muted)" }}
        >
          <span className="inline-flex items-center gap-1">
            {showExtras ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
            Fuel Split, Quick Chips, Lane Runners &amp; Instructions
          </span>
          <span className="font-mono text-[10px]">Optional</span>
        </button>

        {showExtras && (
          <div className="pt-2 space-y-2.5 text-xs" style={{ borderTop: "1px dashed var(--pf-border)" }}>
            {/* Fuel Split */}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
                  Fuel Surcharge Sell ($)
                </label>
                <input
                  type="number"
                  value={entry.pricing.fuelSell || ""}
                  onChange={(e) => onChange({ ...entry, pricing: { ...entry.pricing, fuelSell: Number(e.target.value) || 0 } })}
                  className="pf-input font-mono"
                />
              </div>
              <div>
                <label className="block text-[11px] mb-0.5" style={{ color: "var(--pf-text-muted)" }}>
                  Fuel Surcharge Buy ($)
                </label>
                <input
                  type="number"
                  value={entry.pricing.fuelBuy || ""}
                  onChange={(e) => onChange({ ...entry, pricing: { ...entry.pricing, fuelBuy: Number(e.target.value) || 0 } })}
                  className="pf-input font-mono"
                />
              </div>
            </div>

            {/* Quick Accessorials */}
            {(["pickup", "delivery", "shipment"] as AccessorialScope[]).map((scope) => (
              <div key={scope}>
                <div className="text-[10px] uppercase font-semibold mb-1" style={{ color: "var(--pf-text-subtle)" }}>
                  {scope} Accessorials
                </div>
                <div className="flex flex-wrap gap-1">
                  {QUICK_ACCESSORIALS[scope].map((acc) => {
                    const active = entry.accessorials.some((a) => a.scope === scope && a.name === acc);
                    return (
                      <button
                        key={acc}
                        type="button"
                        onClick={() => toggleAccessorial(scope, acc)}
                        className="px-2 py-0.5 rounded-full text-[11px]"
                        style={{
                          background: active ? "var(--pf-primary-dim)" : "var(--pf-surface-raised)",
                          color: active ? "var(--pf-primary)" : "var(--pf-text-muted)",
                          border: `1px solid ${active ? "var(--pf-primary)" : "var(--pf-border)"}`,
                        }}
                      >
                        {active ? "✓ " : "+ "}
                        {acc}
                      </button>
                    );
                  })}
                </div>
              </div>
            ))}

            {/* Special Instructions + Chips */}
            <div>
              <input
                value={entry.specialInstructions}
                onChange={(e) => onChange({ ...entry, specialInstructions: e.target.value })}
                placeholder="Special instructions (tarps, tracking, call prior…)"
                className="pf-input mb-1"
              />
              <div className="flex flex-wrap gap-1">
                {INSTRUCTION_CHIPS.map((ch) => (
                  <button
                    key={ch}
                    type="button"
                    onClick={() => {
                      if (!entry.specialInstructions.includes(ch)) {
                        onChange({
                          ...entry,
                          specialInstructions: entry.specialInstructions ? `${entry.specialInstructions} | ${ch}` : ch,
                        });
                      }
                    }}
                    className="px-2 py-0.5 rounded text-[10px]"
                    style={{ background: "var(--pf-surface-raised)", color: "var(--pf-text-muted)" }}
                  >
                    + {ch}
                  </button>
                ))}
              </div>
            </div>

            {/* Historical Lane Runners (1-click prefill!) */}
            <div>
              <div className="text-[10px] uppercase font-semibold mb-1" style={{ color: "var(--pf-text-subtle)" }}>
                Historical Lane Runners (Click to Prefill Carrier &amp; Buy)
              </div>
              <div className="grid grid-cols-2 gap-1.5">
                {carriers.slice(0, 2).map((c) => (
                  <button
                    key={c.name}
                    type="button"
                    onClick={() => {
                      onChange({
                        ...entry,
                        carrier: { name: c.name, scac: c.scac, mcNumber: c.mc, serviceLevel: "Normal" },
                        pricing: { ...entry.pricing, linehaulBuy: c.avgBuy || entry.pricing.linehaulBuy },
                      });
                      onToast(
                        c.avgBuy
                          ? `Prefilled ${c.name} ($${c.avgBuy.toLocaleString()} avg buy)`
                          : `Prefilled ${c.name}`,
                      );
                    }}
                    className="p-1.5 rounded text-left text-[11px]"
                    style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
                  >
                    <div className="font-semibold truncate">{c.name}</div>
                    <div style={{ color: "var(--pf-text-muted)" }}>
                      {c.laneNote || `MC ${c.mc}`} {c.avgBuy ? `· $${c.avgBuy}` : ""}
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 5B. CLEAN 3-COLUMN RATE SUMMARY CARD (Customer | Carrier | Margin) */}
      <div
        className="p-3 rounded-xl space-y-2"
        style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
      >
        <div className="text-[10.5px] font-semibold uppercase tracking-[0.08em]" style={{ color: "var(--pf-text-muted)" }}>
          RATE
        </div>
        <div className="grid grid-cols-3 gap-2 font-mono">
          <div>
            <div className="text-[11px] font-sans" style={{ color: "var(--pf-text-muted)" }}>
              Customer
            </div>
            <div className="text-base font-bold mt-0.5">${Math.round(totals.totalSell).toLocaleString()}</div>
          </div>
          <div>
            <div className="text-[11px] font-sans" style={{ color: "var(--pf-text-muted)" }}>
              Carrier
            </div>
            <div className="text-base font-bold mt-0.5">${Math.round(totals.totalBuy).toLocaleString()}</div>
          </div>
          <div>
            <div className="text-[11px] font-sans" style={{ color: "var(--pf-text-muted)" }}>
              Margin
            </div>
            <div
              className="text-base font-bold mt-0.5"
              style={{ color: totals.totalMargin >= 0 ? "var(--pf-primary)" : "var(--pf-danger)" }}
            >
              {totals.totalMargin >= 0 ? "" : "-"}${Math.abs(Math.round(totals.totalMargin)).toLocaleString()}
            </div>
          </div>
        </div>
      </div>

      {/* 6. STICKY SINGLE-ROW ACTION BAR (Guarded 🚀 Generate Load in TAI) */}
      <div
        className="p-2 rounded-xl flex items-center justify-between gap-2 relative"
        style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
      >
        <div className="flex items-center gap-1.5 text-xs">
          <span className="text-[11px]" style={{ color: "var(--pf-text-muted)" }}>
            Qty
          </span>
          <input
            type="number"
            min={1}
            max={10}
            value={duplicateCount}
            onChange={(e) => setDuplicateCount(Math.max(1, Math.min(10, Number(e.target.value) || 1)))}
            className="pf-input font-mono font-bold text-center !w-[46px]"
            title="Duplicate to N orders (same lane, separate PO suffix)"
          />
        </div>

        <div className="flex items-center gap-1.5 flex-1 justify-end">
          <button
            type="button"
            disabled={submitting}
            onClick={requestTaiBookingConfirm}
            className="flex-1 max-w-[280px] py-2 px-3 rounded-xl text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-opacity"
            style={
              compact
                ? { background: "var(--pf-primary)", color: "var(--pf-primary-fg)" }
                : { background: "var(--pf-action)", color: "#ffffff" }
            }
          >
            <Rocket size={13} />
            {submitting ? "Booking…" : `🚀 Generate Load in TAI${duplicateCount > 1 ? ` (×${duplicateCount})` : ""}`}
          </button>

          <button
            type="button"
            onClick={() => setShowMoreMenu(!showMoreMenu)}
            className="px-2.5 py-2 rounded-xl text-xs font-medium inline-flex items-center gap-1"
            style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
            title="BOL Only, Customer Quote, and TAI API Preview"
          >
            <FileText size={13} />
            {!compact && <span>Docs &amp; JSON</span>}
          </button>
        </div>

        {showMoreMenu && (
          <div
            className="absolute right-2 bottom-12 w-60 rounded-xl p-1.5 shadow-xl z-20 space-y-1 text-xs"
            style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
          >
            <button
              type="button"
              onClick={() => {
                setShowMoreMenu(false);
                if (onOpenBolGenerator) {
                  onOpenBolGenerator();
                } else {
                  onToast("Open the Toolkit panel to generate a standalone BOL.", "error");
                }
              }}
              className="w-full text-left px-2.5 py-1.5 rounded hover:opacity-90"
              style={{ background: "var(--pf-surface)" }}
            >
              📋 Generate BOL Only
            </button>
            <button
              type="button"
              onClick={() => {
                setShowMoreMenu(false);
                if (onOpenQuoteBuilder) {
                  onOpenQuoteBuilder();
                } else {
                  onToast("Open the Toolkit panel to build a formal customer quote.", "error");
                }
              }}
              className="w-full text-left px-2.5 py-1.5 rounded hover:opacity-90"
              style={{ background: "var(--pf-surface)" }}
            >
              $ Formal Customer Quote
            </button>
            <button
              type="button"
              disabled
              title="Rate Confirmations are generated from saved loads in Unified Dispatch."
              className="w-full text-left px-2.5 py-1.5 rounded opacity-55 cursor-not-allowed"
              style={{ background: "var(--pf-surface)", color: "var(--pf-text-muted)" }}
            >
              📄 PDF RateCon (save load first)
            </button>
            <button
              type="button"
              onClick={() => {
                setShowMoreMenu(false);
                setShowJsonPreview(!showJsonPreview);
              }}
              className="w-full text-left px-2.5 py-1.5 rounded font-mono hover:opacity-90"
              style={{ background: "var(--pf-surface)", color: "var(--pf-primary)" }}
            >
              {showJsonPreview ? "Hide TAI JSON Payload" : "{ } View TAI API Payload"}
            </button>
          </div>
        )}
      </div>

      {showJsonPreview && (
        <pre
          className="p-3 rounded-lg text-[11px] font-mono overflow-x-auto max-h-56 pf-scroll"
          style={{ background: "var(--pf-bg)", color: "var(--pf-primary-bright, #66d9a2)", border: "1px solid var(--pf-border)" }}
        >
          {JSON.stringify(taiRequestPreview, null, 2)}
        </pre>
      )}

      {showConfirmModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center p-3"
          style={{ background: "rgba(9, 12, 18, 0.82)" }}
          onClick={() => {
            if (!submitting) {
              previewSeqRef.current += 1;
              setShowConfirmModal(false);
              setDuplicateWarning(null);
            }
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm TAI load booking"
            className="w-full max-w-md rounded-2xl p-4 space-y-3 shadow-2xl text-xs max-h-[90vh] overflow-y-auto pf-scroll"
            style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)", color: "var(--pf-text)" }}
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between gap-2 pb-2" style={{ borderBottom: "1px solid var(--pf-border)" }}>
              <div>
                <div className="font-serif font-bold text-sm">Generate this load in TAI?</div>
                <div className="text-[11px]" style={{ color: "var(--pf-text-muted)" }}>
                  3-Step Guarded TAI Push (Create Shipment → Sell Charges → Carrier Charges)
                  {duplicateCount > 1 ? ` · ×${duplicateCount} orders` : ""}
                </div>
              </div>
              <button
                type="button"
                disabled={submitting}
                aria-label="Close booking confirmation dialog"
                onClick={() => {
                  previewSeqRef.current += 1;
                  setShowConfirmModal(false);
                  setDuplicateWarning(null);
                }}
                className="p-1 rounded disabled:opacity-45"
                style={{ color: "var(--pf-text-muted)" }}
              >
                <X size={14} />
              </button>
            </div>

            {/* Resolved TAI IDs & Preview Token Verification Strip */}
            <div
              className="p-2.5 rounded-xl space-y-1 font-mono text-[11px]"
              style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
            >
              <div className="flex items-center justify-between gap-2">
                <span style={{ color: "var(--pf-text-muted)" }}>Resolved Customer ID:</span>
                <strong style={{ color: "var(--pf-primary)" }}>
                  {previewLoading
                    ? "Resolving…"
                    : previewCtx?.customerId
                    ? `#${previewCtx.customerId}`
                    : "Unlinked Spot OK"}
                </strong>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span style={{ color: "var(--pf-text-muted)" }}>Resolved Carrier Master ID:</span>
                <strong style={{ color: previewCtx?.carrierMasterId ? "var(--pf-primary)" : "var(--pf-text-muted)" }}>
                  {previewLoading
                    ? "Resolving…"
                    : previewCtx?.carrierMasterId
                    ? `#${previewCtx.carrierMasterId}`
                    : entry.carrier.name || "Unassigned"}
                </strong>
              </div>
              <div className="flex items-center justify-between gap-2">
                <span style={{ color: "var(--pf-text-muted)" }}>Preview Lock Token:</span>
                <span
                  style={{
                    color: previewError
                      ? "var(--pf-danger)"
                      : previewCtx?.previewToken
                      ? "var(--pf-primary)"
                      : "var(--pf-text-subtle)",
                  }}
                >
                  {previewLoading
                    ? "Computing SHA-256…"
                    : previewError
                    ? "⚠ Preview unavailable"
                    : previewCtx?.previewToken
                    ? `✓ ${previewCtx.previewToken.slice(0, 14)}…`
                    : "No token returned"}
                </span>
              </div>
              {previewError && (
                <div role="alert" className="text-[10.5px] font-sans pt-1" style={{ color: "var(--pf-danger)" }}>
                  {previewError}
                </div>
              )}
            </div>

            {/* Explicit HTTP 409 Duplicate Load Warning Banner */}
            {duplicateWarning && (
              <div
                role="alert"
                className="p-3 rounded-xl space-y-1.5"
                style={{
                  background: "var(--pf-warning-dim)",
                  color: "var(--pf-warning)",
                  border: "1px solid var(--pf-warning)",
                }}
              >
                <div className="font-bold inline-flex items-center gap-1.5">
                  <AlertTriangle size={14} /> Duplicate Booking Guard Triggered (409)
                </div>
                <div className="text-[11px] leading-snug">{duplicateWarning.message}</div>
                <div className="font-mono text-[10px]">
                  Duplicate Of: <strong>{duplicateWarning.duplicateOf}</strong> · Matched On:{" "}
                  <strong>{duplicateWarning.matchedOn}</strong>
                </div>
              </div>
            )}

            {/* Reconciliation / Validation Error Banner */}
            {bookingAlert && (
              <div
                role="alert"
                className="p-2.5 rounded-xl text-[11px] font-medium"
                style={{
                  background: "var(--pf-danger-dim)",
                  color: "var(--pf-danger)",
                  border: "1px solid var(--pf-danger)",
                }}
              >
                ⚠ {bookingAlert}
              </div>
            )}

            <div className="space-y-1.5 leading-relaxed">
              <div>
                <strong style={{ color: "var(--pf-text-muted)" }}>Customer:</strong>{" "}
                <span className="font-semibold">{entry.customer.name || "Unlinked Spot Customer"}</span>
              </div>

              {entry.stops.map((st, idx) => {
                const roleLabel =
                  idx === 0 ? "Pickup" : idx === entry.stops.length - 1 ? "Delivery" : `Stop ${idx + 1}`;
                return (
                  <div key={idx}>
                    <strong style={{ color: "var(--pf-text-muted)" }}>{roleLabel}:</strong>{" "}
                    <span>
                      {st.companyName} — {[st.streetAddress, st.city, st.state, st.zipCode].filter(Boolean).join(", ")}{" "}
                      <span className="font-mono text-[11px]" style={{ color: "var(--pf-text-subtle)" }}>
                        ({st.readyDate}T{st.timeOpen || "08:00"})
                      </span>
                    </span>
                  </div>
                );
              })}

              <div>
                <strong style={{ color: "var(--pf-text-muted)" }}>Equipment:</strong>{" "}
                <span className="font-semibold" style={{ color: "var(--pf-action)" }}>
                  {entry.equipment.trailerType}
                </span>{" "}
                · {totals.totalWeight.toLocaleString()} lbs ({entry.items[0]?.packagingType || "Pallet"})
                <div className="flex flex-wrap gap-1 mt-1">
                  {[
                    "48 ft Flatbed | Tarp",
                    "53 ft Flatbed | Tarp",
                    "53 ft Conestoga / Curtain Side",
                    "48 ft Flatbed",
                    "53 ft Van | Dry",
                  ].map((eqOption) => {
                    const active = entry.equipment.trailerType === eqOption;
                    return (
                      <button
                        key={eqOption}
                        type="button"
                        onClick={() => {
                          const updated: LoadEntry = {
                            ...entry,
                            equipment: { ...entry.equipment, trailerType: eqOption },
                          };
                          onChange(updated);
                          setDuplicateWarning(null);
                          void fetchTaiPreview(updated);
                        }}
                        className="px-2 py-0.5 rounded text-[10px] font-medium"
                        style={{
                          background: active ? "var(--pf-action)" : "var(--pf-surface-raised)",
                          color: active ? "#ffffff" : "var(--pf-text-muted)",
                          border: `1px solid ${active ? "var(--pf-action)" : "var(--pf-border)"}`,
                        }}
                      >
                        {eqOption}
                      </button>
                    );
                  })}
                </div>
              </div>

              <div>
                <strong style={{ color: "var(--pf-text-muted)" }}>Commodity:</strong>{" "}
                {entry.items.map((it) => `${it.piecesTotal} ${it.packagingType} — ${it.description}`).join("; ")}
              </div>

              {entry.specialInstructions && (
                <div>
                  <strong style={{ color: "var(--pf-text-muted)" }}>Instructions:</strong>{" "}
                  <span style={{ color: "var(--pf-warning)" }}>{entry.specialInstructions}</span>
                </div>
              )}

              <div className="flex items-center justify-between pt-1 font-mono">
                <span>
                  <strong style={{ color: "var(--pf-text-muted)" }}>Sell:</strong>{" "}
                  <strong style={{ color: "var(--pf-primary)" }}>${totals.totalSell.toLocaleString()}</strong>
                </span>
                <span>
                  <strong style={{ color: "var(--pf-text-muted)" }}>Buy:</strong>{" "}
                  <strong>${totals.totalBuy.toLocaleString()}</strong>
                </span>
                <span style={{ color: totals.totalMargin >= 0 ? "var(--pf-primary)" : "var(--pf-danger)" }}>
                  <strong>Margin: ${totals.totalMargin.toLocaleString()}</strong>
                </span>
              </div>
            </div>

            <div className="flex items-center justify-end gap-2 pt-2 flex-wrap" style={{ borderTop: "1px solid var(--pf-border)" }}>
              <button
                type="button"
                disabled={submitting}
                onClick={() => {
                  previewSeqRef.current += 1;
                  setShowConfirmModal(false);
                  setDuplicateWarning(null);
                }}
                className="px-3 py-1.5 rounded-xl font-medium"
                style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
              >
                Cancel
              </button>

              {previewError && !duplicateWarning && (
                <button
                  type="button"
                  disabled={previewLoading || submitting}
                  onClick={() => void fetchTaiPreview(entry)}
                  className="px-3 py-1.5 rounded-xl font-semibold"
                  style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-warning)", color: "var(--pf-warning)" }}
                >
                  Retry Preview
                </button>
              )}

              {duplicateWarning ? (
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => void executeTaiBooking(true)}
                  className="px-4 py-1.5 rounded-xl font-bold inline-flex items-center gap-1.5"
                  style={{ background: "var(--pf-danger)", color: "#ffffff" }}
                >
                  <AlertTriangle size={12} />
                  {submitting ? "Booking Duplicate…" : "Confirm & Book Duplicate Anyway"}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={submitting || previewLoading || Boolean(previewError)}
                  onClick={() => void executeTaiBooking(false)}
                  className="px-4 py-1.5 rounded-xl font-bold inline-flex items-center gap-1.5 disabled:opacity-45"
                  style={{ background: "var(--pf-primary)", color: "var(--pf-primary-fg)" }}
                >
                  <Rocket size={12} />
                  {submitting ? "Sending to TAI…" : "OK · Generate in TAI"}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
