import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { EventEmitter, once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import { registerApiRoutes } from "../server/routes";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, "..");
const EXT_DIR = path.join(REPO_ROOT, "gmail-extension");
const CLIENT_DIR = path.join(REPO_ROOT, "client");

const EXPECTED_STORAGE_ALLOWLIST = [
  "pf_panel_zoom",
  "pf_ap_FilterQuery",
  "pf_ap_TaskConfig",
] as const;

const FORBIDDEN_SECRET_ENV_NAMES: readonly string[] = [
  ["TAI", "API", "KEY"],
  ["SUPABASE", "SERVICE", "ROLE", "KEY"],
  ["GEMINI", "API", "KEY"],
  ["OPENAI", "API", "KEY"],
  ["GOOGLE", "MAPS", "API", "KEY"],
  ["OPS", "GATEWAY", "TOKEN"],
  ["PFD", "GATEWAY", "TOKEN"],
  ["GOOGLE", "CLIENT", "SECRET"],
].map((parts) => parts.join("_"));

interface PatternRule {
  label: string;
  regex: RegExp;
}

const API_KEY_LITERAL_RULES: readonly PatternRule[] = [
  {
    label: "Google/Gemini API key literal",
    regex: new RegExp(`\\b${["AI", "za"].join("")}[0-9A-Za-z_-]{16,}`),
  },
  {
    label: "OpenAI/Anthropic secret key literal",
    regex: new RegExp(`(?<![A-Za-z0-9_-])${["s", "k-"].join("")}(?:proj-|svcacct-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}`),
  },
  {
    label: "Supabase secret key literal",
    regex: new RegExp(`\\b${["sb", "secret"].join("_")}_[A-Za-z0-9_-]{8,}`),
  },
  {
    label: "Hardcoded HS256 JWT token",
    regex: new RegExp(`${["eyJhbGciOiJIUzI1NiIs", "InR5cCI6IkpXVCJ9"].join("")}`),
  },
];

const DIRECT_BROWSER_ENDPOINT_RULES: readonly PatternRule[] = [
  {
    label: "Direct TAI PublicApi endpoint",
    regex: new RegExp(`${["taicloud", "net"].join("\\.")}\\/PublicApi`, "i"),
  },
  {
    label: "Direct OpenAI HTTP endpoint",
    regex: new RegExp(`${["api", "openai", "com"].join("\\.")}`, "i"),
  },
  {
    label: "Direct Gemini HTTP endpoint",
    regex: new RegExp(`${["generativelanguage", "googleapis", "com"].join("\\.")}`, "i"),
  },
  {
    label: "Direct Google Maps HTTP endpoint",
    regex: new RegExp(`${["maps", "googleapis", "com"].join("\\.")}\\/maps\\/api`, "i"),
  },
  {
    label: "Direct Supabase REST/Auth/Storage endpoint",
    regex: new RegExp(`${["supabase", "co"].join("\\.")}\\/(?:rest|auth|storage|functions)\\b`, "i"),
  },
];

function captureSandboxSetTimeout(fn: () => void, ms?: number) {
  const handle = setTimeout(fn, ms);
  if ((ms ?? 0) >= 300) {
    handle.unref?.();
  }
  return handle;
}

function collectFilesRecursively(dir: string): string[] {
  const results: string[] = [];
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === "node_modules" || entry.name === ".git" || entry.name === "dist") continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursively(fullPath));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function scanSourceForViolations(content: string, relPath: string): string[] {
  const violations: string[] = [];
  const lines = content.split(/\r?\n/);

  lines.forEach((line, idx) => {
    const lineNo = idx + 1;

    for (const rule of API_KEY_LITERAL_RULES) {
      if (rule.regex.test(line)) {
        violations.push(`${relPath}:${lineNo} matched ${rule.label}`);
      }
    }

    for (const envName of FORBIDDEN_SECRET_ENV_NAMES) {
      const envRegex = new RegExp(`\\b${envName}\\b`);
      if (envRegex.test(line)) {
        violations.push(`${relPath}:${lineNo} references secret env name ${envName}`);
      }
    }

    for (const rule of DIRECT_BROWSER_ENDPOINT_RULES) {
      if (rule.regex.test(line)) {
        violations.push(`${relPath}:${lineNo} calls ${rule.label}`);
      }
    }
  });

  return violations;
}

test("manifest.json is valid MV3, keyless, and uses minimal scoped permissions", () => {
  const manifestPath = path.join(EXT_DIR, "manifest.json");
  const raw = fs.readFileSync(manifestPath, "utf8");
  const manifest = JSON.parse(raw) as Record<string, unknown>;

  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.key, undefined, "manifest must not contain a hardcoded extension key");
  assert.equal(manifest.oauth2, undefined, "manifest must not embed browser OAuth client secrets/tokens");

  const permissions = manifest.permissions as string[];
  assert.ok(Array.isArray(permissions));
  assert.deepEqual(
    [...permissions].sort(),
    ["scripting", "sidePanel", "storage", "tabs"],
  );

  const hostPermissions = manifest.host_permissions as string[];
  assert.ok(Array.isArray(hostPermissions));
  assert.deepEqual(
    [...hostPermissions].sort(),
    ["https://fivenines-gbots.fly.dev/*", "https://mail.google.com/*"],
  );

  for (const hp of hostPermissions) {
    assert.notEqual(hp, "<all_urls>");
    assert.ok(!hp.includes("*://*/*"), `broad wildcard host permission disallowed: ${hp}`);
    assert.ok(!hp.startsWith("http://"), `insecure http host permission disallowed: ${hp}`);
  }

  const background = manifest.background as { service_worker?: string };
  assert.equal(background?.service_worker, "background.js");

  const sidePanel = manifest.side_panel as { default_path?: string };
  assert.equal(sidePanel?.default_path, "sidepanel.html");

  const contentScripts = manifest.content_scripts as Array<{ matches: string[]; js: string[] }>;
  assert.equal(contentScripts.length, 1);
  assert.deepEqual(contentScripts[0].matches, ["https://mail.google.com/*"]);
  assert.deepEqual(contentScripts[0].js, ["capture.js"]);
});

test("zero-key scanner catches synthetic API keys, secret env names, and direct API URLs", () => {
  const fakeGoogleKey = ["AI", "zaSyD9fFakeTestKey1234567890abcdef"].join("");
  const fakeOpenAiKey = ["s", "k-proj-FakeOpenAiSecret1234567890abcdef"].join("");
  const fakeSbSecret = ["sb", "secret", "FakeSupabaseKey12345"].join("_");
  const fakeJwt = `${["eyJhbGciOiJIUzI1NiIs", "InR5cCI6IkpXVCJ9"].join("")}.e30.sig`;
  const fakeTaiEnv = ["TAI", "API", "KEY"].join("_");
  const fakeGatewayEnv = ["OPS", "GATEWAY", "TOKEN"].join("_");
  const fakeTaiUrl = `https://primaryfreightllc.${["taicloud", "net"].join(".")}/PublicApi/Shipping/v2/Shipments`;
  const fakeOpenAiUrl = `https://${["api", "openai", "com"].join(".")}/v1/responses`;
  const fakeGeminiUrl = `https://${["generativelanguage", "googleapis", "com"].join(".")}/v1beta/models`;
  const fakeSupabaseUrl = `https://example.${["supabase", "co"].join(".")}/rest/v1/loads`;

  for (const sample of [
    fakeGoogleKey,
    fakeOpenAiKey,
    fakeSbSecret,
    fakeJwt,
    `const k = process.env.${fakeTaiEnv};`,
    `headers["x-token"] = ${fakeGatewayEnv};`,
    fakeTaiUrl,
    fakeOpenAiUrl,
    fakeGeminiUrl,
    fakeSupabaseUrl,
  ]) {
    const found = scanSourceForViolations(sample, "synthetic.ts");
    assert.ok(found.length > 0, `expected scanner to flag synthetic sample: ${sample.slice(0, 24)}`);
  }

  const benignSample = [
    '<link href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans" rel="stylesheet" />',
    '<div className="task-configuration-panel risk-badge-high ask-operator-btn" />',
    'const prefKey = "pf_panel_zoom";',
    'fetch("/api/loads/preview", { method: "POST" });',
  ].join("\n");
  assert.deepEqual(scanSourceForViolations(benignSample, "benign.tsx"), []);
});

test("every file in gmail-extension/ and client/ contains zero keys, secret env names, or direct vendor APIs", () => {
  const extFiles = collectFilesRecursively(EXT_DIR);
  const clientFiles = collectFilesRecursively(CLIENT_DIR);

  assert.ok(extFiles.length >= 5, "expected at least 5 files in gmail-extension/");
  assert.ok(clientFiles.length >= 5, "expected client/ files to be present");

  const allViolations: string[] = [];
  for (const filePath of [...extFiles, ...clientFiles]) {
    const relPath = path.relative(REPO_ROOT, filePath).replace(/\\/g, "/");
    const content = fs.readFileSync(filePath, "utf8");
    allViolations.push(...scanSourceForViolations(content, relPath));
  }

  assert.deepEqual(allViolations, [], `Zero-key violations detected:\n${allViolations.join("\n")}`);

  for (const jsName of ["capture.js", "sidepanel.js"]) {
    const jsSource = fs.readFileSync(path.join(EXT_DIR, jsName), "utf8");
    assert.ok(!/\bfetch\s*\(/.test(jsSource), `${jsName} must not make direct fetch() network requests`);
    assert.ok(!/\bXMLHttpRequest\b/.test(jsSource), `${jsName} must not use XMLHttpRequest`);
  }

  const bgSource = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");
  assert.ok(!/\bXMLHttpRequest\b/.test(bgSource), "background.js must not use XMLHttpRequest");
  assert.match(bgSource, /https:\/\/fivenines-gbots\.fly\.dev\/api\/inbox\/ingest/);
  const bgUrls = bgSource.match(/https?:\/\/[^\s"'`)]+/g) || [];
  for (const url of bgUrls) {
    assert.ok(
      url.startsWith("https://fivenines-gbots.fly.dev/") || url.startsWith("https://mail.google.com"),
      `background.js contains disallowed external URL: ${url}`,
    );
  }
});

test("sidepanel.html embeds https://fivenines-gbots.fly.dev/?panel=1 with reload and full dashboard controls", () => {
  const html = fs.readFileSync(path.join(EXT_DIR, "sidepanel.html"), "utf8");

  assert.match(html, /id="toolkit-frame"/);
  assert.match(html, /src="https:\/\/fivenines-gbots\.fly\.dev\/\?panel=1"/);
  assert.match(html, /id="btn-reload-frame"/);
  assert.match(html, /id="link-open-dashboard"/);
  assert.match(html, /href="https:\/\/fivenines-gbots\.fly\.dev\/"/);
  assert.match(html, /target="_blank"/);
  assert.match(html, /<script src="sidepanel\.js"><\/script>/);

  const scriptTags = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
  assert.equal(scriptTags.length, 1, "MV3 sidepanel.html must only include external sidepanel.js");
});

interface SidepanelHarnessOptions {
  search?: string;
  onRuntimeMessage?: (msg: Record<string, unknown>) => unknown;
}

function createSidepanelHarness(options: SidepanelHarnessOptions = {}) {
  const source = fs.readFileSync(path.join(EXT_DIR, "sidepanel.js"), "utf8");

  const postedToIframe: Array<{ payload: Record<string, unknown>; targetOrigin: string }> = [];
  const frameEvents = new EventEmitter();
  const storageData = new Map<string, unknown>();
  let storageReadCalls = 0;
  let storageWriteCalls = 0;

  const frameWindow = {
    postMessage(payload: Record<string, unknown>, targetOrigin: string) {
      postedToIframe.push({
        payload: JSON.parse(JSON.stringify(payload)) as Record<string, unknown>,
        targetOrigin,
      });
      frameEvents.emit("posted");
    },
  };

  const frameListeners = new Map<string, Array<() => void>>();
  let frameAttrSrc = "https://fivenines-gbots.fly.dev/?panel=1";
  const frameEl = {
    src: frameAttrSrc,
    contentWindow: frameWindow,
    getAttribute(name: string) {
      return name === "src" ? frameAttrSrc : null;
    },
    setAttribute(name: string, val: string) {
      if (name === "src") {
        frameAttrSrc = val;
        this.src = val;
      }
    },
    addEventListener(type: string, fn: () => void) {
      const list = frameListeners.get(type) || [];
      list.push(fn);
      frameListeners.set(type, list);
    },
  };

  const reloadListeners: Array<() => void> = [];
  const reloadBtnEl = {
    addEventListener(type: string, fn: () => void) {
      if (type === "click") reloadListeners.push(fn);
    },
    click() {
      for (const fn of reloadListeners) fn();
    },
  };

  let dashboardHref = "";
  const dashboardLinkEl = {
    setAttribute(name: string, val: string) {
      if (name === "href") dashboardHref = val;
    },
    getAttribute(name: string) {
      return name === "href" ? dashboardHref : null;
    },
  };

  const windowMessageListeners: Array<(ev: Record<string, unknown>) => void> = [];
  const runtimeMessageListeners: Array<(msg: Record<string, unknown>) => void> = [];

  const context = vm.createContext({
    URL,
    URLSearchParams,
    Promise,
    Set,
    Object,
    Array,
    String,
    Number,
    Math,
    Boolean,
    Error,
    JSON,
    TextEncoder,
    encodeURIComponent,
    window: {
      location: {
        search: options.search || "",
      },
      addEventListener(type: string, listener: (ev: Record<string, unknown>) => void) {
        if (type === "message") windowMessageListeners.push(listener);
      },
    },
    document: {
      getElementById(id: string) {
        if (id === "toolkit-frame") return frameEl;
        if (id === "btn-reload-frame") return reloadBtnEl;
        if (id === "link-open-dashboard") return dashboardLinkEl;
        return null;
      },
    },
    chrome: {
      runtime: {
        lastError: null as { message: string } | null,
        sendMessage(msg: Record<string, unknown>, cb?: (res: unknown) => void) {
          const result = options.onRuntimeMessage
            ? options.onRuntimeMessage(JSON.parse(JSON.stringify(msg)) as Record<string, unknown>)
            : { ok: true, payload: {} };
          return Promise.resolve(result).then((resolved) => {
            if (cb) cb(resolved);
            return resolved;
          });
        },
        onMessage: {
          addListener(fn: (msg: Record<string, unknown>) => void) {
            runtimeMessageListeners.push(fn);
          },
        },
      },
      storage: {
        local: {
          get(keys: string[], cb?: (items: Record<string, unknown>) => void) {
            storageReadCalls += 1;
            const out: Record<string, unknown> = {};
            for (const k of keys) {
              if (storageData.has(k)) out[k] = storageData.get(k);
            }
            if (cb) cb(out);
            return Promise.resolve(out);
          },
          set(items: Record<string, unknown>, cb?: () => void) {
            storageWriteCalls += 1;
            for (const [k, v] of Object.entries(items)) {
              storageData.set(k, v);
            }
            if (cb) cb();
            return Promise.resolve();
          },
        },
      },
    },
  });

  vm.runInContext(`${source}\nglobalThis.__allowedKeys = [...ALLOWED_STORAGE_KEYS];`, context);

  async function dispatchPanelPostMessage(
    data: Record<string, unknown>,
    origin = "https://fivenines-gbots.fly.dev",
    sourceWin: unknown = frameWindow,
  ) {
    const before = postedToIframe.length;
    const reply = origin === "https://fivenines-gbots.fly.dev" && sourceWin === frameWindow
      ? once(frameEvents, "posted", { signal: AbortSignal.timeout(3000) })
      : null;
    for (const listener of windowMessageListeners) {
      listener({ origin, source: sourceWin, data });
    }
    if (reply) await reply;
    else await new Promise<void>((resolve) => setImmediate(resolve));
    return postedToIframe.slice(before);
  }

  function emitRuntimeMessage(msg: Record<string, unknown>) {
    for (const listener of runtimeMessageListeners) {
      listener(msg);
    }
  }

  return {
    allowedKeys: (context.__allowedKeys as string[]) || [],
    frameEl,
    reloadBtnEl,
    dashboardHref: () => dashboardHref,
    postedToIframe,
    storageData,
    getStorageStats: () => ({ storageReadCalls, storageWriteCalls }),
    dispatchPanelPostMessage,
    emitRuntimeMessage,
  };
}

test("sidepanel.js preserves ?panel=1 and ?view=... deep-linking, reload button, and strict origin checks", async () => {
  const defaultHarness = createSidepanelHarness();
  assert.equal(defaultHarness.frameEl.src, "https://fivenines-gbots.fly.dev/?panel=1");
  assert.equal(defaultHarness.dashboardHref(), "https://fivenines-gbots.fly.dev/");
  assert.deepEqual([...defaultHarness.allowedKeys].sort(), [...EXPECTED_STORAGE_ALLOWLIST].sort());

  const deepLinkHarness = createSidepanelHarness({ search: "?view=quote-builder" });
  assert.equal(deepLinkHarness.frameEl.src, "https://fivenines-gbots.fly.dev/?panel=1&view=quote-builder");

  deepLinkHarness.emitRuntimeMessage({ type: "PF_NAVIGATE_VIEW", view: "dispatch" });
  assert.equal(deepLinkHarness.frameEl.src, "https://fivenines-gbots.fly.dev/?panel=1&view=dispatch");
  deepLinkHarness.reloadBtnEl.click();
  assert.equal(deepLinkHarness.frameEl.src, "https://fivenines-gbots.fly.dev/?panel=1&view=dispatch");

  const unsafeViewHarness = createSidepanelHarness({ search: "?view=javascript:alert(1)" });
  assert.equal(unsafeViewHarness.frameEl.src, "https://fivenines-gbots.fly.dev/?panel=1");

  const untrustedReplies = await defaultHarness.dispatchPanelPostMessage(
    { type: "PF_EXT_BRIDGE", action: "captureThread", requestId: "evil-1" },
    "https://attacker.example.com",
  );
  assert.equal(untrustedReplies.length, 0);
  const oldHostReplies = await defaultHarness.dispatchPanelPostMessage(
    { type: "PF_EXT_BRIDGE", action: "captureInbox", requestId: "old-host" },
    "https://fivenines-ops.fly.dev",
  );
  assert.equal(oldHostReplies.length, 0);
});

test("sidepanel.js enforces exact 3-key chrome.storage.local allowlist on storageGet and storageSet", async () => {
  const harness = createSidepanelHarness();

  for (const allowedKey of EXPECTED_STORAGE_ALLOWLIST) {
    const sampleVal = allowedKey === "pf_panel_zoom" ? 110 : { filter: "unread", key: allowedKey };
    const [setRes] = await harness.dispatchPanelPostMessage({
      type: "PF_EXT_BRIDGE",
      action: "storageSet",
      requestId: `set-${allowedKey}`,
      payload: { key: allowedKey, value: sampleVal },
    });
    assert.ok(setRes);
    assert.equal(setRes.targetOrigin, "https://fivenines-gbots.fly.dev");
    assert.equal(setRes.payload.type, "PF_EXT_BRIDGE_RES");
    assert.equal(setRes.payload.action, "storageSet");
    assert.equal(setRes.payload.requestId, `set-${allowedKey}`);
    assert.equal(setRes.payload.ok, true);

    const [getRes] = await harness.dispatchPanelPostMessage({
      type: "PF_EXT_BRIDGE",
      action: "storageGet",
      requestId: `get-${allowedKey}`,
      key: allowedKey,
    });
    assert.equal(getRes.payload.type, "PF_EXT_BRIDGE_RES");
    assert.equal(getRes.payload.action, "storageGet");
    assert.equal(getRes.payload.ok, true);
    assert.deepEqual(getRes.payload.value, sampleVal);
  }

  const statsAfterAllowed = harness.getStorageStats();
  assert.equal(statsAfterAllowed.storageWriteCalls, 3);
  assert.equal(statsAfterAllowed.storageReadCalls, 3);

  const disallowedKeys = [
    ["TAI", "API", "KEY"].join("_"),
    "pf_saved_draft_payload",
    "oauth_access_token",
    "",
  ];

  for (const badKey of disallowedKeys) {
    const [badSet] = await harness.dispatchPanelPostMessage({
      type: "PF_EXT_BRIDGE",
      action: "storageSet",
      requestId: `bad-set-${badKey}`,
      key: badKey,
      value: "forbidden",
    });
    assert.equal(badSet.payload.ok, false);
    assert.equal(badSet.payload.error, "disallowed_storage_key");
    assert.equal(harness.storageData.has(badKey), false);

    const [badGet] = await harness.dispatchPanelPostMessage({
      type: "PF_EXT_BRIDGE",
      action: "storageGet",
      requestId: `bad-get-${badKey}`,
      key: badKey,
    });
    assert.equal(badGet.payload.ok, false);
    assert.equal(badGet.payload.error, "disallowed_storage_key");
  }

  const [mixedBatch] = await harness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "storageGet",
    requestId: "bad-batch",
    keys: ["pf_panel_zoom", "pf_unallowed_draft"],
  });
  assert.equal(mixedBatch.payload.ok, false);
  assert.equal(mixedBatch.payload.error, "disallowed_storage_key");

  const statsAfterRejected = harness.getStorageStats();
  assert.equal(statsAfterRejected.storageWriteCalls, 3, "disallowed storageSet must never invoke chrome.storage.local.set");
  assert.equal(statsAfterRejected.storageReadCalls, 3, "disallowed storageGet must never invoke chrome.storage.local.get");
});

test("sidepanel.js bridges captureThread, captureAttachments, insertReply, and legacy FIVENINES_* messages", async () => {
  const mockThread = {
    subject: "Tender PO 42705 - Beaver Falls PA to Lithonia GA",
    sender: "dispatch@acmemetals.com",
    timestamp: "Nov 18, 2026, 8:15 AM",
    bodyText: "Please cover 48ft flatbed w/ 8ft tarps, 38,644 lbs.",
    permalink: "https://mail.google.com/mail/u/0/#inbox/FMfcgzQXJkLmNoPq",
    messageId: "FMfcgzQXJkLmNoPq",
    attachments: [
      {
        id: "att-1",
        name: "Tender_42705.pdf",
        fileName: "Tender_42705.pdf",
        mimeType: "application/pdf",
        downloadUrl: "https://mail.google.com/mail/u/0?ui=2&attid=0.1",
      },
    ],
  };

  const seenRuntimeMessages: Array<Record<string, unknown>> = [];
  const harness = createSidepanelHarness({
    onRuntimeMessage(msg) {
      seenRuntimeMessages.push(msg);
      if (msg.type === "PF_BG_CAPTURE_THREAD" || msg.type === "CAPTURE_ACTIVE_GMAIL") {
        return { ok: true, payload: mockThread };
      }
      if (msg.type === "PF_BG_CAPTURE_ATTACHMENTS") {
        return { ok: true, payload: { attachments: mockThread.attachments } };
      }
      if (msg.type === "PF_BG_INSERT_REPLY") {
        return { ok: true, message: "Inserted into Gmail reply" };
      }
      return { ok: false, error: "unexpected" };
    },
  });

  const [threadRes] = await harness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "captureThread",
    requestId: "req-thread-1",
  });
  assert.deepEqual(threadRes.payload, {
    type: "PF_EXT_BRIDGE_RES",
    action: "captureThread",
    requestId: "req-thread-1",
    ok: true,
    payload: mockThread,
  });

  const [attRes] = await harness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "captureAttachments",
    requestId: "req-att-1",
  });
  assert.deepEqual(attRes.payload, {
    type: "PF_EXT_BRIDGE_RES",
    action: "captureAttachments",
    requestId: "req-att-1",
    ok: true,
    payload: { attachments: mockThread.attachments },
  });

  const [replyRes] = await harness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "insertReply",
    requestId: "req-reply-1",
    payload: {
      text: "Rate Quote: $3,050 all-in on 48ft Flatbed w/ tarps.",
      subject: "Re: Tender PO 42705",
    },
  });
  assert.equal(replyRes.payload.type, "PF_EXT_BRIDGE_RES");
  assert.equal(replyRes.payload.action, "insertReply");
  assert.equal(replyRes.payload.requestId, "req-reply-1");
  assert.equal(replyRes.payload.ok, true);
  assert.equal(replyRes.payload.message, "Inserted into Gmail reply");

  const [legacyRes] = await harness.dispatchPanelPostMessage({
    type: "FIVENINES_CAPTURE_GMAIL_REQ",
    requestId: "legacy-1",
  });
  assert.deepEqual(legacyRes.payload, {
    type: "FIVENINES_GMAIL_CAPTURED",
    requestId: "legacy-1",
    ok: true,
    payload: mockThread,
  });

  const countBeforeContext = harness.postedToIframe.length;
  harness.emitRuntimeMessage({ type: "PF_GMAIL_THREAD_CHANGED", payload: mockThread });
  const contextPosts = harness.postedToIframe.slice(countBeforeContext);
  assert.ok(contextPosts.some((p) => p.payload.type === "FIVENINES_GMAIL_CONTEXT"));
  assert.equal(seenRuntimeMessages.length, 4);
});

test("capture.js and background.js extract Gmail thread + attachments and click Reply + insert draft cleanly", async () => {
  const captureSource = fs.readFileSync(path.join(EXT_DIR, "capture.js"), "utf8");
  const backgroundSource = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");

  let composeBoxMounted = false;
  let replyButtonClicked = 0;
  const dispatchedEditorEvents: string[] = [];

  const composeEditor = {
    innerHTML: "",
    textContent: undefined as string | undefined,
    isConnected: true,
    hidden: false,
    focus() {},
    getAttribute(name: string) {
      if (name === "role") return "textbox";
      if (name === "contenteditable") return "true";
      if (name === "aria-label") return "Message Body";
      return null;
    },
    querySelector() {
      return null;
    },
    dispatchEvent(ev: { type: string }) {
      dispatchedEditorEvents.push(ev.type);
      return true;
    },
  };

  const replyButton = {
    isConnected: true,
    hidden: false,
    innerText: "Reply",
    getAttribute(name: string) {
      if (name === "role") return "button";
      if (name === "aria-label") return "Reply";
      return null;
    },
    click() {
      replyButtonClicked += 1;
      setTimeout(() => {
        composeBoxMounted = true;
      }, 20);
    },
  };

  const subjectHeading = {
    innerText: "Load Tender #88412 - Houston TX to Tulsa OK",
    isConnected: true,
    getAttribute(name: string) {
      if (name === "data-legacy-thread-id") return "1933f9a001122334";
      return null;
    },
  };

  const senderSpan = {
    innerText: "Jane Doe",
    isConnected: true,
    getAttribute(name: string) {
      if (name === "email") return "shipping@acmemetals.com";
      if (name === "name") return "Jane Doe";
      return null;
    },
  };

  const timeSpan = {
    innerText: "9:42 AM",
    isConnected: true,
    getAttribute(name: string) {
      if (name === "title") return "Wed, Nov 18, 2026, 9:42 AM";
      return null;
    },
  };

  const messageNode = {
    isConnected: true,
    getAttribute(name: string) {
      if (name === "data-legacy-message-id") return "msg-88412-a";
      return null;
    },
  };

  const bodyNode = {
    innerText: "Pickup 1200 Industrial Pkwy Houston TX 77015 -> Drop 4500 Commerce Rd Tulsa OK 74107",
    isConnected: true,
    closest() {
      return null;
    },
  };

  const chipAttachment = {
    isConnected: true,
    getAttribute(name: string) {
      if (name === "download_url") {
        return "application/pdf:RateCon_88412.pdf:https://mail.google.com/mail/u/0?ui=2&ik=abc&attid=0.1";
      }
      return null;
    },
    querySelector(sel: string) {
      if (sel.includes(".SaH2Ve")) return { innerText: "148 KB" };
      return null;
    },
  };

  const inlineAttachment = {
    isConnected: true,
    closest() {
      return null;
    },
    getAttribute(name: string) {
      if (name === "href") return "data:application/pdf;base64,JVBERi0xLjQK";
      if (name === "download") return "Inline_BOL.pdf";
      return null;
    },
  };

  const mainContainer = {
    isConnected: true,
    innerText: "Load Tender #88412",
    querySelector(sel: string) {
      if (sel.includes("h2.hP")) return subjectHeading;
      return null;
    },
    querySelectorAll(sel: string) {
      if (sel.includes("span[email]")) return [senderSpan];
      if (sel.includes("span.g3")) return [timeSpan];
      if (sel.includes("[data-legacy-message-id]")) return [messageNode];
      if (sel === ".a3s.aiL, .a3s") return [bodyNode];
      if (sel === "[download_url]") return [chipAttachment];
      if (sel.includes(".aZo")) return [];
      if (sel.includes('img[src^="data:"]')) return [inlineAttachment];
      return [];
    },
  };

  let captureListener: ((msg: Record<string, unknown>, sender: unknown, sendResponse: (r: unknown) => void) => boolean) | null = null;

  class MockEvent {
    type: string;
    bubbles: boolean;
    constructor(type: string, init?: { bubbles?: boolean }) {
      this.type = type;
      this.bubbles = Boolean(init?.bubbles);
    }
  }

  const captureContext = vm.createContext({
    Event: MockEvent,
    URL,
    Date,
    Promise,
    Set,
    String,
    Number,
    Math,
    Boolean,
    setTimeout: captureSandboxSetTimeout,
    decodeURIComponent,
    encodeURIComponent,
    window: {
      location: {
        href: "https://mail.google.com/mail/u/0/#inbox/1933f9a001122334",
        origin: "https://mail.google.com",
        pathname: "/mail/u/0/",
        hash: "#inbox/1933f9a001122334",
      },
      addEventListener() {},
    },
    document: {
      querySelectorAll(sel: string) {
        if (sel === '[role="main"]') return [mainContainer];
        if (sel === '[role="textbox"][contenteditable="true"]') {
          return composeBoxMounted ? [composeEditor] : [];
        }
        if (sel.includes('[role="button"]')) return [replyButton];
        if (sel === 'input[name="subjectbox"]') return [];
        if (sel === "tr.zA") return [];
        return [];
      },
    },
    chrome: {
      runtime: {
        onMessage: {
          addListener(fn: typeof captureListener) {
            captureListener = fn;
          },
        },
        sendMessage() {
          return Promise.resolve({ ok: true });
        },
      },
    },
  });

  vm.runInContext(captureSource, captureContext);
  assert.ok(captureListener, "capture.js must register chrome.runtime.onMessage listener");

  let backgroundListener: ((msg: Record<string, unknown>, sender: unknown, sendResponse: (r: unknown) => void) => boolean) | null = null;
  let injectedCaptureScriptCount = 0;
  let scriptReadyInTab = false;

  const backgroundContext = vm.createContext({
    Promise,
    URL,
    JSON,
    encodeURIComponent,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true, ingested: 1 }) }),
    chrome: {
      sidePanel: {
        setPanelBehavior() {
          return Promise.resolve();
        },
      },
      tabs: {
        query() {
          return Promise.resolve([{ id: 77, url: "https://mail.google.com/mail/u/0/#inbox/1933f9a001122334" }]);
        },
        sendMessage(_tabId: number, tabMessage: Record<string, unknown>) {
          if (!scriptReadyInTab) {
            return Promise.reject(new Error("Receiving end does not exist."));
          }
          return new Promise((resolve) => {
            captureListener!(tabMessage, {}, (res) => resolve(res));
          });
        },
        update() {
          return Promise.resolve({});
        },
        create() {
          return Promise.resolve({ id: 88 });
        },
      },
      scripting: {
        executeScript(opts: { target: { tabId: number }; files: string[] }) {
          assert.equal(opts.target.tabId, 77);
          assert.deepEqual(Array.from(opts.files), ["capture.js"]);
          injectedCaptureScriptCount += 1;
          scriptReadyInTab = true;
          return Promise.resolve();
        },
      },
      runtime: {
        onMessage: {
          addListener(fn: typeof backgroundListener) {
            backgroundListener = fn;
          },
        },
      },
    },
  });

  vm.runInContext(backgroundSource, backgroundContext);
  assert.ok(backgroundListener, "background.js must register chrome.runtime.onMessage listener");

  const sendToBg = (msg: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      backgroundListener!(msg, {}, (res) => resolve(res as Record<string, unknown>));
    });

  const capturedRes = await sendToBg({ type: "PF_BG_CAPTURE_THREAD" });
  assert.equal(injectedCaptureScriptCount, 1, "background.js should auto-inject capture.js on first tab miss");
  assert.equal(capturedRes.ok, true);

  const payload = capturedRes.payload as Record<string, unknown>;
  assert.equal(payload.subject, "Load Tender #88412 - Houston TX to Tulsa OK");
  assert.equal(payload.sender, "shipping@acmemetals.com");
  assert.equal(payload.timestamp, "Wed, Nov 18, 2026, 9:42 AM");
  assert.equal(payload.messageId, "msg-88412-a");
  assert.match(String(payload.bodyText), /1200 Industrial Pkwy/);

  const attachments = payload.attachments as Array<Record<string, unknown>>;
  assert.equal(attachments.length, 2);
  assert.equal(attachments[0].filename, "RateCon_88412.pdf");
  assert.equal(attachments[0].fileName, "RateCon_88412.pdf");
  assert.equal(attachments[0].mimeType, "application/pdf");
  assert.equal(attachments[0].sizeText, "148 KB");
  assert.equal(attachments[0].sizeBytes, 148 * 1024);
  assert.equal(attachments[1].filename, "Inline_BOL.pdf");
  assert.equal(attachments[1].fileName, "Inline_BOL.pdf");
  assert.equal(attachments[1].dataBase64, "JVBERi0xLjQK");
  assert.equal(attachments[1].base64, "JVBERi0xLjQK");

  const attOnlyRes = await sendToBg({ type: "PF_BG_CAPTURE_ATTACHMENTS" });
  assert.equal(attOnlyRes.ok, true);
  assert.equal(((attOnlyRes.payload as Record<string, unknown>).attachments as unknown[]).length, 2);

  assert.equal(composeBoxMounted, false);
  const insertRes = await sendToBg({
    type: "PF_BG_INSERT_REPLY",
    payload: {
      text: "Confirmed $2,050 all-in flatbed\nDriver ETA 08:00",
    },
  });
  assert.equal(insertRes.ok, true);
  assert.equal(insertRes.message, "Inserted into Gmail reply");
  assert.equal(replyButtonClicked, 1, "capture.js should click Gmail Reply button when no editor is open");
  assert.equal(composeBoxMounted, true);
  assert.match(composeEditor.innerHTML, /Confirmed \$2,050 all-in flatbed<br>Driver ETA 08:00/);
  assert.deepEqual(dispatchedEditorEvents, ["input", "change"]);
});

test("Gbots inbox reads back auto-captured Gmail rows and deduplicates the panel recapture", async (t) => {
  const app = express();
  app.use(express.json());
  registerApiRoutes(app);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const localOrigin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const captureSource = fs.readFileSync(path.join(EXT_DIR, "capture.js"), "utf8");
  const backgroundSource = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");

  const row1 = {
    isConnected: true,
    hidden: false,
    classList: {
      contains(cls: string) {
        return cls === "zE";
      },
    },
    getAttribute(name: string) {
      if (name === "data-legacy-thread-id") return "1933f9a001122334";
      return null;
    },
    querySelector(sel: string) {
      if (sel.includes("span[email]")) {
        return {
          innerText: "IMC Dispatch",
          getAttribute(attr: string) {
            if (attr === "email") return "dispatch@imclogistics.com";
            if (attr === "name") return "IMC Dispatch";
            return null;
          },
        };
      }
      if (sel.includes(".bog")) return { innerText: "Tender PO 99104 - Houston TX to Dallas TX" };
      if (sel === ".y2") return { innerText: " - Need 53ft dry van ready 08:00 sharp" };
      if (sel.includes(".xW")) {
        return {
          innerText: "10:05 AM",
          getAttribute(attr: string) {
            return attr === "title" ? "Wed, Nov 18, 2026, 10:05 AM" : null;
          },
        };
      }
      return null;
    },
  };

  const row2 = {
    isConnected: true,
    hidden: false,
    classList: {
      contains() {
        return false;
      },
    },
    getAttribute(name: string) {
      if (name === "data-thread-id") return "#thread-f:1816049918273645123";
      return null;
    },
    querySelector(sel: string) {
      if (sel.includes("span[email]")) {
        return {
          innerText: "AP Billing",
          getAttribute(attr: string) {
            if (attr === "email") return "ap@carrierco.com";
            if (attr === "name") return "AP Billing";
            return null;
          },
        };
      }
      if (sel.includes(".bog")) return { innerText: "POD Attached Load 132784381" };
      if (sel === ".y2") return { innerText: " — Signed BOL and POD attached for payment" };
      if (sel.includes(".xW")) {
        return {
          innerText: "9:12 AM",
          getAttribute(attr: string) {
            return attr === "title" ? "Wed, Nov 18, 2026, 9:12 AM" : null;
          },
        };
      }
      return null;
    },
  };

  const ingestPosts: Array<{ url: string; credentials?: string; items: Array<Record<string, unknown>> }> = [];
  let backgroundListener: ((msg: Record<string, unknown>, sender: unknown, sendResponse: (r: unknown) => void) => boolean) | null = null;
  let captureListener: ((msg: Record<string, unknown>, sender: unknown, sendResponse: (r: unknown) => void) => boolean) | null = null;

  const backgroundContext = vm.createContext({
    Promise,
    URL,
    JSON,
    encodeURIComponent,
    fetch: async (url: string, init?: RequestInit) => {
      assert.equal(url, "https://fivenines-gbots.fly.dev/api/inbox/ingest");
      const parsedBody = JSON.parse(String(init?.body || "{}")) as { items?: Array<Record<string, unknown>> };
      ingestPosts.push({
        url,
        credentials: init?.credentials,
        items: parsedBody.items || [],
      });
      return fetch(localOrigin + new URL(url).pathname, init);
    },
    chrome: {
      sidePanel: {
        setPanelBehavior() {
          return Promise.resolve();
        },
      },
      tabs: {
        query() {
          return Promise.resolve([{ id: 42, url: "https://mail.google.com/mail/u/0/#inbox" }]);
        },
        sendMessage(_tabId: number, tabMessage: Record<string, unknown>) {
          return new Promise((resolve) => {
            captureListener!(tabMessage, {}, (res) => resolve(res));
          });
        },
        update() {
          return Promise.resolve({});
        },
        create() {
          return Promise.resolve({ id: 43 });
        },
      },
      scripting: {
        executeScript() {
          return Promise.resolve();
        },
      },
      runtime: {
        onMessage: {
          addListener(fn: typeof backgroundListener) {
            backgroundListener = fn;
          },
        },
      },
    },
  });

  vm.runInContext(backgroundSource, backgroundContext);
  assert.ok(backgroundListener);

  const scheduledAutoCallbacks: Array<() => void> = [];
  let autoSync: Promise<unknown> | undefined;
  const captureContext = vm.createContext({
    URL,
    Date,
    Promise,
    Set,
    String,
    Number,
    Math,
    Boolean,
    setTimeout: (fn: () => void) => {
      scheduledAutoCallbacks.push(fn);
      return 1;
    },
    decodeURIComponent,
    encodeURIComponent,
    window: {
      location: {
        href: "https://mail.google.com/mail/u/0/#inbox",
        origin: "https://mail.google.com",
        pathname: "/mail/u/0/",
        hash: "#inbox",
      },
      addEventListener() {},
    },
    document: {
      querySelector() {
        return null;
      },
      querySelectorAll(sel: string) {
        if (sel === "tr.zA") return [row1, row2];
        return [];
      },
    },
    chrome: {
      runtime: {
        onMessage: {
          addListener(fn: typeof captureListener) {
            captureListener = fn;
          },
        },
        sendMessage(msg: Record<string, unknown>) {
          autoSync = new Promise((resolve) => {
            backgroundListener!(msg, {}, (res) => resolve(res));
          });
          return autoSync;
        },
      },
    },
  });

  vm.runInContext(captureSource, captureContext);
  assert.ok(captureListener);

  // Trigger initial auto-sync scheduled by capture.js on load
  assert.equal(scheduledAutoCallbacks.length, 1);
  scheduledAutoCallbacks[0]();
  assert.ok(autoSync);
  const autoResult = await autoSync as { ok: boolean; ingested: number };
  assert.equal(autoResult.ok, true);
  assert.equal(autoResult.ingested, 2);
  const inbox = async () => {
    const res = await fetch(localOrigin + "/api/inbox");
    assert.equal(res.status, 200);
    return (await res.json()).items as Array<{ threadId?: string; subject: string }>;
  };
  const firstRead = await inbox();
  assert.ok(firstRead.some((item) => item.threadId === "1933f9a001122334" && item.subject === "Tender PO 99104 - Houston TX to Dallas TX"));

  assert.equal(ingestPosts.length, 1, "capture.js initial load should auto-sync inbox to /api/inbox/ingest");
  assert.equal(ingestPosts[0].url, "https://fivenines-gbots.fly.dev/api/inbox/ingest");
  assert.equal(ingestPosts[0].credentials, "include");
  assert.equal(ingestPosts[0].items.length, 2);

  // Also test on-demand PF_EXT_BRIDGE action: "captureInbox" end-to-end through sidepanel.js -> background.js -> capture.js
  const sidepanelHarness = createSidepanelHarness({
    onRuntimeMessage(msg) {
      return new Promise((resolve) => {
        backgroundListener!(msg, {}, (res) => resolve(res));
      });
    },
  });

  const [bridgeRes] = await sidepanelHarness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "captureInbox",
    requestId: "req-inbox-1",
  });

  assert.ok(bridgeRes);
  assert.equal(bridgeRes.payload.type, "PF_EXT_BRIDGE_RES");
  assert.equal(bridgeRes.payload.action, "captureInbox");
  assert.equal(bridgeRes.payload.requestId, "req-inbox-1");
  assert.equal(bridgeRes.payload.ok, true);

  const items = ((bridgeRes.payload.payload as Record<string, unknown>).items as Array<Record<string, unknown>>) || [];
  assert.equal(items.length, 2);

  assert.equal(items[0].threadId, "1933f9a001122334");
  assert.equal(items[0].from, "IMC Dispatch <dispatch@imclogistics.com>");
  assert.equal(items[0].subject, "Tender PO 99104 - Houston TX to Dallas TX");
  assert.equal(items[0].snippet, "Need 53ft dry van ready 08:00 sharp");
  assert.equal(items[0].receivedAt, "Wed, Nov 18, 2026, 10:05 AM");
  assert.equal(items[0].unread, true);
  assert.equal(items[0].permalink, "https://mail.google.com/mail/u/0/#inbox/1933f9a001122334");

  assert.equal(items[1].threadId, "1816049918273645123");
  assert.equal(items[1].unread, false);
  assert.equal(items[1].snippet, "Signed BOL and POD attached for payment");
  assert.equal(
    items[1].permalink,
    "https://mail.google.com/mail/u/0/#search/POD%20Attached%20Load%20132784381",
  );
  assert.equal(ingestPosts.length, 2, "captureInbox should also POST latest items to /api/inbox/ingest");
  const secondRead = await inbox();
  for (const item of items) {
    assert.equal(secondRead.filter((row) => row.threadId === item.threadId && row.subject === item.subject).length, 1);
  }
});

test("openGmailThread navigates existing or new Gmail tab and enforces strict https://mail.google.com/ origin", async () => {
  const backgroundSource = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");

  let openGmailTabs: Array<{ id: number; url: string }> = [
    { id: 91, url: "https://mail.google.com/mail/u/0/#inbox" },
  ];
  const updatedTabs: Array<{ tabId: number; props: { url: string; active: boolean } }> = [];
  const createdTabs: Array<{ url: string }> = [];

  let backgroundListener: ((msg: Record<string, unknown>, sender: unknown, sendResponse: (r: unknown) => void) => boolean) | null = null;

  const backgroundContext = vm.createContext({
    Promise,
    URL,
    JSON,
    encodeURIComponent,
    fetch: async () => ({ ok: true, status: 200, json: async () => ({ ok: true }) }),
    chrome: {
      sidePanel: {
        setPanelBehavior() {
          return Promise.resolve();
        },
      },
      tabs: {
        query() {
          return Promise.resolve(openGmailTabs);
        },
        sendMessage() {
          return Promise.resolve({ ok: true });
        },
        update(tabId: number, props: { url: string; active: boolean }) {
          updatedTabs.push({ tabId, props: JSON.parse(JSON.stringify(props)) });
          return Promise.resolve({ id: tabId, ...props });
        },
        create(props: { url: string }) {
          createdTabs.push(JSON.parse(JSON.stringify(props)));
          return Promise.resolve({ id: 105, ...props });
        },
      },
      scripting: {
        executeScript() {
          return Promise.resolve();
        },
      },
      runtime: {
        onMessage: {
          addListener(fn: typeof backgroundListener) {
            backgroundListener = fn;
          },
        },
      },
    },
  });

  vm.runInContext(backgroundSource, backgroundContext);
  assert.ok(backgroundListener);

  const sidepanelHarness = createSidepanelHarness({
    onRuntimeMessage(msg) {
      return new Promise((resolve) => {
        backgroundListener!(msg, {}, (res) => resolve(res));
      });
    },
  });

  // 1. Navigate existing mail.google.com tab to a 16-hex thread permalink
  const [openExistingRes] = await sidepanelHarness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "openGmailThread",
    requestId: "open-1",
    payload: {
      permalink: "https://mail.google.com/mail/u/0/#inbox/1933f9a001122334",
    },
  });
  assert.deepEqual(openExistingRes.payload, {
    type: "PF_EXT_BRIDGE_RES",
    action: "openGmailThread",
    requestId: "open-1",
    ok: true,
  });
  assert.equal(updatedTabs.length, 1);
  assert.equal(updatedTabs[0].tabId, 91);
  assert.deepEqual(updatedTabs[0].props, {
    url: "https://mail.google.com/mail/u/0/#inbox/1933f9a001122334",
    active: true,
  });

  // 2. Open a new Gmail search tab when no Gmail tab is currently open
  openGmailTabs = [];
  const [openCreatedRes] = await sidepanelHarness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "openGmailThread",
    requestId: "open-2",
    payload: {
      query: "PO 99104 IMC Logistics",
    },
  });
  assert.equal(openCreatedRes.payload.ok, true);
  assert.equal(createdTabs.length, 1);
  assert.equal(
    createdTabs[0].url,
    "https://mail.google.com/mail/u/0/#search/PO%2099104%20IMC%20Logistics",
  );

  // 3. Reject non-Gmail origins in both sidepanel.js and background.js
  for (const badUrl of [
    "https://evil.example.com/mail/u/0/#inbox/1933f9a001122334",
    "http://mail.google.com/mail/u/0/#inbox/1933f9a001122334",
    "javascript:alert(1)",
    "https://fivenines-gbots.fly.dev/?panel=1",
  ]) {
    const [rejectedBridge] = await sidepanelHarness.dispatchPanelPostMessage({
      type: "PF_EXT_BRIDGE",
      action: "openGmailThread",
      requestId: `bad-${badUrl.slice(0, 8)}`,
      payload: { url: badUrl },
    });
    assert.equal(rejectedBridge.payload.ok, false);
    assert.equal(rejectedBridge.payload.error, "invalid_gmail_origin");

    const directBgRes = await new Promise<Record<string, unknown>>((resolve) => {
      backgroundListener!(
        { type: "PF_BG_OPEN_GMAIL_THREAD", payload: { url: badUrl } },
        {},
        (res) => resolve(res as Record<string, unknown>),
      );
    });
    assert.equal(directBgRes.ok, false);
    assert.equal(directBgRes.error, "invalid_gmail_origin");
  }

  assert.equal(updatedTabs.length, 1, "rejected URLs must never update tabs");
  assert.equal(createdTabs.length, 1, "rejected URLs must never create tabs");
});

test("capture.js sanitizeReplyHtml blocks obfuscated XSS, failed ingest does not lock signature, and sidepanel.js handles circular/UTF-8 storage values", async () => {
  const captureSource = fs.readFileSync(path.join(EXT_DIR, "capture.js"), "utf8");
  const backgroundSource = fs.readFileSync(path.join(EXT_DIR, "background.js"), "utf8");

  // 1. Expose sanitizeReplyHtml with a minimal DOMParser mock
  const makeEl = (tag: string, attrs: Array<{ name: string; value: string }>) => {
    const attrList = [...attrs];
    return {
      tagName: tag.toUpperCase(),
      removed: false,
      get attributes() {
        return attrList;
      },
      remove() {
        this.removed = true;
      },
      removeAttribute(name: string) {
        const idx = attrList.findIndex((a) => a.name === name);
        if (idx >= 0) attrList.splice(idx, 1);
      },
    };
  };

  let lastParsedEls: ReturnType<typeof makeEl>[] = [];
  let lastBlockedEls: ReturnType<typeof makeEl>[] = [];

  class MockDOMParser {
    parseFromString(html: string) {
      const blocked: ReturnType<typeof makeEl>[] = [];
      const kept: ReturnType<typeof makeEl>[] = [];
      const tagRe = /<([a-z0-9]+)([^>]*)>/gi;
      for (const m of html.matchAll(tagRe)) {
        const tag = m[1].toLowerCase();
        const attrText = m[2] || "";
        const attrs: Array<{ name: string; value: string }> = [];
        for (const am of attrText.matchAll(/([a-z0-9:_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
          attrs.push({ name: am[1], value: am[2] ?? am[3] ?? am[4] ?? "" });
        }
        const el = makeEl(tag, attrs);
        if (["script", "iframe", "object", "embed", "link", "meta", "style", "form", "svg", "base", "math", "template", "noscript"].includes(tag)) {
          blocked.push(el);
        } else {
          kept.push(el);
        }
      }
      lastBlockedEls = blocked;
      lastParsedEls = kept;
      return {
        body: {
          querySelectorAll: () => kept,
          get innerHTML() {
            return kept
              .filter((e) => !e.removed)
              .map((e) => `<${e.tagName.toLowerCase()}${e.attributes.map((a) => ` ${a.name}="${a.value}"`).join("")}>`)
              .join("");
          },
        },
        querySelectorAll: () => blocked,
      };
    }
  }

  // Extract pure helper checks by evaluating capture.js with DOMParser + failing sendMessage
  let sendCount = 0;
  let shouldFail = true;
  let captureListener: ((msg: Record<string, unknown>, sender: unknown, sendResponse: (r: unknown) => void) => boolean) | null = null;
  const scheduled: Array<() => void> = [];
  const row = {
    isConnected: true,
    hidden: false,
    classList: { contains: () => false },
    getAttribute: (name: string) => (name === "data-legacy-thread-id" ? "1933f9a001122334" : null),
    querySelector: (sel: string) => {
      if (sel.includes("span[email]")) return { innerText: "Ops", getAttribute: (a: string) => (a === "email" ? "ops@example.com" : "Ops") };
      if (sel.includes(".bog")) return { innerText: "Test load" };
      if (sel === ".y2") return { innerText: " - Body text A" };
      if (sel.includes(".xW")) return { innerText: "10:00 AM", getAttribute: (a: string) => (a === "title" ? "10:00 AM" : null) };
      return null;
    },
  };

  const captureContext = vm.createContext({
    URL,
    Date,
    Promise,
    Set,
    String,
    Number,
    Math,
    Boolean,
    DOMParser: MockDOMParser,
    setTimeout: (fn: () => void) => {
      scheduled.push(fn);
      return 1;
    },
    decodeURIComponent,
    encodeURIComponent,
    window: {
      location: {
        href: "https://mail.google.com/mail/u/0/#label/freight",
        origin: "https://mail.google.com",
        pathname: "/mail/u/0/",
        hash: "#label/freight",
      },
      addEventListener() {},
    },
    document: {
      querySelector: () => null,
      querySelectorAll: (sel: string) => (sel === "tr.zA" ? [row] : []),
    },
    chrome: {
      runtime: {
        onMessage: { addListener: (fn: typeof captureListener) => { captureListener = fn; } },
        sendMessage: () => {
          sendCount += 1;
          return Promise.resolve(shouldFail ? { ok: false, ingestOk: false, status: 500 } : { ok: true, ingested: 1 });
        },
      },
    },
  });

  const instrumentedCapture = captureSource.replace(
    "  scheduleDebouncedInboxSync(350);\n})();",
    "  globalThis.__sanitizeReplyHtml = sanitizeReplyHtml;\n  globalThis.__sendAutoSyncIfChanged = sendAutoSyncIfChanged;\n  globalThis.__sanitizeDownloadUrl = sanitizeDownloadUrl;\n  scheduleDebouncedInboxSync(350);\n})();",
  );
  vm.runInContext(instrumentedCapture, captureContext);

  const sanitizeReplyHtml = captureContext.__sanitizeReplyHtml as (h: string) => string;
  const sanitized = sanitizeReplyHtml(
    '<a href="java\tscript:alert(1)">bad1</a>' +
      '<a href="data:text/html,<script>alert(1)</script>">bad2</a>' +
      '<a href="https://example.com" xlink:href="javascript:alert(1)" style="color:red">ok</a>' +
      '<svg onload="alert(1)"></svg>' +
      '<base href="https://evil.example">' +
      '<math><mtext>x</mtext></math>' +
      '<img src="vbscript:msgbox(1)" srcset="https://evil.example/x.png">',
  );
  assert.ok(lastBlockedEls.length >= 3, "expected svg, base, and math elements to be removed");
  assert.ok(!/javascript:|java\tscript:|data:|vbscript:|xlink:href|srcset|style=|<svg|<base|<math/i.test(sanitized), sanitized);
  assert.match(sanitized, /href="https:\/\/example\.com"/);
  assert.ok(lastParsedEls.length > 0);

  const sanitizeDownloadUrl = captureContext.__sanitizeDownloadUrl as (u: string) => string;
  assert.equal(sanitizeDownloadUrl("data:text/html,<script>alert(1)</script>"), "");
  assert.equal(sanitizeDownloadUrl("blob:https://mail.google.com/abc"), "");
  assert.equal(sanitizeDownloadUrl("http://mail.google.com/file.pdf"), "");
  assert.equal(sanitizeDownloadUrl("https://mail.google.com/mail/u/0?attid=0.1"), "https://mail.google.com/mail/u/0?attid=0.1");

  // 2. Failed auto-sync must NOT lock lastSyncedSignature; next trigger retries
  const sendAutoSyncIfChanged = captureContext.__sendAutoSyncIfChanged as (force: boolean) => unknown[];
  sendAutoSyncIfChanged(false);
  await new Promise((r) => setImmediate(r));
  assert.equal(sendCount, 1);

  shouldFail = false;
  sendAutoSyncIfChanged(false);
  await new Promise((r) => setImmediate(r));
  assert.equal(sendCount, 2, "failed ingest must not lock signature");

  sendAutoSyncIfChanged(false);
  await new Promise((r) => setImmediate(r));
  assert.equal(sendCount, 2, "successful ingest should lock signature");

  // 3. background.js + sidepanel.js propagate ingest failure accurately
  let bgListener: ((msg: Record<string, unknown>, sender: unknown, sendResponse: (r: unknown) => void) => boolean) | null = null;
  const bgContext = vm.createContext({
    Promise,
    URL,
    JSON,
    encodeURIComponent,
    fetch: async () => ({ ok: false, status: 503, json: async () => ({}) }),
    chrome: {
      sidePanel: { setPanelBehavior: () => Promise.resolve() },
      tabs: {
        query: () => Promise.resolve([{ id: 7, url: "https://mail.google.com/mail/u/0/#inbox" }]),
        sendMessage: (_id: number, msg: Record<string, unknown>) =>
          new Promise((resolve) => captureListener!(msg, {}, resolve)),
      },
      scripting: { executeScript: () => Promise.resolve() },
      runtime: { onMessage: { addListener: (fn: typeof bgListener) => { bgListener = fn; } } },
    },
  });
  vm.runInContext(backgroundSource, bgContext);
  const sidepanelHarness = createSidepanelHarness({
    onRuntimeMessage: (msg) => new Promise((resolve) => bgListener!(msg, {}, resolve)),
  });
  const [failedInboxRes] = await sidepanelHarness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "captureInbox",
    requestId: "req-fail-503",
  });
  assert.equal(failedInboxRes.payload.ok, false);
  assert.equal(failedInboxRes.payload.ingestOk, false);
  assert.equal(failedInboxRes.payload.status, 503);

  // 4. sidepanel.js handleStorageSet rejects circular values and measures UTF-8 byte length
  const circular: Record<string, unknown> = {};
  circular.self = circular;
  const [circRes] = await sidepanelHarness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "storageSet",
    requestId: "req-circular",
    key: "pf_ap_TaskConfig",
    value: circular,
  });
  assert.equal(circRes.payload.ok, false);
  assert.equal(circRes.payload.error, "invalid_storage_value");

  // 5000 4-byte emoji chars -> .length === 10000 (<16384), UTF-8 bytes === 20000 (>16384)
  const [utf8Res] = await sidepanelHarness.dispatchPanelPostMessage({
    type: "PF_EXT_BRIDGE",
    action: "storageSet",
    requestId: "req-utf8-large",
    key: "pf_ap_FilterQuery",
    value: "🚚".repeat(5000),
  });
  assert.equal(utf8Res.payload.ok, false);
  assert.equal(utf8Res.payload.error, "storage_value_too_large");

  // sidepanel.html no longer requests unused clipboard-read
  const sidepanelHtml = fs.readFileSync(path.join(EXT_DIR, "sidepanel.html"), "utf8");
  assert.ok(!sidepanelHtml.includes("clipboard-read"));
  assert.match(sidepanelHtml, /allow="clipboard-write"/);
});
