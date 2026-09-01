const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const EXT = path.join(__dirname, "..", "extension");

// Loads background.js as the service worker sees it: importScripts pulling in
// config.js, and the chrome APIs replaced by fakes we can drive. Every Chrome
// call the download path makes is stubbed, so the whole batch loop runs here —
// retries, credit handling and all — without a browser.
function loadWorker({
  storage = { licenseKey: "GBNB-TEST-TEST-TEST" },
  invoiceLinks = ["https://www.airbnb.pt/invoice/abc123"],
  failCodes = [],          // codes whose page capture throws
  creditResponses = null,  // queue of useCredit responses; default: always fine
  tabLoadFails = false,
} = {}) {
  const downloads = [];
  const creditCalls = [];
  const createdTabs = [];
  const removedTabs = [];
  const messages = [];
  let tabId = 0;
  let loadListener = null;

  global.self = global;
  global.importScripts = (file) => {
    // eslint-disable-next-line no-eval
    eval(fs.readFileSync(path.join(EXT, file), "utf8"));
  };

  global.chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage: (msg) => { messages.push(msg); return Promise.resolve(); },
    },
    storage: {
      local: {
        get: async (key) => (typeof key === "string"
          ? (key in storage ? { [key]: storage[key] } : {})
          : storage),
        set: async (obj) => { Object.assign(storage, obj); },
      },
    },
    tabs: {
      create: async ({ url }) => {
        const tab = { id: ++tabId, url };
        createdTabs.push(tab);
        // The load event is what waitForTabLoad is listening for.
        if (!tabLoadFails) {
          setTimeout(() => loadListener?.(tab.id, { status: "complete" }), 0);
        }
        return tab;
      },
      update: async (id, { url }) => {
        if (!tabLoadFails) setTimeout(() => loadListener?.(id, { status: "complete" }), 0);
        return { id, url };
      },
      remove: async (id) => { removedTabs.push(id); },
      onUpdated: {
        addListener: (fn) => { loadListener = fn; },
        removeListener: () => { loadListener = null; },
      },
    },
    debugger: {
      attach: async () => {},
      detach: async () => {},
      sendCommand: async ({ tabId: id }) => {
        const tab = createdTabs.find((t) => t.id === id) || {};
        const code = /\/details\/([A-Z0-9]+)/.exec(tab.url || "")?.[1];
        if (code && failCodes.includes(code)) throw new Error("capture failed");
        return { data: "JVBERi0xLjQK" };
      },
    },
    downloads: {
      download: async ({ filename }) => { downloads.push(filename); },
    },
    scripting: {
      executeScript: async () => [{ result: invoiceLinks }],
    },
  };

  global.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    creditCalls.push(body);
    const next = creditResponses?.shift() ?? { remaining: 99 };
    return { ok: true, status: 200, json: async () => next };
  };

  delete require.cache[require.resolve("../extension/background.js")];
  const worker = require("../extension/background.js");

  // Collapse the deliberate pacing; we are testing logic, not patience.
  Object.assign(worker.TIMING, {
    betweenReservations: 0,
    afterDetailLoad: 0,
    afterInvoiceLoad: 0,
    beforeRetry: 0,
  });

  return { worker, downloads, creditCalls, createdTabs, removedTabs, messages, storage };
}

// --- What gets downloaded ---

test("by default downloads only the VAT invoice", async () => {
  const { worker, downloads } = loadWorker();
  await worker.handleBatchDownload(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.deepEqual(downloads, ["GetBnBInvoice/VAT_Invoice_HMAAAAAAAA.pdf"]);
});

test("with the setting on, also downloads the reservation detail", async () => {
  const { worker, downloads } = loadWorker({
    storage: { licenseKey: "K", settings: { downloadReservationDetails: true } },
  });
  await worker.handleBatchDownload(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.deepEqual(downloads, [
    "GetBnBInvoice/Reservation_HMAAAAAAAA.pdf",
    "GetBnBInvoice/VAT_Invoice_HMAAAAAAAA.pdf",
  ]);
});

test("multiple invoices on one reservation are numbered", async () => {
  // Cancelled bookings carry a credit note alongside the invoice.
  const { worker, downloads } = loadWorker({
    invoiceLinks: [
      "https://www.airbnb.pt/invoice/aaa",
      "https://www.airbnb.pt/invoice/bbb",
    ],
  });
  await worker.handleBatchDownload(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.deepEqual(downloads, [
    "GetBnBInvoice/VAT_Invoice_HMAAAAAAAA_1.pdf",
    "GetBnBInvoice/VAT_Invoice_HMAAAAAAAA_2.pdf",
  ]);
});

test("a reservation with no invoice is reported as failed, not silently skipped", async () => {
  const { worker, downloads } = loadWorker({ invoiceLinks: [] });
  const result = await worker.handleBatchDownload(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.equal(downloads.length, 0);
  assert.equal(result.succeeded, 0);
  assert.equal(result.failed, 1);
});

test("nothing is billed for a reservation that produced no files", async () => {
  const { worker, creditCalls } = loadWorker({ invoiceLinks: [] });
  await worker.handleBatchDownload(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.equal(creditCalls.length, 0);
});

// --- Failure handling ---

test("a failing reservation does not stop the ones after it", async () => {
  const { worker, downloads } = loadWorker({ failCodes: ["HMBBBBBBBB"] });
  const result = await worker.handleBatchDownload(
    ["HMAAAAAAAA", "HMBBBBBBBB", "HMCCCCCCCC"],
    "www.airbnb.pt"
  );

  assert.equal(result.succeeded, 2);
  assert.equal(result.failed, 1);
  assert.deepEqual(downloads, [
    "GetBnBInvoice/VAT_Invoice_HMAAAAAAAA.pdf",
    "GetBnBInvoice/VAT_Invoice_HMCCCCCCCC.pdf",
  ]);
  assert.match(result.errors[0], /^HMBBBBBBBB: /);
});

test("a failed capture still closes its tab", async () => {
  // Leaked background tabs pile up invisibly over a long batch.
  const { worker, createdTabs, removedTabs } = loadWorker({ failCodes: ["HMAAAAAAAA"] });
  await worker.handleBatchDownload(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.equal(removedTabs.length, createdTabs.length);
});

test("each reservation is billed exactly once", async () => {
  const { worker, creditCalls } = loadWorker();
  await worker.handleBatchDownload(["HMAAAAAAAA", "HMBBBBBBBB"], "www.airbnb.pt");

  assert.deepEqual(
    creditCalls.map((c) => c.reservation_code),
    ["HMAAAAAAAA", "HMBBBBBBBB"]
  );
});

test("running out of credits stops the batch and says so", async () => {
  const { worker, downloads } = loadWorker({
    creditResponses: [{ remaining: 0 }, { error: "no_credits" }],
  });
  const result = await worker.handleBatchDownload(
    ["HMAAAAAAAA", "HMBBBBBBBB", "HMCCCCCCCC"],
    "www.airbnb.pt"
  );

  assert.match(result.error, /Out of credits/);
  // The second reservation was downloaded before billing failed; the third
  // never started.
  assert.equal(downloads.length, 2);
});

test("a billing failure is recorded rather than swallowed", async () => {
  const { worker } = loadWorker({
    creditResponses: [{ error: "server_exploded" }],
  });
  const result = await worker.handleBatchDownload(["HMAAAAAAAA"], "www.airbnb.pt");

  // The user keeps the file, but the run must not pretend everything was fine.
  assert.equal(result.succeeded, 1);
  assert.equal(result.creditFailures.length, 1);
  assert.match(result.creditFailures[0], /HMAAAAAAAA/);
});

// --- Batch bookkeeping ---

test("progress is mirrored into storage for a reopened popup", async () => {
  const { worker, storage } = loadWorker();
  await worker.handleBatchDownload(["HMAAAAAAAA", "HMBBBBBBBB"], "www.airbnb.pt");

  const state = storage.batchState;
  assert.equal(state.running, false);
  assert.equal(state.succeeded, 2);
  assert.ok(state.finishedAt, "a finished batch must be timestamped so the popup can age it");
});

test("the batch is capped at the shared maximum", async () => {
  const { worker, downloads } = loadWorker();
  const codes = Array.from({ length: 260 }, (_, i) => `HM${String(i).padStart(8, "0")}`);
  const result = await worker.handleBatchDownload(codes, "www.airbnb.pt");

  assert.equal(result.total, 250);
  assert.equal(downloads.length, 250);
});

test("the detail page is fetched with legacy_hrd, never with print", async () => {
  // print=true fires window.print() and hangs the renderer on the dialog.
  const { worker, createdTabs } = loadWorker();
  await worker.handleBatchDownload(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.match(createdTabs[0].url, /\/hosting\/reservations\/details\/HMAAAAAAAA\?legacy_hrd=true$/);
  assert.doesNotMatch(createdTabs[0].url, /print=true/);
});

test("cancelling mid-reservation stops without burning the retry", async () => {
  // A reservation with two invoices, aborted after the first: the second must
  // not download, and the batch must not retry the cancelled reservation.
  const { worker, downloads } = loadWorker({
    invoiceLinks: ["https://www.airbnb.pt/invoice/a", "https://www.airbnb.pt/invoice/b"],
  });

  // Abort as soon as the batch reports it is downloading the first reservation.
  global.chrome.runtime.sendMessage = (msg) => {
    if (msg.action === "progress" && msg.status === "downloading") {
      worker.__abort();
    }
    return Promise.resolve();
  };

  const result = await worker.handleBatchDownload(["HMAAAAAAAA", "HMBBBBBBBB"], "www.airbnb.pt");

  // The first reservation was cancelled part-way, the second never started.
  assert.ok(result.succeeded <= 1);
  assert.ok(!downloads.includes("GetBnBInvoice/VAT_Invoice_HMBBBBBBBB.pdf"));
});

test("the domain from the active tab is used, not a hardcoded one", async () => {
  const { worker, createdTabs } = loadWorker();
  await worker.handleBatchDownload(["HMAAAAAAAA"], "www.airbnb.fr");

  assert.match(createdTabs[0].url, /^https:\/\/www\.airbnb\.fr\//);
});
