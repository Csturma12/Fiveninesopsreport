import React, { useEffect, useMemo, useState } from "react";
import type { CrmLeadItem, CrmLeadSource, CrmLeadStage, CustomerOption, OpsShipment } from "@shared/tai-webhook-schema";
import { buildExistingCustomerSet, isKnownExistingCustomer } from "./panel/panelTypes";
import {
  AlertTriangle,
  Download,
  Edit3,
  ExternalLink,
  Plus,
  Rocket,
  Search,
  Send,
  Trash2,
  Upload,
} from "lucide-react";

interface SalesOpsCrmViewProps {
  leads: CrmLeadItem[];
  customers?: CustomerOption[];
  shipments?: OpsShipment[];
  crmWebhookUrl: string;
  onAddLead: (payload: Partial<CrmLeadItem>) => Promise<boolean>;
  onBulkImportLeads: (leads: Array<Partial<CrmLeadItem>>) => Promise<boolean>;
  onUpdateLead: (id: string, patch: Partial<CrmLeadItem>) => Promise<boolean>;
  onDeleteLead: (id: string) => Promise<boolean>;
  onPushLead: (id: string) => Promise<void>;
  onBuildLoadFromLead: (lead: CrmLeadItem) => void;
}

const STAGES: CrmLeadStage[] = ["New", "Researching", "Contacted", "Qualified", "Converted"];
const SOURCES: CrmLeadSource[] = ["Manual", "Clay", "ImportYeti", "Gmail", "Quote"];

function exportForClay(leads: CrmLeadItem[]) {
  const cell = (v: string) => `"${(/^[=+@\-\t\r]/.test(v) ? "'" + v : v).replace(/"/g, '""')}"`;
  const rows = [
    ["Lead ID", "Company Name", "Location", "Source", "Contact Name", "Work Email", "Phone", "Stage", "Evidence", "Lanes"],
    ...leads.map((l) => [
      l.id,
      l.company,
      l.location,
      l.source,
      l.contact,
      l.email,
      l.phone,
      l.status,
      l.evidence,
      l.estimatedLanes || "",
    ]),
  ];
  const blob = new Blob([rows.map((r) => r.map(cell).join(",")).join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "salesops-leads-for-clay.csv";
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function parseDelimitedRecords(raw: string): string[][] {
  let delim = ",";
  let inQuotes = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '"') {
      if (inQuotes && raw[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && (ch === "\n" || ch === "\r")) {
      break;
    } else if (!inQuotes && ch === "\t") {
      delim = "\t";
      break;
    }
  }

  const rows: string[][] = [];
  let row: string[] = [];
  let field = "";
  inQuotes = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inQuotes) {
      if (ch === '"') {
        if (raw[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"' && field.length === 0) {
      inQuotes = true;
    } else if (ch === delim) {
      row.push(field.trim());
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && raw[i + 1] === "\n") i++;
      row.push(field.trim());
      field = "";
      if (row.some((cell) => cell.length > 0)) rows.push(row);
      row = [];
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((cell) => cell.length > 0)) rows.push(row);
  return rows;
}

function parseSimpleCsv(raw: string): Array<Partial<CrmLeadItem>> {
  const rows = parseDelimitedRecords(raw);
  if (rows.length === 0) return [];

  const header = rows[0].map((h) => h.toLowerCase().replace(/[^a-z0-9]/g, ""));
  const hasHeader = header.some((h) => ["company", "companyname"].includes(h));
  const dataRows = hasHeader ? rows.slice(1) : rows;

  return dataRows
    .map((cols) => {
      if (!hasHeader) {
        return {
          company: cols[0] || "",
          contact: cols[1] || "",
          email: cols[2] || "",
          phone: cols[3] || "",
          location: cols[4] || "",
          evidence: cols[5] || "",
          source: "Clay" as CrmLeadSource,
        };
      }
      const getCol = (...names: string[]) => {
        const idx = header.findIndex((h) => names.includes(h));
        return idx >= 0 ? cols[idx] || "" : "";
      };
      return {
        company: getCol("company", "companyname"),
        contact: getCol("contact", "contactname", "name"),
        email: getCol("email", "workemail"),
        phone: getCol("phone", "phonenumber"),
        location: getCol("location", "citystate", "city"),
        evidence: getCol("evidence", "notes", "reason"),
        estimatedLanes: getCol("lanes", "estimatedlanes"),
        source: "Clay" as CrmLeadSource,
      };
    })
    .filter((r) => Boolean(r.company));
}

export const SalesOpsCrmView: React.FC<SalesOpsCrmViewProps> = ({
  leads,
  customers = [],
  shipments = [],
  crmWebhookUrl,
  onAddLead,
  onBulkImportLeads,
  onUpdateLead,
  onDeleteLead,
  onPushLead,
  onBuildLoadFromLead,
}) => {
  const [stageFilter, setStageFilter] = useState<CrmLeadStage | "All">("All");
  const [search, setSearch] = useState("");
  const [showAddForm, setShowAddForm] = useState(false);
  const [showImport, setShowImport] = useState(false);
  const [csvText, setCsvText] = useState("");
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [creatingLead, setCreatingLead] = useState(false);
  const [importingCsv, setImportingCsv] = useState(false);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editingLead, setEditingLead] = useState<CrmLeadItem | null>(null);

  useEffect(() => {
    if (!editingLead) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !savingEdit) {
        setEditingLead(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [editingLead, savingEdit]);

  const [newLead, setNewLead] = useState({
    company: "",
    contact: "",
    email: "",
    phone: "",
    location: "",
    source: "Manual" as CrmLeadSource,
    status: "New" as CrmLeadStage,
    followUp: "",
    evidence: "",
    estimatedLanes: "",
  });

  const existingCustomerKeys = useMemo(
    () => buildExistingCustomerSet(customers, shipments),
    [customers, shipments],
  );

  // Strictly net-new prospects ONLY — strip any existing active TAI / shipment customer
  const netNewLeads = useMemo(
    () => leads.filter((l) => !isKnownExistingCustomer(l.company, existingCustomerKeys)),
    [leads, existingCustomerKeys],
  );

  const typedCompanyIsExisting = useMemo(
    () => isKnownExistingCustomer(newLead.company, existingCustomerKeys),
    [newLead.company, existingCustomerKeys],
  );

  const externalCrmUrl = useMemo(() => {
    try {
      return new URL(crmWebhookUrl).origin;
    } catch {
      return "https://salesops-dashboard-coral-seven.vercel.app";
    }
  }, [crmWebhookUrl]);

  const counts = useMemo(() => {
    const out: Record<string, number> = { All: netNewLeads.length };
    for (const st of STAGES) out[st] = 0;
    for (const l of netNewLeads) out[l.status] = (out[l.status] || 0) + 1;
    return out;
  }, [netNewLeads]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return netNewLeads.filter((l) => {
      if (stageFilter !== "All" && l.status !== stageFilter) return false;
      if (!q) return true;
      return `${l.company} ${l.contact} ${l.email} ${l.location} ${l.evidence} ${l.estimatedLanes || ""}`
        .toLowerCase()
        .includes(q);
    });
  }, [netNewLeads, stageFilter, search]);

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newLead.company.trim() || typedCompanyIsExisting || creatingLead) return;
    setCreatingLead(true);
    try {
      const ok = await onAddLead(newLead);
      if (!ok) return;
      setNewLead({
        company: "",
        contact: "",
        email: "",
        phone: "",
        location: "",
        source: "Manual",
        status: "New",
        followUp: "",
        evidence: "",
        estimatedLanes: "",
      });
      setShowAddForm(false);
    } finally {
      setCreatingLead(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--pf-action)" }}>
            Pipeline, Clay / ImportYeti Capture &amp; 1-Click Quote Conversion
          </div>
          <h1 className="text-xl font-semibold tracking-tight mt-0.5">SalesOps CRM &amp; Leads</h1>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => {
              setShowAddForm(!showAddForm);
              setShowImport(false);
            }}
            className="px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5"
            style={{ background: "var(--pf-action)", color: "#ffffff" }}
          >
            <Plus size={13} /> New Lead
          </button>
          <button
            type="button"
            onClick={() => {
              setShowImport(!showImport);
              setShowAddForm(false);
            }}
            className="px-3 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5"
            style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
          >
            <Upload size={13} /> Import CSV
          </button>
          <button
            type="button"
            disabled={filtered.length === 0}
            onClick={() => exportForClay(filtered)}
            className="px-3 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1.5"
            style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
          >
            <Download size={13} /> Export Clay CSV
          </button>
          <a
            href={externalCrmUrl}
            target="_blank"
            rel="noreferrer"
            className="px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5"
            style={{ background: "var(--pf-info-dim)", color: "var(--pf-info)", border: "1px solid var(--pf-border)" }}
          >
            <ExternalLink size={12} /> Open SalesOps Dashboard
          </a>
        </div>
      </div>

      {/* Add Lead Form */}
      {showAddForm && (
        <form
          onSubmit={handleCreateSubmit}
          className="p-4 rounded-xl space-y-3"
          style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-action)" }}
        >
          <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--pf-text-muted)" }}>
            Add Net-New SalesOps Prospect (Existing TAI Customers Automatically Excluded)
          </div>
          {typedCompanyIsExisting && (
            <div
              role="alert"
              className="p-2.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 w-full"
              style={{
                background: "var(--pf-warning-dim)",
                color: "var(--pf-warning)",
                border: "1px solid var(--pf-warning)",
              }}
            >
              <AlertTriangle size={14} /> &ldquo;{newLead.company.trim()}&rdquo; is already an active TAI customer — SalesOps CRM only accepts net-new prospects.
            </div>
          )}
          <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            <input
              required
              value={newLead.company}
              onChange={(e) => setNewLead({ ...newLead, company: e.target.value })}
              placeholder="Company Name *"
              className="pf-input font-semibold"
            />
            <input
              value={newLead.contact}
              onChange={(e) => setNewLead({ ...newLead, contact: e.target.value })}
              placeholder="Contact Name"
              className="pf-input"
            />
            <input
              type="email"
              value={newLead.email}
              onChange={(e) => setNewLead({ ...newLead, email: e.target.value })}
              placeholder="Work Email"
              className="pf-input"
            />
            <input
              value={newLead.phone}
              onChange={(e) => setNewLead({ ...newLead, phone: e.target.value })}
              placeholder="Phone"
              className="pf-input font-mono"
            />
            <input
              value={newLead.location}
              onChange={(e) => setNewLead({ ...newLead, location: e.target.value })}
              placeholder="City, ST ZIP"
              className="pf-input"
            />
            <input
              value={newLead.estimatedLanes}
              onChange={(e) => setNewLead({ ...newLead, estimatedLanes: e.target.value })}
              placeholder="Target Lanes / Equipment"
              className="pf-input"
            />
            <select
              value={newLead.source}
              onChange={(e) => setNewLead({ ...newLead, source: e.target.value as CrmLeadSource })}
              className="pf-input"
            >
              {SOURCES.map((src) => (
                <option key={src} value={src}>
                  Source: {src}
                </option>
              ))}
            </select>
            <input
              type="date"
              value={newLead.followUp}
              onChange={(e) => setNewLead({ ...newLead, followUp: e.target.value })}
              className="pf-input font-mono"
            />
          </div>
          <textarea
            rows={2}
            value={newLead.evidence}
            onChange={(e) => setNewLead({ ...newLead, evidence: e.target.value })}
            placeholder="Shipping evidence, ImportYeti volume, commodity fit, or call notes…"
            className="pf-input"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={creatingLead}
              onClick={() => setShowAddForm(false)}
              className="px-3 py-1.5 rounded-lg text-xs disabled:opacity-45"
              style={{ background: "var(--pf-surface-raised)" }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={typedCompanyIsExisting || creatingLead}
              className="px-4 py-1.5 rounded-lg text-xs font-bold disabled:opacity-45"
              style={{ background: "var(--pf-primary)", color: "var(--pf-primary-fg)" }}
            >
              {creatingLead ? "Saving…" : "Save Lead to CRM"}
            </button>
          </div>
        </form>
      )}

      {/* CSV Import Box */}
      {showImport && (
        <div
          className="p-4 rounded-xl space-y-2.5"
          style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-primary)" }}
        >
          <div className="text-xs font-semibold uppercase tracking-wider" style={{ color: "var(--pf-text-muted)" }}>
            Paste CSV / TSV Rows (Company, Contact, Email, Phone, Location, Evidence)
          </div>
          {importNotice && (
            <div
              role="alert"
              className="p-2.5 rounded-lg text-xs font-semibold"
              style={{
                background: "var(--pf-warning-dim)",
                color: "var(--pf-warning)",
                border: "1px solid var(--pf-warning)",
              }}
            >
              {importNotice}
            </div>
          )}
          <textarea
            rows={4}
            value={csvText}
            onChange={(e) => {
              setCsvText(e.target.value);
              if (importNotice) setImportNotice(null);
            }}
            placeholder={"Company Name, Contact Name, Email, Phone, Location, Evidence\nAcme Refractories, Jane Doe, jdoe@acme.com, 555-221-9000, Pittsburgh PA, 10 flatbed loads/mo"}
            className="pf-input font-mono"
          />
          <div className="flex justify-end gap-2">
            <button
              type="button"
              disabled={importingCsv}
              onClick={() => {
                setShowImport(false);
                setImportNotice(null);
              }}
              className="px-3 py-1.5 rounded-lg text-xs disabled:opacity-45"
              style={{ background: "var(--pf-surface-raised)" }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={importingCsv || !csvText.trim()}
              onClick={async () => {
                const rawParsed = parseSimpleCsv(csvText);
                if (rawParsed.length === 0) {
                  setImportNotice("No valid rows with a company name were found in the pasted CSV.");
                  return;
                }
                const existingLeadKeys = new Set(leads.map((l) => l.company.trim().toLowerCase()).filter(Boolean));
                let skippedExisting = 0;
                let skippedDup = 0;
                const seenBatch = new Set<string>();
                const toImport: Array<Partial<CrmLeadItem>> = [];
                for (const r of rawParsed) {
                  const key = String(r.company || "").trim().toLowerCase();
                  if (isKnownExistingCustomer(r.company, existingCustomerKeys)) {
                    skippedExisting += 1;
                    continue;
                  }
                  if (existingLeadKeys.has(key) || seenBatch.has(key)) {
                    skippedDup += 1;
                    continue;
                  }
                  seenBatch.add(key);
                  toImport.push(r);
                }
                if (toImport.length === 0) {
                  const reasons: string[] = [];
                  if (skippedExisting > 0) reasons.push(`${skippedExisting} existing customer${skippedExisting === 1 ? "" : "s"}`);
                  if (skippedDup > 0) reasons.push(`${skippedDup} duplicate${skippedDup === 1 ? "" : "s"}`);
                  setImportNotice(`All ${rawParsed.length} row(s) were skipped (${reasons.join(", ")}). Nothing was imported.`);
                  return;
                }
                setImportingCsv(true);
                setImportNotice(null);
                try {
                  const ok = await onBulkImportLeads(toImport);
                  if (!ok) {
                    setImportNotice("Import failed — your pasted rows were kept so you can retry.");
                    return;
                  }
                  setCsvText("");
                  setShowImport(false);
                } finally {
                  setImportingCsv(false);
                }
              }}
              className="px-4 py-1.5 rounded-lg text-xs font-bold disabled:opacity-45"
              style={{ background: "var(--pf-primary)", color: "var(--pf-primary-fg)" }}
            >
              {importingCsv ? "Importing…" : "Import Rows"}
            </button>
          </div>
        </div>
      )}

      {/* Stage Filter Pills & Search */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap gap-1.5">
          {(["All", ...STAGES] as const).map((st) => {
            const active = stageFilter === st;
            return (
              <button
                key={st}
                type="button"
                onClick={() => setStageFilter(st)}
                className="px-3 py-1.5 rounded-full text-xs font-medium transition-all"
                style={{
                  background: active ? "var(--pf-action)" : "var(--pf-surface)",
                  color: active ? "#ffffff" : "var(--pf-text-muted)",
                  border: `1px solid ${active ? "var(--pf-action)" : "var(--pf-border)"}`,
                }}
              >
                {st} · {counts[st] ?? 0}
              </button>
            );
          })}
        </div>

        <div
          className="flex items-center gap-2 px-3 py-1.5 rounded-lg min-w-[240px]"
          style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
        >
          <Search size={13} style={{ color: "var(--pf-text-muted)" }} />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Filter leads by company, email, lane…"
            className="bg-transparent border-0 outline-none text-xs w-full"
            style={{ color: "var(--pf-text)" }}
          />
        </div>
      </div>

      {/* Leads List */}
      <div className="space-y-2.5">
        {filtered.length === 0 ? (
          <div
            className="p-8 rounded-xl text-center text-xs"
            style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)", color: "var(--pf-text-muted)" }}
          >
            No SalesOps leads match this view. Click <strong>+ New Lead</strong> above to add one.
          </div>
        ) : (
          filtered.map((lead) => (
            <div
              key={lead.id}
              className="p-4 rounded-xl flex flex-col lg:flex-row lg:items-center justify-between gap-4"
              style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
            >
              <div className="flex-1 min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-semibold">{lead.company}</span>
                  <span
                    className="font-mono text-[10px] px-2 py-0.5 rounded font-semibold"
                    style={{ background: "var(--pf-surface-raised)", color: "var(--pf-text-muted)" }}
                  >
                    {lead.source}
                  </span>
                  {lead.location && (
                    <span className="text-xs font-mono" style={{ color: "var(--pf-text-muted)" }}>
                      · {lead.location}
                    </span>
                  )}
                  {lead.pushedToVercelCrm && (
                    <span
                      className="font-mono text-[10px] px-1.5 py-0.5 rounded"
                      style={{ background: "var(--pf-primary-dim)", color: "var(--pf-primary)" }}
                    >
                      ✓ SalesOps Synced
                    </span>
                  )}
                </div>

                <div className="text-xs flex flex-wrap items-center gap-3" style={{ color: "var(--pf-text-muted)" }}>
                  <span>{lead.contact || "No contact yet"}</span>
                  {lead.email && (
                    <a href={`mailto:${lead.email}`} className="underline" style={{ color: "var(--pf-primary)" }}>
                      {lead.email}
                    </a>
                  )}
                  {lead.phone && <span className="font-mono">{lead.phone}</span>}
                  {lead.followUp && <span className="font-mono">Follow-up: {lead.followUp}</span>}
                </div>

                {(lead.evidence || lead.estimatedLanes) && (
                  <div className="text-xs leading-relaxed" style={{ color: "var(--pf-text-subtle)" }}>
                    {lead.estimatedLanes ? <strong style={{ color: "var(--pf-text-muted)" }}>{lead.estimatedLanes} — </strong> : null}
                    {lead.evidence}
                  </div>
                )}
              </div>

              {/* Actions + Stage Selector + Delete */}
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <select
                  value={lead.status}
                  onChange={(e) => onUpdateLead(lead.id, { status: e.target.value as CrmLeadStage })}
                  className="pf-input !w-auto font-semibold"
                  title="Update SalesOps stage"
                >
                  {STAGES.map((st) => (
                    <option key={st} value={st}>
                      {st}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => onBuildLoadFromLead(lead)}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1"
                  style={{ background: "var(--pf-primary-dim)", color: "var(--pf-primary)" }}
                  title="Send company/lane into Compact Load Builder"
                >
                  <Rocket size={12} /> Quote / Load
                </button>

                <button
                  type="button"
                  onClick={() => onPushLead(lead.id)}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1"
                  style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
                  title="Push lead webhook to SalesOps Vercel CRM"
                >
                  <Send size={12} /> Push CRM
                </button>

                <button
                  type="button"
                  onClick={() => setEditingLead(lead)}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-medium inline-flex items-center gap-1"
                  style={{ background: "var(--pf-surface-raised)", border: "1px solid var(--pf-border)" }}
                >
                  <Edit3 size={12} /> Edit
                </button>

                <button
                  type="button"
                  onClick={() => onDeleteLead(lead.id)}
                  className="px-2.5 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1"
                  style={{
                    background: "var(--pf-danger-dim)",
                    color: "var(--pf-danger)",
                    border: "1px solid rgba(226,75,74,0.35)",
                  }}
                  title="Delete lead from SalesOps CRM"
                >
                  <Trash2 size={12} /> Delete
                </button>
              </div>
            </div>
          ))
        )}
      </div>

      {/* Inline Edit Lead Modal */}
      {editingLead && (
        <div
          onClick={() => !savingEdit && setEditingLead(null)}
          className="fixed inset-0 z-50 bg-black/70 flex items-center justify-center p-4"
        >
          <form
            role="dialog"
            aria-modal="true"
            aria-label={`Edit lead ${editingLead.company}`}
            onClick={(e) => e.stopPropagation()}
            onSubmit={async (e) => {
              e.preventDefault();
              if (savingEdit) return;
              setSavingEdit(true);
              try {
                const ok = await onUpdateLead(editingLead.id, editingLead);
                if (ok) setEditingLead(null);
              } finally {
                setSavingEdit(false);
              }
            }}
            className="max-w-lg w-full p-5 rounded-2xl space-y-3 shadow-2xl"
            style={{ background: "var(--pf-surface)", border: "1px solid var(--pf-border)" }}
          >
            <div className="flex items-center justify-between">
              <h3 className="text-base font-semibold">Edit Lead · {editingLead.company}</h3>
              <button
                type="button"
                disabled={savingEdit}
                onClick={async () => {
                  if (savingEdit) return;
                  const id = editingLead.id;
                  setSavingEdit(true);
                  try {
                    const ok = await onDeleteLead(id);
                    if (ok) setEditingLead(null);
                  } finally {
                    setSavingEdit(false);
                  }
                }}
                className="px-2.5 py-1 rounded text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-45"
                style={{ background: "var(--pf-danger-dim)", color: "var(--pf-danger)" }}
              >
                <Trash2 size={12} /> Delete Lead
              </button>
            </div>
            <div className="grid grid-cols-2 gap-2.5 text-xs">
              <label>
                Stage
                <select
                  value={editingLead.status}
                  onChange={(e) => setEditingLead({ ...editingLead, status: e.target.value as CrmLeadStage })}
                  className="pf-input mt-1"
                >
                  {STAGES.map((s) => (
                    <option key={s} value={s}>
                      {s}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Follow-up Date
                <input
                  type="date"
                  value={editingLead.followUp}
                  onChange={(e) => setEditingLead({ ...editingLead, followUp: e.target.value })}
                  className="pf-input mt-1 font-mono"
                />
              </label>
              <label>
                Contact Name
                <input
                  value={editingLead.contact}
                  onChange={(e) => setEditingLead({ ...editingLead, contact: e.target.value })}
                  className="pf-input mt-1"
                />
              </label>
              <label>
                Email
                <input
                  value={editingLead.email}
                  onChange={(e) => setEditingLead({ ...editingLead, email: e.target.value })}
                  className="pf-input mt-1"
                />
              </label>
              <label>
                Phone
                <input
                  value={editingLead.phone}
                  onChange={(e) => setEditingLead({ ...editingLead, phone: e.target.value })}
                  className="pf-input mt-1 font-mono"
                />
              </label>
              <label>
                Owner
                <input
                  value={editingLead.owner}
                  onChange={(e) => setEditingLead({ ...editingLead, owner: e.target.value })}
                  className="pf-input mt-1"
                />
              </label>
            </div>
            <label className="block text-xs">
              Shipping Evidence / Notes
              <textarea
                rows={3}
                value={editingLead.evidence}
                onChange={(e) => setEditingLead({ ...editingLead, evidence: e.target.value })}
                className="pf-input mt-1"
              />
            </label>
            <div className="flex justify-end gap-2 pt-1">
              <button
                type="button"
                disabled={savingEdit}
                onClick={() => setEditingLead(null)}
                className="px-3 py-1.5 rounded-lg text-xs disabled:opacity-45"
                style={{ background: "var(--pf-surface-raised)" }}
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="px-4 py-1.5 rounded-lg text-xs font-bold disabled:opacity-45"
                style={{ background: "var(--pf-primary)", color: "var(--pf-primary-fg)" }}
              >
                {savingEdit ? "Saving…" : "Save Changes"}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
