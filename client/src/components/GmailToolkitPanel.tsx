import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LoadEntry } from "@shared/load-entry";
import type {
  CarrierOption,
  CrmLeadItem,
  CrucialEmailItem,
  CustomerOption,
  OpsKpis,
  OpsShipment,
  SavedFacility,
} from "@shared/tai-webhook-schema";
import { isHiddenCustomer } from "@shared/tai-webhook-schema";
import { AllLoadsView } from "./panel/AllLoadsView";
import { AttentionView } from "./panel/AttentionView";
import { BolGeneratorView } from "./panel/BolGeneratorView";
import { DispatchBoardView } from "./panel/DispatchBoardView";
import { AiAssistantView, ApEmailsView, CheckEmailView } from "./panel/EmailAndAiViews";
import {
  captureGmailThread,
  getPanelPref,
  setPanelPref,
  subscribeGmailThreadContext,
  type CapturedGmailThread,
} from "./panel/extensionBridge";
import { HomeLauncherView } from "./panel/HomeLauncherView";
import { InboxStreamView } from "./panel/InboxStreamView";
import { LoadBuilderPanelView } from "./panel/LoadBuilderPanelView";
import { fetchPanelSession, panelFetchJson, type PanelApiContext } from "./panel/panelApi";
import {
  clampPanelZoom,
  isApTaskResolved,
  normalizeApTaskRecord,
  parsePanelViewParam,
  syncPanelUrlView,
  type ApTaskRecord,
  type LiveOpsShipment,
  type PanelKnowledgeRule,
  type PanelSavedDraft,
  type PanelSessionInfo,
  type PanelViewId,
  type QuoteDraftState,
} from "./panel/panelTypes";
import { PanelTopBar } from "./panel/PanelTopBar";
import { PodFilesView } from "./panel/PodFilesView";
import { QuoteBuilderView } from "./panel/QuoteBuilderView";
import { RatesView } from "./panel/RatesView";
import { SalesPanelView } from "./panel/SalesPanelView";
import { ToolsView } from "./panel/ToolsView";

export interface GmailToolkitPanelProps {
  fullScreen?: boolean;
  shipments: OpsShipment[];
  crucialEmails: CrucialEmailItem[];
  facilities: SavedFacility[];
  customers: CustomerOption[];
  carriers: CarrierOption[];
  crmLeads?: CrmLeadItem[];
  kpis?: OpsKpis | null;
  bootstrapUser?: { email: string; name: string; mode?: string } | null;
  isLiveSync?: boolean;
  builderEntry: LoadEntry;
  onBuilderChange: (next: LoadEntry) => void;
  onApplyEmailAction: (email: CrucialEmailItem) => Promise<void>;
  onBooked: (ids: string[], msg: string) => void;
  onToast: (msg: string, kind?: "ok" | "error") => void;
  onExtractTender: () => void;
  chatHistory: Array<{ role: "user" | "assistant"; text: string }>;
  onAskAi: (q: string, activeEmail?: { subject?: string; from?: string; body?: string } | null) => Promise<void>;
  onDeleteEmail?: (id: string) => Promise<void>;
  onSaveToCrm?: (email: CrucialEmailItem) => Promise<void>;
  /** Opens the host's file picker; the POD is streamed through the server to TAI (key stays server-side). */
  onUploadPod?: (shipmentId: string) => void;
  onRefresh?: () => Promise<void>;
  onOpenDashboardLoad?: (shipmentId: string) => void;
  requestedView?: { view: PanelViewId; nonce: number } | null;
}

function createInitialQuoteState(entry: LoadEntry): QuoteDraftState {
  const pick = entry.stops[0];
  const drop = entry.stops[entry.stops.length - 1];
  const validDate = new Date(Date.now() + 7 * 86_400_000).toISOString().slice(0, 10);
  return {
    customerName: entry.customer.name || "",
    contactEmail: entry.customer.email || "",
    origin: pick && pick.city ? `${pick.city}, ${pick.state}${pick.zipCode ? ` ${pick.zipCode}` : ""}`.trim() : "",
    destination: drop && drop.city ? `${drop.city}, ${drop.state}${drop.zipCode ? ` ${drop.zipCode}` : ""}`.trim() : "",
    equipmentType: entry.equipment.trailerType || "53 ft Van | Dry",
    estMiles: entry.equipment.mileage || 0,
    linehaulRate: entry.pricing.linehaulSell || 0,
    fuelSurcharge: entry.pricing.fuelSell || 0,
    accessorials: entry.accessorials.map((a, idx) => ({
      id: `init-acc-${idx}`,
      name: a.name,
      amount: a.sell || 0,
    })),
    transitNote: "Direct FTL transit",
    validUntil: validDate,
    equipmentNotes: entry.specialInstructions || "",
  };
}

export const GmailToolkitPanel: React.FC<GmailToolkitPanelProps> = ({
  fullScreen = false,
  shipments,
  crucialEmails,
  facilities,
  customers,
  carriers,
  crmLeads = [],
  kpis = null,
  bootstrapUser = null,
  isLiveSync = false,
  builderEntry,
  onBuilderChange,
  onApplyEmailAction,
  onBooked,
  onToast,
  onExtractTender,
  chatHistory,
  onAskAi,
  onUploadPod,
  onRefresh,
  onOpenDashboardLoad,
  requestedView = null,
}) => {
  const safeShipments = useMemo(() => shipments.filter((s) => !isHiddenCustomer(s.customer)), [shipments]);
  const safeCustomers = useMemo(() => customers.filter((c) => !isHiddenCustomer(c.name)), [customers]);

  const [view, setView] = useState<PanelViewId>(() => parsePanelViewParam() || (fullScreen ? "home" : "inbox"));
  const [universalQuery, setUniversalQuery] = useState<string>("");
  const [expandedLoadId, setExpandedLoadId] = useState<string | null>(() => shipments.find((s) => !isHiddenCustomer(s.customer))?.id ?? null);
  const [bolTargetId, setBolTargetId] = useState<string | null>(null);
  const [zoom, setZoom] = useState<number>(100);
  const [refreshing, setRefreshing] = useState<boolean>(false);

  const [session, setSession] = useState<PanelSessionInfo | null>(null);
  const [accountDriftWarning, setAccountDriftWarning] = useState<string | null>(null);
  const [taiPortalUrl, setTaiPortalUrl] = useState<string>("");

  const [liveThread, setLiveThread] = useState<CapturedGmailThread | null>(null);
  const [panelNotice, setPanelNotice] = useState<{ text: string; kind: "ok" | "error" } | null>(null);

  const [savedDrafts, setSavedDrafts] = useState<PanelSavedDraft[]>([]);
  const [knowledgeRules, setKnowledgeRules] = useState<PanelKnowledgeRule[]>([]);
  const [learnedCount, setLearnedCount] = useState<number>(0);
  const [apTasks, setApTasks] = useState<ApTaskRecord[]>([]);
  const [quoteDraft, setQuoteDraft] = useState<QuoteDraftState>(() => createInitialQuoteState(builderEntry));

  const notify = useCallback(
    (msg: string, kind: "ok" | "error" = "ok") => {
      setPanelNotice({ text: msg, kind });
      onToast(msg, kind);
    },
    [onToast],
  );

  const navigateView = useCallback(
    (next: PanelViewId) => {
      setView(next);
      syncPanelUrlView(next, fullScreen);
    },
    [fullScreen],
  );

  useEffect(() => {
    if (requestedView?.view) {
      navigateView(requestedView.view);
    }
  }, [requestedView?.nonce, requestedView?.view, navigateView]);

  // Sync browser back/forward ?view= changes
  useEffect(() => {
    const onPopState = () => {
      const parsed = parsePanelViewParam();
      if (parsed) setView(parsed);
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  // Hydrate persisted pf_panel_zoom preference
  useEffect(() => {
    let mounted = true;
    void (async () => {
      const savedZoom = await getPanelPref("pf_panel_zoom", 100);
      if (mounted) {
        setZoom(clampPanelZoom(savedZoom));
      }
    })();
    return () => {
      mounted = false;
    };
  }, []);

  const applyZoom = useCallback((nextRaw: number) => {
    const clamped = clampPanelZoom(nextRaw);
    setZoom(clamped);
    void setPanelPref("pf_panel_zoom", clamped);
  }, []);

  // Keyboard shortcuts: Ctrl+Plus, Ctrl+Minus, Ctrl+0
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
      if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        applyZoom(zoom + 5);
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        applyZoom(zoom - 5);
      } else if (e.key === "0") {
        e.preventDefault();
        applyZoom(100);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [zoom, applyZoom]);

  const apiCtx = useMemo<PanelApiContext>(
    () => ({
      expectedEmail: session?.user?.email || bootstrapUser?.email,
      csrfToken: session?.csrfToken,
      onAccountChanged: (msg) => setAccountDriftWarning(msg),
    }),
    [session, bootstrapUser],
  );

  const apiCtxRef = useRef<PanelApiContext>(apiCtx);
  const shipmentsRef = useRef<OpsShipment[]>(shipments);
  const lastAuthHydrateKeyRef = useRef<string | null>(null);
  useEffect(() => {
    apiCtxRef.current = apiCtx;
  }, [apiCtx]);
  useEffect(() => {
    shipmentsRef.current = shipments;
  }, [shipments]);

  const loadPanelMemoryAndTasks = useCallback(async () => {
    try {
      const sess = await fetchPanelSession();
      if (sess) {
        setSession(sess);
        setAccountDriftWarning(null);
      }
      const effectiveCtx: PanelApiContext = {
        ...apiCtxRef.current,
        expectedEmail: sess?.user?.email || apiCtxRef.current.expectedEmail,
        csrfToken: sess?.csrfToken || apiCtxRef.current.csrfToken,
      };
      lastAuthHydrateKeyRef.current = `${effectiveCtx.expectedEmail || ""}|${effectiveCtx.csrfToken || ""}`;

      const [draftsRes, knowRes, apRes, taiStatusRes] = await Promise.all([
        panelFetchJson<{ ok?: boolean; drafts?: PanelSavedDraft[] }>("/api/panel/drafts", { method: "GET" }, effectiveCtx),
        panelFetchJson<{ ok?: boolean; rules?: PanelKnowledgeRule[]; learnedCount?: number }>(
          "/api/panel/knowledge",
          { method: "GET" },
          effectiveCtx,
        ),
        panelFetchJson<{ ok?: boolean; tasks?: Array<Record<string, unknown>> }>(
          "/api/panel/ap-tasks",
          { method: "GET" },
          effectiveCtx,
        ),
        panelFetchJson<{ ok?: boolean; baseUrl?: string }>("/api/tai/booking/status", { method: "GET" }, effectiveCtx),
      ]);

      if (draftsRes.ok && Array.isArray(draftsRes.data.drafts)) {
        setSavedDrafts(draftsRes.data.drafts);
      }
      if (knowRes.ok) {
        const rules = Array.isArray(knowRes.data.rules) ? knowRes.data.rules : [];
        setKnowledgeRules(rules);
        setLearnedCount(typeof knowRes.data.learnedCount === "number" ? knowRes.data.learnedCount : rules.length);
      }
      if (apRes.ok && Array.isArray(apRes.data.tasks)) {
        setApTasks(apRes.data.tasks.map((t) => normalizeApTaskRecord(t, shipmentsRef.current)));
      }
      if (taiStatusRes.ok && typeof taiStatusRes.data.baseUrl === "string") {
        setTaiPortalUrl(taiStatusRes.data.baseUrl);
      }
    } catch {
      // Keep graceful local state when offline or warming up
    }
  }, []);

  useEffect(() => {
    void loadPanelMemoryAndTasks();
  }, [loadPanelMemoryAndTasks]);

  useEffect(() => {
    const email = session?.user?.email || bootstrapUser?.email || "";
    const csrf = session?.csrfToken || "";
    const nextKey = `${email}|${csrf}`;
    if (lastAuthHydrateKeyRef.current !== null && email && nextKey !== lastAuthHydrateKeyRef.current) {
      void loadPanelMemoryAndTasks();
    }
  }, [session?.user?.email, session?.csrfToken, bootstrapUser?.email, loadPanelMemoryAndTasks]);

  // Subscribe to passive Gmail thread context notifications from extension wrapper
  useEffect(() => {
    return subscribeGmailThreadContext((ctx) => {
      setLiveThread((prev) => ({
        subject: ctx.subject ?? prev?.subject ?? "",
        sender: ctx.sender ?? prev?.sender ?? "",
        timestamp: ctx.timestamp ?? prev?.timestamp ?? "",
        bodyText: ctx.bodyText ?? prev?.bodyText ?? "",
        permalink: ctx.permalink ?? prev?.permalink ?? "",
        messageId: ctx.messageId ?? prev?.messageId,
        attachments: ctx.attachments ?? prev?.attachments ?? [],
      }));
    });
  }, []);

  const handleRefreshAll = useCallback(async () => {
    setRefreshing(true);
    try {
      await Promise.all([onRefresh?.(), loadPanelMemoryAndTasks()]);
      notify("Refreshed live shipments, exceptions & staff session");
    } catch {
      notify("Failed to refresh live data", "error");
    } finally {
      setRefreshing(false);
    }
  }, [onRefresh, loadPanelMemoryAndTasks, notify]);

  const handleInspectLoad = useCallback(
    (shipmentId: string, targetView: "dispatch" | "all-loads" = "dispatch") => {
      setExpandedLoadId(shipmentId);
      navigateView(targetView);
    },
    [navigateView],
  );

  const handleQuickCaptureToBuilder = useCallback(async () => {
    try {
      const cap = await captureGmailThread();
      if (cap.ok && cap.thread) {
        setLiveThread(cap.thread);
        const { ok, data } = await panelFetchJson<{ ok?: boolean; entry?: LoadEntry; summary?: string; message?: string }>(
          "/api/extract-email",
          {
            method: "POST",
            body: JSON.stringify({
              subject: cap.thread.subject,
              sender: cap.thread.sender,
              bodyText: cap.thread.bodyText,
            }),
          },
          apiCtxRef.current,
        );
        if (ok && data.entry) {
          onBuilderChange(data.entry);
          notify(data.summary || "Extracted open Gmail thread into Load Builder");
        } else {
          notify(data.message || "Could not extract load fields from Gmail thread.", "error");
        }
      } else if (!cap.ok) {
        notify(cap.error || "Could not capture the open Gmail thread.", "error");
      }
      navigateView("build-load");
    } catch (err) {
      notify(`Capture failed: ${err instanceof Error ? err.message : String(err)}`, "error");
    }
  }, [navigateView, notify, onBuilderChange]);

  // Compute live Attention count aligned with AttentionView (excluding hidden customers)
  const attentionCount = useMemo(() => {
    const uncovered = safeShipments.filter((raw) => {
      const s = raw as LiveOpsShipment;
      const isCancelled = s.stage === "Cancelled" || /cancel/i.test(String(s.rawStatus || ""));
      if (isCancelled || s.stage === "Delivered") return false;
      return !s.carrier.trim();
    }).length;
    const mismatches = safeShipments.filter((raw) => {
      const s = raw as LiveOpsShipment;
      return Boolean(s.mismatchNote) || (s.buy > 0 && s.sell < s.buy) || !s.po.trim();
    }).length;
    const mismatchEmails = crucialEmails.filter(
      (e) => !e.applied && (e.diffType === "rate_mismatch" || e.diffType === "missing_po"),
    ).length;
    const missingPods = safeShipments.filter((s) => s.stage === "Delivered" && s.podCount === 0).length;
    const missingPodEmails = crucialEmails.filter((e) => !e.applied && e.diffType === "missing_pod").length;
    const containerAlerts = safeShipments.filter(
      (s) =>
        Boolean(s.operationalNote) ||
        Boolean(s.containerEvents && s.containerEvents.some((ev) => ev.kind === "tonu" || ev.kind === "exception")),
    ).length;
    const unbookedTenders = crucialEmails.filter((e) => !e.applied && e.diffType === "new_tender").length;
    const openAp = apTasks.filter((t) => !isApTaskResolved(t.status)).length;
    return uncovered + mismatches + mismatchEmails + missingPods + missingPodEmails + containerAlerts + unbookedTenders + openAp;
  }, [safeShipments, crucialEmails, apTasks]);

  const reconnectHref = useMemo(() => {
    if (typeof window === "undefined") return "/auth/login";
    const returnTo = `${window.location.pathname}${window.location.search}`;
    return `/auth/login?returnTo=${encodeURIComponent(returnTo)}`;
  }, [view]);

  const openApCount = useMemo(
    () => apTasks.filter((t) => !isApTaskResolved(t.status)).length || (kpis?.openApTasks ?? 0),
    [apTasks, kpis],
  );

  return (
    <div
      data-theme="dark"
      className="tk-panel h-full w-full flex flex-col overflow-hidden"
    >
      <PanelTopBar
        fullScreen={fullScreen}
        view={view}
        onNavigate={navigateView}
        shipments={safeShipments}
        onInspectLoad={handleInspectLoad}
        universalQuery={universalQuery}
        onUniversalQueryChange={setUniversalQuery}
        zoom={zoom}
        onZoomStep={(delta) => applyZoom(zoom + delta)}
        onZoomReset={() => applyZoom(100)}
        refreshing={refreshing}
        onRefreshAll={() => void handleRefreshAll()}
        session={session}
        fallbackUser={bootstrapUser}
        attentionCount={attentionCount}
        inboxCount={crucialEmails.length}
        openApCount={openApCount}
        liveThreadSubject={liveThread?.subject || ""}
        onQuickCaptureThread={() => void handleQuickCaptureToBuilder()}
      />

      {/* Cross-Tab Google Workspace Account Drift Warning */}
      {accountDriftWarning && (
        <div
          role="alert"
          className="px-3 py-2 text-[11px] flex items-center justify-between gap-2 shrink-0"
          style={{ background: "#3a1a1a", color: "#fca5a5", borderBottom: "1px solid #6b2a2a" }}
        >
          <span className="truncate">⚠ {accountDriftWarning}</span>
          <a href={reconnectHref} className="underline font-bold shrink-0">
            Reconnect
          </a>
        </div>
      )}

      {/* Subtle Toast Strip inside Standalone Panel */}
      {fullScreen && panelNotice && (
        <div
          className="px-3 py-2 text-xs flex items-center justify-between gap-2 shrink-0"
          style={
            panelNotice.kind === "error"
              ? { background: "#2d1619", color: "#fca5a5", borderBottom: "1px solid #5c2429" }
              : { background: "#122b20", color: "#8ce6b8", borderBottom: "1px solid #21523b" }
          }
        >
          <span className="truncate">
            {panelNotice.kind === "error" ? "✕" : "✓"} {panelNotice.text}
          </span>
          <button type="button" onClick={() => setPanelNotice(null)} className="opacity-75 hover:opacity-100">
            ×
          </button>
        </div>
      )}

      {/* Zoom-Scaled Scrollable Workspace (reflows cleanly with zero horizontal overflow) */}
      <div
        className="flex-1 overflow-y-auto overflow-x-hidden pf-scroll px-3.5 py-3.5"
        style={{ zoom: zoom / 100 }}
      >
        <div className={fullScreen ? "max-w-2xl mx-auto w-full" : "w-full"}>
          {view === "home" && (
            <HomeLauncherView
              onNavigate={navigateView}
              attentionCount={attentionCount}
              inboxCount={crucialEmails.length}
              shipments={safeShipments}
              customers={safeCustomers}
              facilities={facilities}
              kpis={kpis}
              taiPortalUrl={taiPortalUrl}
            />
          )}

          {view === "inbox" && (
            <InboxStreamView
              crucialEmails={crucialEmails}
              shipments={safeShipments}
              onBuilderChange={onBuilderChange}
              onThreadSelected={setLiveThread}
              onInspectLoad={handleInspectLoad}
              onNavigate={navigateView}
              onRefreshBootstrap={async () => {
                await onRefresh?.();
              }}
              apiCtx={apiCtx}
              onToast={notify}
            />
          )}

          {view === "attention" && (
            <AttentionView
              shipments={safeShipments}
              crucialEmails={crucialEmails}
              apTasks={apTasks}
              onInspectLoad={handleInspectLoad}
              onApplyEmailAction={onApplyEmailAction}
              onUploadPod={onUploadPod}
              onExtractTenderToBuilder={onExtractTender}
              onNavigate={navigateView}
            />
          )}

          {view === "dispatch" && (
            <DispatchBoardView
              shipments={safeShipments}
              carriers={carriers}
              expandedId={expandedLoadId}
              onExpandChange={setExpandedLoadId}
              apiCtx={apiCtx}
              onRefresh={async () => {
                await onRefresh?.();
              }}
              onToast={notify}
              onUploadPod={onUploadPod}
              onOpenBol={(shipmentId) => {
                setBolTargetId(shipmentId);
                navigateView("tools-bol");
              }}
              onOpenDashboardLoad={onOpenDashboardLoad}
              isLiveSync={isLiveSync}
            />
          )}

          {view === "all-loads" && (
            <AllLoadsView
              shipments={safeShipments}
              universalQuery={universalQuery}
              expandedId={expandedLoadId}
              onExpandChange={setExpandedLoadId}
              apiCtx={apiCtx}
              onRefresh={async () => {
                await onRefresh?.();
              }}
              onToast={notify}
              onUploadPod={onUploadPod}
              onOpenBol={(shipmentId) => {
                setBolTargetId(shipmentId);
                navigateView("tools-bol");
              }}
              onCopyToBuilder={onBuilderChange}
              onNavigate={navigateView}
            />
          )}

          {view === "rates" && (
            <RatesView
              shipments={safeShipments}
              builderEntry={builderEntry}
              onBuilderChange={onBuilderChange}
              onSendToQuote={(patch) => setQuoteDraft((prev) => ({ ...prev, ...patch }))}
              onNavigate={navigateView}
              apiCtx={apiCtx}
              onToast={notify}
            />
          )}

          {view === "tools" && (
            <ToolsView
              builderEntry={builderEntry}
              onBuilderChange={onBuilderChange}
              onNavigate={navigateView}
              onToast={notify}
            />
          )}

          {view === "sales" && (
            <SalesPanelView
              leads={crmLeads}
              customers={safeCustomers}
              shipments={safeShipments}
              builderEntry={builderEntry}
              onBuilderChange={onBuilderChange}
              apiCtx={apiCtx}
              onRefresh={async () => {
                await onRefresh?.();
              }}
              onToast={notify}
              onNavigate={navigateView}
            />
          )}

          {view === "build-load" && (
            <LoadBuilderPanelView
              compact={!fullScreen}
              entry={builderEntry}
              onChange={onBuilderChange}
              facilities={facilities}
              customers={safeCustomers}
              carriers={carriers}
              savedDrafts={savedDrafts}
              knowledgeRules={knowledgeRules}
              learnedCount={learnedCount}
              onRefreshMemory={loadPanelMemoryAndTasks}
              onRefreshBootstrap={async () => {
                await onRefresh?.();
              }}
              onBooked={(ids, msg) => {
                notify(msg, "ok");
                onBooked(ids, msg);
                if (ids[0]) setExpandedLoadId(ids[0]);
                navigateView("dispatch");
              }}
              onToast={notify}
              onExtractSampleTender={onExtractTender}
              onNavigate={navigateView}
              liveThread={liveThread}
              onThreadCaptured={setLiveThread}
              apiCtx={apiCtx}
            />
          )}

          {view === "tools-bol" && (
            <BolGeneratorView
              shipments={safeShipments}
              builderEntry={builderEntry}
              initialShipmentId={bolTargetId}
              apiCtx={apiCtx}
              onToast={notify}
            />
          )}

          {view === "quote-builder" && (
            <QuoteBuilderView
              quote={quoteDraft}
              onQuoteChange={setQuoteDraft}
              builderEntry={builderEntry}
              onBuilderChange={onBuilderChange}
              onNavigate={navigateView}
              onToast={notify}
            />
          )}

          {view === "pod" && (
            <PodFilesView
              shipments={safeShipments}
              onUploadPod={onUploadPod}
              onRefresh={async () => {
                await onRefresh?.();
              }}
              onToast={notify}
              onInspectLoad={(id) => handleInspectLoad(id, "dispatch")}
            />
          )}

          {view === "check-email" && (
            <CheckEmailView
              shipments={safeShipments}
              crucialEmails={crucialEmails}
              liveThread={liveThread}
              onThreadCaptured={setLiveThread}
              onInspectLoad={handleInspectLoad}
              onNavigate={navigateView}
              apiCtx={apiCtx}
              onToast={notify}
            />
          )}

          {view === "ai-assistant" && (
            <AiAssistantView
              chatHistory={chatHistory}
              onAskAi={onAskAi}
              liveThread={liveThread}
              crucialEmails={crucialEmails}
              onThreadCaptured={setLiveThread}
              onToast={notify}
            />
          )}

          {view === "ap-tasks" && (
            <ApEmailsView
              tasks={apTasks}
              onRefreshTasks={loadPanelMemoryAndTasks}
              onInspectLoad={handleInspectLoad}
              apiCtx={apiCtx}
              onToast={notify}
            />
          )}
        </div>
      </div>
    </div>
  );
};
