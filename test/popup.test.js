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

test("the popup accepts exactly the pages the manifest grants", () => {
  const { api } = loadPopup();

  // Granted by the manifest today.
  assert.equal(api.isReservationsPage("https://www.airbnb.pt/hosting/reservations"), true);
  assert.equal(api.isReservationsPage("https://www.airbnb.pt/hosting/reservations/completed"), true);
  assert.equal(api.isReservationsPage("https://www.airbnb.com/hosting/reservations/all"), true);
});

test("domains the manifest does not grant are rejected", () => {
  const { api } = loadPopup();

  // The regression this replaced: the popup claimed to support every Airbnb
  // domain while the manifest only allowed two, so on airbnb.es it announced
  // the page was fine and then failed to inject, blaming the page.
  assert.equal(api.isReservationsPage("https://www.airbnb.es/hosting/reservations"), false);
  assert.equal(api.isReservationsPage("https://www.airbnb.fr/hosting/reservations"), false);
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

// --- Duration estimates ---

test("durations are phrased in units people read at a glance", () => {
  const { api } = loadPopup();

  assert.equal(api.formatDuration(30), "30s");
  assert.equal(api.formatDuration(120), "2 min");
  assert.equal(api.formatDuration(3600), "1h00");
  assert.equal(api.formatDuration(5400), "1h30");
});
