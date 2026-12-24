import type { SavedFacility } from "../shared/tai-webhook-schema";

/**
 * Google address suggestions and road miles, ported from primary-freight-dashboard
 * (`server/address-routes.ts`, `server/truckload-quote/distance.ts`). Server-side only: the key never
 * reaches the browser.
 */

export interface GoogleMapsDeps {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
  skipCache?: boolean;
}

// ---------- Road miles ----------

export interface LaneDistanceInput {
  fromCity?: string;
  fromState?: string;
  fromZip?: string;
  toCity?: string;
  toState?: string;
  toZip?: string;
}

export interface LaneDistanceResult {
  miles: number | null;
  source: "google_routes" | "google_distance_matrix" | "unconfigured" | "incomplete" | "unavailable";
  cached?: boolean;
}

const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_ENTRIES = 500;
/** Two lookups can run back to back while someone waits for a quote. */
const LOOKUP_TIMEOUT_MS = 3_000;
const METERS_PER_MILE = 1609.344;
const CANADA = new Set(["AB", "BC", "MB", "NB", "NL", "NS", "NT", "NU", "ON", "PE", "QC", "SK", "YT"]);
const distanceCache = new Map<string, { expiresAt: number; result: LaneDistanceResult }>();

export function clearLaneDistanceCache(): void {
  distanceCache.clear();
}

function resolveKey(deps?: GoogleMapsDeps): string {
  return (deps?.apiKey ?? process.env.GOOGLE_MAPS_API_KEY ?? "").trim();
}

/** A routable address, or null. A city without a state is ambiguous, so it is not sent to Google. */
function routableAddress(city = "", state = "", zip = ""): string | null {
  const st = state.trim().toUpperCase();
  const zip5 = zip.trim().match(/^\d{5}/)?.[0] ?? "";
  const place = city.trim().slice(0, 80);
  if (place.length >= 2 && /^[A-Z]{2}$/.test(st)) {
    return CANADA.has(st) ? `${place}, ${st}, Canada` : `${place}, ${st}${zip5 ? ` ${zip5}` : ""}, USA`;
  }
  return zip5 ? `${zip5}, USA` : null;
}

function metersToMiles(meters: unknown): number | null {
  if (typeof meters !== "number" || !Number.isFinite(meters) || meters <= 0) return null;
  const miles = Math.round(meters / METERS_PER_MILE);
  return miles >= 1 && miles <= 4000 ? miles : null;
}

async function milesFromRoutes(origin: string, destination: string, key: string, fetchFn: typeof fetch) {
  const res = await fetchFn("https://routes.googleapis.com/directions/v2:computeRoutes", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Goog-Api-Key": key,
      "X-Goog-FieldMask": "routes.distanceMeters",
    },
    body: JSON.stringify({
      origin: { address: origin },
      destination: { address: destination },
      travelMode: "DRIVE",
      routingPreference: "TRAFFIC_UNAWARE",
    }),
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as { routes?: Array<{ distanceMeters?: number }> };
  return metersToMiles(body.routes?.[0]?.distanceMeters);
}

async function milesFromMatrix(origin: string, destination: string, key: string, fetchFn: typeof fetch) {
  const params = new URLSearchParams({ origins: origin, destinations: destination, mode: "driving", key });
  const res = await fetchFn(`https://maps.googleapis.com/maps/api/distancematrix/json?${params}`, {
    signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
  });
  if (!res.ok) return null;
  const body = (await res.json()) as {
    status?: string;
    rows?: Array<{ elements?: Array<{ status?: string; distance?: { value?: number } }> }>;
  };
  const element = body.rows?.[0]?.elements?.[0];
  return body.status === "OK" && element?.status === "OK" ? metersToMiles(element.distance?.value) : null;
}

export async function lookupGoogleRoadMiles(
  input: LaneDistanceInput,
  deps?: GoogleMapsDeps,
): Promise<LaneDistanceResult> {
  const key = resolveKey(deps);
  if (!key) return { miles: null, source: "unconfigured" };
  const origin = routableAddress(input.fromCity, input.fromState, input.fromZip);
  const destination = routableAddress(input.toCity, input.toState, input.toZip);
  if (!origin || !destination) return { miles: null, source: "incomplete" };

  const now = deps?.now?.() ?? Date.now();
  const cacheKey = `${origin}->${destination}`.toUpperCase();
  if (!deps?.skipCache) {
    const hit = distanceCache.get(cacheKey);
    if (hit && hit.expiresAt > now) return { ...hit.result, cached: true };
    distanceCache.delete(cacheKey);
  }

  const fetchFn = deps?.fetchImpl ?? fetch;
  for (const [source, lookup] of [
    ["google_routes", milesFromRoutes],
    ["google_distance_matrix", milesFromMatrix],
  ] as const) {
    const miles = await lookup(origin, destination, key, fetchFn).catch(() => null);
    if (miles === null) continue;
    const result: LaneDistanceResult = { miles, source };
    if (!deps?.skipCache) {
      if (distanceCache.size >= CACHE_MAX_ENTRIES) distanceCache.delete(distanceCache.keys().next().value!);
      distanceCache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, result });
    }
    return result;
  }
  console.warn("[google-maps] No road miles returned; the quote uses its own estimate.");
  return { miles: null, source: "unavailable" };
}

// ---------- Address suggestions ----------

export interface AddressSuggestion {
  source: "saved" | "google";
  id: string;
  label: string;
  companyName: string;
  streetAddress: string;
  city: string;
  state: string;
  zipCode: string;
  contactName: string;
  phone: string;
}

export interface AddressSuggestResult {
  saved: AddressSuggestion[];
  google: AddressSuggestion[];
  googleStatus: "ok" | "unconfigured" | "unavailable";
}

/** Groups the keystrokes and the final pick into one billed Google session. */
function cleanSessionToken(token?: string): string | undefined {
  return token && /^[A-Za-z0-9_-]{8,36}$/.test(token) ? token : undefined;
}

/** Whole cities, ZIPs and regions are not usable as a stop address. */
const AREA_TYPES = /^(locality|sublocality.*|neighborhood|postal_code.*|administrative_area.*|country|colloquial_area)$/;

export async function suggestAddresses(
  rawQuery: string,
  facilities: SavedFacility[],
  deps?: GoogleMapsDeps & { sessionToken?: string },
): Promise<AddressSuggestResult> {
  const query = rawQuery.trim().slice(0, 120);
  const key = resolveKey(deps);
  const googleStatus = key ? "ok" : "unconfigured";
  if (query.length < 3) return { saved: [], google: [], googleStatus };

  const needle = query.toLowerCase();
  const saved = facilities
    .filter((f) =>
      `${f.companyName} ${f.streetAddress} ${f.city} ${f.state} ${f.zipCode}`.toLowerCase().includes(needle),
    )
    .slice(0, 6)
    .map((f): AddressSuggestion => ({
      source: "saved",
      id: f.id,
      label: [f.companyName, f.streetAddress, `${f.city}, ${f.state} ${f.zipCode}`.trim()].filter(Boolean).join(" · "),
      companyName: f.companyName,
      streetAddress: f.streetAddress,
      city: f.city,
      state: f.state,
      zipCode: f.zipCode,
      contactName: f.contactName,
      phone: f.phone,
    }));
  if (!key || saved.length >= 6) return { saved, google: [], googleStatus };

  try {
    const sessionToken = cleanSessionToken(deps?.sessionToken);
    const res = await (deps?.fetchImpl ?? fetch)("https://places.googleapis.com/v1/places:autocomplete", {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Goog-Api-Key": key },
      // US only: the load builder and TAI entry accept 5-digit ZIPs.
      body: JSON.stringify({ input: query, includedRegionCodes: ["us"], ...(sessionToken ? { sessionToken } : {}) }),
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = (await res.json()) as {
      suggestions?: Array<{
        placePrediction?: {
          placeId?: string;
          text?: { text?: string };
          structuredFormat?: { mainText?: { text?: string } };
          types?: string[];
        };
      }>;
    };
    const google = (body.suggestions ?? [])
      .flatMap(({ placePrediction: p }): AddressSuggestion[] =>
        p?.placeId && !p.types?.some((t) => AREA_TYPES.test(t))
          ? [{
              source: "google",
              id: p.placeId,
              label: p.text?.text ?? "",
              companyName: p.structuredFormat?.mainText?.text ?? "",
              streetAddress: "",
              city: "",
              state: "",
              zipCode: "",
              contactName: "",
              phone: "",
            }]
          : [],
      )
      .slice(0, 5);
    return { saved, google, googleStatus: "ok" };
  } catch (err) {
    console.warn("[google-maps] Address suggestions failed:", err instanceof Error ? err.message : "unknown error");
    return { saved, google: [], googleStatus: "unavailable" };
  }
}

/** Full address for a picked suggestion. Null when the place does not exist; throws when Google fails. */
export async function getPlaceAddress(
  placeId: string,
  deps?: GoogleMapsDeps & { sessionToken?: string },
): Promise<AddressSuggestion | null> {
  const key = resolveKey(deps);
  if (!key || !/^[A-Za-z0-9_-]{10,}$/.test(placeId)) return null;
  const sessionToken = cleanSessionToken(deps?.sessionToken);
  const res = await (deps?.fetchImpl ?? fetch)(
    `https://places.googleapis.com/v1/places/${placeId}${sessionToken ? `?sessionToken=${sessionToken}` : ""}`,
    {
      headers: {
        "X-Goog-Api-Key": key,
        "X-Goog-FieldMask": "displayName,addressComponents,formattedAddress,nationalPhoneNumber,types",
      },
      signal: AbortSignal.timeout(4_000),
    },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(`Google Places returned HTTP ${res.status}`);
  const body = (await res.json()) as {
    displayName?: { text?: string };
    addressComponents?: Array<{ longText?: string; shortText?: string; types?: string[] }>;
    formattedAddress?: string;
    nationalPhoneNumber?: string;
    types?: string[];
  };
  const part = (type: string, short = false) => {
    const hit = body.addressComponents?.find((c) => c.types?.includes(type));
    return (short ? hit?.shortText : hit?.longText) ?? "";
  };
  const addressOnly = body.types?.some((t) => ["street_address", "premise", "subpremise", "route"].includes(t));
  return {
    source: "google",
    id: placeId,
    label: body.formattedAddress ?? "",
    companyName: addressOnly ? "" : body.displayName?.text ?? "",
    streetAddress: [part("street_number"), part("route")].filter(Boolean).join(" "),
    city: part("locality") || part("sublocality") || part("postal_town"),
    state: part("administrative_area_level_1", true),
    zipCode: part("postal_code"),
    contactName: "",
    phone: body.nationalPhoneNumber ?? "",
  };
}
