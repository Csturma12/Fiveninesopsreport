/**
 * ISO 6346 container number extractor & operational exception synthesizer
 * for IMC / Intermodal / Drayage email correlation.
 */

const CONTAINER_REGEX = /\b([A-Z]{3}[UJZ])\s*-?\s*(\d{6})\s*-?\s*(\d)\b/gi;

export function formatContainerCompact(raw: string): string {
  return String(raw || "")
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();
}

export function formatContainerHyphenated(raw: string): string {
  const compact = formatContainerCompact(raw);
  if (/^[A-Z]{3}[UJZ]\d{7}$/.test(compact)) {
    return `${compact.slice(0, 10)}-${compact.slice(10)}`;
  }
  return String(raw || "").trim().toUpperCase();
}

export function sameContainerNumber(a?: string | null, b?: string | null): boolean {
  const ca = formatContainerCompact(a || "");
  const cb = formatContainerCompact(b || "");
  return Boolean(ca && cb && ca === cb);
}

function isValidIso6346CheckDigit(compact: string): boolean {
  if (!/^[A-Z]{3}[UJZ]\d{7}$/.test(compact)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    let val: number;
    if (i < 4) {
      const code = compact.charCodeAt(i) - 55;
      val = code + Math.floor((code - 1) / 10);
    } else {
      val = compact.charCodeAt(i) - 48;
    }
    sum += val * (1 << i);
  }
  return (sum % 11) % 10 === compact.charCodeAt(10) - 48;
}

export function extractContainerNumbers(text: string): string[] {
  const found = new Set<string>();
  const src = String(text || "");
  for (const match of src.matchAll(CONTAINER_REGEX)) {
    const compact = `${match[1].toUpperCase()}${match[2]}${match[3]}`;
    if (!isValidIso6346CheckDigit(compact)) continue;
    const canonical = `${match[1].toUpperCase()}${match[2]}-${match[3]}`;
    found.add(canonical);
  }
  return Array.from(found);
}

export function extractContainerVariants(text: string): Array<{ hyphenated: string; compact: string }> {
  return extractContainerNumbers(text).map((hyphenated) => ({
    hyphenated,
    compact: formatContainerCompact(hyphenated),
  }));
}

export function buildGmailContainerSearchUrl(
  containerNumber?: string,
  shipmentId?: string,
  subject?: string,
): string {
  const terms: string[] = [];
  if (containerNumber && formatContainerCompact(containerNumber)) {
    const hyphenated = formatContainerHyphenated(containerNumber);
    const compact = formatContainerCompact(containerNumber);
    terms.push(`"${hyphenated}"`, `"${compact}"`);
  }
  if (shipmentId && shipmentId !== "NEW" && /^\d+$/.test(shipmentId.trim())) {
    terms.push(`"${shipmentId.trim()}"`);
  }
  if (terms.length === 0 && subject) {
    terms.push(subject.trim());
  }
  return `https://mail.google.com/mail/u/0/#search/${encodeURIComponent(terms.join(" OR ") || "freight")}`;
}

export interface ContainerExceptionSummary {
  hasTonu: boolean;
  hasEquipmentIssue: boolean;
  hasHoldOrDemurrage: boolean;
  note: string | null;
}

export function synthesizeContainerExceptionNote(texts: Array<string | null | undefined>): ContainerExceptionSummary {
  const combined = texts
    .map((t) => String(t || "").trim())
    .filter(Boolean)
    .join("\n");

  if (!combined) {
    return { hasTonu: false, hasEquipmentIssue: false, hasHoldOrDemurrage: false, note: null };
  }

  const normalized = combined.replace(/[\u2018\u2019]/g, "'");
  const tonuCheckText = normalized.replace(
    /\b(?:no|not(?:\s+a)?|without(?:\s+a)?|zero)\s+tonu\b|\btonu\s+(?:was\s+)?(?:waived|not\s+applicable|n\/a|avoided)\b/gi,
    "",
  );
  const hasTonu = /\btonu\b|truck\s+order\s+not\s+used|carrier\s+confirmation\s+tonu/i.test(tonuCheckText);
  const hasForkliftMention = /\bforklift\b/i.test(normalized);
  const hasForklift =
    hasForkliftMention &&
    /\b(?:went\s+down|broke\s+down|broken|is\s+down|down\s+for\s+repair|waiting\s+(?:on|for)[^.\n]{0,40}\brepair(?:ed|s)?|out\s+of\s+(?:service|order)|malfunction)\b/i.test(
      normalized,
    );
  const hasOtherEquipmentIssue =
    /\b(?:went\s+down|broke\s+down|broken\s+down|crane\s+(?:is\s+down|went\s+down|broke\s+down|issue|delay)|waiting\s+(?:on|for)[^.\n]{0,40}\brepair(?:ed|s)?|did(?:n't|\s+not)\s+pick\s*up|unable\s+to\s+(?:load|pick\s*up))\b/i.test(
      normalized,
    );
  const hasEquipmentIssue = hasForklift || hasOtherEquipmentIssue;
  const hasHoldOrDemurrage =
    /customs\s+hold|freight\s+hold|demurrage|per\s+diem|last\s+free\s+day|\blfd\b|detention/i.test(normalized);

  if (hasTonu && hasEquipmentIssue) {
    const detail = hasForklift
      ? "Forklift went down at facility — paid TONU and waiting for forklift to be repaired before rescheduling pickup."
      : "Equipment issue prevented pickup — TONU paid; waiting for facility repair/release to reschedule.";
    return {
      hasTonu,
      hasEquipmentIssue,
      hasHoldOrDemurrage,
      note: `⚠ TONU PAID · DID NOT PICK UP: ${detail}`,
    };
  }

  if (hasTonu) {
    return {
      hasTonu,
      hasEquipmentIssue,
      hasHoldOrDemurrage,
      note: "⚠ TONU ISSUE DETECTED IN EMAIL THREAD — review Carrier Confirmation TONU before dispatching another truck.",
    };
  }

  if (hasEquipmentIssue) {
    return {
      hasTonu,
      hasEquipmentIssue,
      hasHoldOrDemurrage,
      note: hasForklift
        ? "⚠ PICKUP DELAYED: Forklift breakdown reported at shipper — waiting on repair."
        : "⚠ PICKUP EXCEPTION: Equipment/loading issue reported in container emails.",
    };
  }

  if (hasHoldOrDemurrage) {
    return {
      hasTonu,
      hasEquipmentIssue,
      hasHoldOrDemurrage,
      note: "⚠ CONTAINER ALERT: Hold / LFD / Detention mentioned in container emails — verify terminal release.",
    };
  }

  return { hasTonu, hasEquipmentIssue, hasHoldOrDemurrage, note: null };
}
