const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { JSDOM } = require("jsdom");

const EXT = path.join(__dirname, "..", "extension");
const manifest = JSON.parse(fs.readFileSync(path.join(EXT, "manifest.json"), "utf8"));

// Boots popup.html the way Chrome does — config.js first, then popup.js — with
// the chrome APIs stubbed. This is an integration check: it fails if the popup
// throws on load, which is what a broken shared config or a missing element
// looks like in practice.
function loadPopup({ tabUrl = "https://www.airbnb.pt/hosting/reservations", storage = {} } = {}) {
  const html = fs.readFileSync(path.join(EXT, "popup.html"), "utf8");
  const dom = new JSDOM(html, { runScripts: "outside-only", url: "chrome-extension://test/popup.html" });

  const messagesSent = [];
  global.window = dom.window;
  global.document = dom.window.document;
  global.chrome = {
    runtime: {
      getManifest: () => manifest,
      onMessage: { addListener() {} },
      sendMessage: (msg) => {
        messagesSent.push(msg);
        return Promise.resolve({ running: false });
      },
    },
    storage: {
      local: {
        get: async (key) => {
          if (typeof key === "string") return key in storage ? { [key]: storage[key] } : {};
          return storage;
        },
        set: async (obj) => Object.assign(storage, obj),
        remove: async (key) => { delete storage[key]; },
      },
    },
    tabs: {
      query: async () => [{ id: 1, url: tabUrl }],
      sendMessage: async () => ({ reservations: [], pagination: null }),
    },
    scripting: { executeScript: async () => [{ result: [] }] },
  };
  dom.window.chrome = global.chrome;
  global.fetch = async () => ({ ok: true, status: 200, json: async () => ({ remaining: 10, total: 10 }) });

  // config.js assigns onto the global; popup.js reads it at module scope.
  dom.window.eval(fs.readFileSync(path.join(EXT, "config.js"), "utf8"));
  global.window.GBNB = dom.window.GBNB;

  delete require.cache[require.resolve("../extension/popup.js")];
  const api = require("../extension/popup.js");
  return { api, dom, messagesSent, storage };
}

test("popup.js loads without throwing", () => {
  assert.doesNotThrow(() => loadPopup());
});

test("config.js provides everything popup.js destructures", () => {
  const config = {};
  const src = fs.readFileSync(path.join(EXT, "config.js"), "utf8");
  new Function("self", src)(config);

  for (const key of ["API", "MAX_BATCH_SIZE", "STORAGE", "DEFAULT_SETTINGS", "DOWNLOAD_FOLDER"]) {
    assert.ok(key in config.GBNB, `config.js is missing ${key}`);
  }
  for (const key of ["licenseKey", "settings", "batchState"]) {
    assert.ok(key in config.GBNB.STORAGE, `STORAGE is missing ${key}`);
  }
});

test("every popup element the script reaches for exists in the HTML", () => {
  const js = fs.readFileSync(path.join(EXT, "popup.js"), "utf8");
  const html = fs.readFileSync(path.join(EXT, "popup.html"), "utf8");
  const ids = new Set([...js.matchAll(/\bel\("([a-z0-9-]+)"\)/g)].map((m) => m[1]));

  assert.ok(ids.size > 10, "expected the popup to reference many elements");
  for (const id of ids) {
    assert.ok(html.includes(`id="${id}"`), `popup.html has no element with id="${id}"`);
  }
});

// --- Which pages the popup accepts ---

test("the popup accepts the reservations page on every granted domain", () => {
  const { api } = loadPopup();

  for (const url of [
    "https://www.airbnb.pt/hosting/reservations",
    "https://www.airbnb.pt/hosting/reservations/completed",
    "https://www.airbnb.com/hosting/reservations/all",
    "https://www.airbnb.es/hosting/reservations",
    "https://www.airbnb.fr/hosting/reservations/completed",
    "https://www.airbnb.de/hosting/reservations",
    "https://www.airbnb.it/hosting/reservations",
    "https://www.airbnb.co.uk/hosting/reservations",
    "https://www.airbnb.com.mt/hosting/reservations",
  ]) {
    assert.equal(api.isReservationsPage(url), true, url);
  }
});

test("the bare domain works, not just www", () => {
  const { api } = loadPopup();
  assert.equal(api.isReservationsPage("https://airbnb.pt/hosting/reservations"), true);
});

test("a domain the manifest does not grant is rejected", () => {
  const { api } = loadPopup();

  // Airbnb domains outside the EU list: no permission, so the popup must say
  // so plainly rather than failing to inject and blaming the page.
  assert.equal(api.isReservationsPage("https://www.airbnb.com.br/hosting/reservations"), false);
  assert.equal(api.isReservationsPage("https://www.airbnb.jp/hosting/reservations"), false);
});

test("a host wildcard does not run past the host", () => {
  const { api } = loadPopup();

  // Turning every "*" into ".*" made these match: the wildcard would cross the
  // "/" and accept any site that merely mentioned airbnb.pt further along the
  // URL. A page like this could then have the content script injected into it.
  assert.equal(
    api.isReservationsPage("https://evil.example/?next=https://www.airbnb.pt/hosting/reservations"),
    false
  );
  assert.equal(
    api.isReservationsPage("https://evil.example/a/.airbnb.pt/hosting/reservations"),
    false
  );
});

test("other Airbnb pages are rejected", () => {
  const { api } = loadPopup();

  assert.equal(api.isReservationsPage("https://www.airbnb.pt/hosting"), false);
  assert.equal(api.isReservationsPage("https://www.airbnb.pt/"), false);
  assert.equal(api.isReservationsPage("https://www.airbnb.pt/hosting/stay/HMSX2BSQ4X"), false);
  assert.equal(api.isReservationsPage(undefined), false);
});

test("a lookalike domain cannot pass for Airbnb", () => {
  const { api } = loadPopup();

  assert.equal(api.isReservationsPage("https://www.airbnb.pt.evil.com/hosting/reservations"), false);
  assert.equal(api.isReservationsPage("https://notairbnb.com/hosting/reservations"), false);
});

test("an explicit port does not defeat the match", () => {
  const { api } = loadPopup();
  // Chrome injects regardless of port; the popup must agree, or it would hide
  // its UI on a page the content script is actually running on.
  assert.equal(api.isReservationsPage("https://www.airbnb.pt:8443/hosting/reservations"), true);
});

// --- Duration estimates ---

test("durations are phrased in units people read at a glance", () => {
  const { api } = loadPopup();

  assert.equal(api.formatDuration(30), "30s");
  assert.equal(api.formatDuration(120), "2 min");
  assert.equal(api.formatDuration(3600), "1h00");
  assert.equal(api.formatDuration(5400), "1h30");
});

// --- Selection is preserved across "Load all pages" (I6) ---

test("collecting more pages keeps the user's deselections", async () => {
  const { api } = loadPopup();
  const t = api._test;

  // Page 1 shown; user unchecks the middle one.
  t.reservations = [
    { code: "HMPAGE1AAA", guest: "A", checkin: "", amount: "" },
    { code: "HMPAGE1BBB", guest: "B", checkin: "", amount: "" },
    { code: "HMPAGE1CCC", guest: "C", checkin: "", amount: "" },
  ];
  t.renderReservations(t.reservations);
  document.querySelector('input[value="HMPAGE1BBB"]').checked = false;

  // Simulate what collectAllPages does after the collect returns: capture the
  // deselection, re-render the full (larger) list, reapply.
  const before = t.reservations.map((r) => r.code);
  const deselected = new Set(before.filter((c) => !t.checkedCodes().includes(c)));

  t.reservations = [
    ...t.reservations,
    { code: "HMPAGE2XXX", guest: "X", checkin: "", amount: "" },
    { code: "HMPAGE2YYY", guest: "Y", checkin: "", amount: "" },
  ];
  t.renderReservations(t.reservations);
  t.applyDeselection(deselected);

  const checked = t.checkedCodes();
  assert.ok(!checked.includes("HMPAGE1BBB"), "the deselected row stays unchecked");
  assert.ok(checked.includes("HMPAGE1AAA"), "other page-1 rows stay checked");
  assert.ok(checked.includes("HMPAGE2XXX"), "newly loaded rows default to checked");
  assert.equal(checked.length, 4);
});

// --- Credit badge never shows "undefined" (I5) ---

test("a non-invalid-key API error does not paint the badge with undefined", async () => {
  // apiCall only throws on 5xx; a { error: "rate_limited" } body resolves
  // normally and used to fall through to updateCreditBadge(undefined).
  const { api } = loadPopup({ storage: { licenseKey: "GBNB-XXXX-XXXX-XXXX" } });
  global.fetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ error: "rate_limited" }),
  });

  await api._test.init();

  // The old code called updateCreditBadge(undefined), which both printed
  // "undefined" and revealed the badge. The guard now skips it entirely.
  assert.notEqual(document.getElementById("credit-count").textContent, "undefined");
  assert.notEqual(
    document.getElementById("credit-badge").style.display,
    "flex",
    "badge stays hidden when the credit count is unknown"
  );
});
