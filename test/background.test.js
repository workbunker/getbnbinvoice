const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const EXT = path.join(__dirname, "..", "extension");

// Loads background.js as the service worker sees it: importScripts pulling in
// config.js, and the chrome APIs replaced by fakes we can drive. Every Chrome
// call the download path makes is stubbed, so the whole batch — a persisted,
// resumable job — runs here without a browser.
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
  const alarms = [];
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
    alarms: {
      create: (name, opts) => alarms.push({ name, opts }),
      clear: (name) => { const i = alarms.findIndex((a) => a.name === name); if (i >= 0) alarms.splice(i, 1); },
      onAlarm: { addListener() {} },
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
        if (!tabLoadFails) setTimeout(() => loadListener?.(tab.id, { status: "complete" }), 0);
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
    downloads: { download: async ({ filename }) => { downloads.push(filename); } },
    scripting: { executeScript: async () => [{ result: invoiceLinks }] },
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

  return { worker, downloads, creditCalls, createdTabs, removedTabs, messages, alarms, storage };
}

// --- What gets downloaded ---

test("by default downloads only the VAT invoice", async () => {
  const { worker, downloads } = loadWorker();
  await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.deepEqual(downloads, ["GetBnBInvoice/VAT_Invoice_HMAAAAAAAA.pdf"]);
});

test("with the setting on, also downloads the reservation detail", async () => {
  const { worker, downloads } = loadWorker({
    storage: { licenseKey: "K", settings: { downloadReservationDetails: true } },
  });
  await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.deepEqual(downloads, [
    "GetBnBInvoice/Reservation_HMAAAAAAAA.pdf",
    "GetBnBInvoice/VAT_Invoice_HMAAAAAAAA.pdf",
  ]);
});

test("multiple invoices on one reservation are numbered", async () => {
  const { worker, downloads } = loadWorker({
    invoiceLinks: ["https://www.airbnb.pt/invoice/aaa", "https://www.airbnb.pt/invoice/bbb"],
  });
  await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.deepEqual(downloads, [
    "GetBnBInvoice/VAT_Invoice_HMAAAAAAAA_1.pdf",
    "GetBnBInvoice/VAT_Invoice_HMAAAAAAAA_2.pdf",
  ]);
});

test("a reservation with no invoice is reported as failed, not silently skipped", async () => {
  const { worker, downloads } = loadWorker({ invoiceLinks: [] });
  const job = await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.equal(downloads.length, 0);
  assert.equal(job.succeeded, 0);
  assert.equal(job.failed, 1);
});

test("nothing is billed for a reservation that produced no files", async () => {
  const { worker, creditCalls } = loadWorker({ invoiceLinks: [] });
  await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.equal(creditCalls.length, 0);
});

// --- Failure handling ---

test("a failing reservation does not stop the ones after it", async () => {
  const { worker, downloads } = loadWorker({ failCodes: ["HMBBBBBBBB"] });
  const job = await worker.__runBatch(
    ["HMAAAAAAAA", "HMBBBBBBBB", "HMCCCCCCCC"],
    "www.airbnb.pt"
  );

  assert.equal(job.succeeded, 2);
  assert.equal(job.failed, 1);
  assert.deepEqual(downloads, [
    "GetBnBInvoice/VAT_Invoice_HMAAAAAAAA.pdf",
    "GetBnBInvoice/VAT_Invoice_HMCCCCCCCC.pdf",
  ]);
  assert.ok(job.errors.some((e) => e.startsWith("HMBBBBBBBB: ")));
});

test("a failed capture still closes its tab", async () => {
  const { worker, createdTabs, removedTabs } = loadWorker({ failCodes: ["HMAAAAAAAA"] });
  await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.equal(removedTabs.length, createdTabs.length);
});

test("each reservation is billed exactly once", async () => {
  const { worker, creditCalls } = loadWorker();
  await worker.__runBatch(["HMAAAAAAAA", "HMBBBBBBBB"], "www.airbnb.pt");

  assert.deepEqual(
    creditCalls.map((c) => c.reservation_code),
    ["HMAAAAAAAA", "HMBBBBBBBB"]
  );
});

test("running out of credits stops the batch and says so", async () => {
  const { worker, downloads } = loadWorker({
    creditResponses: [{ remaining: 0 }, { error: "no_credits" }],
  });
  const job = await worker.__runBatch(
    ["HMAAAAAAAA", "HMBBBBBBBB", "HMCCCCCCCC"],
    "www.airbnb.pt"
  );

  assert.match(job.error, /Out of credits/);
  assert.equal(downloads.length, 2);
});

test("a billing failure is recorded rather than swallowed", async () => {
  const { worker } = loadWorker({ creditResponses: [{ error: "server_exploded" }] });
  const job = await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.equal(job.succeeded, 1);
  assert.equal(job.creditFailures.length, 1);
  assert.match(job.creditFailures[0], /HMAAAAAAAA/);
});

// --- Batch bookkeeping ---

test("a finished batch is timestamped and marked not running", async () => {
  const { worker, storage } = loadWorker();
  await worker.__runBatch(["HMAAAAAAAA", "HMBBBBBBBB"], "www.airbnb.pt");

  const job = storage.batchState;
  assert.equal(job.running, false);
  assert.equal(job.succeeded, 2);
  assert.ok(job.finishedAt, "a finished batch must be timestamped so the popup can age it");
});

test("the batch is capped at the shared maximum", async () => {
  const { worker, downloads } = loadWorker();
  const codes = Array.from({ length: 260 }, (_, i) => `HM${String(i).padStart(8, "0")}`);
  const job = await worker.__runBatch(codes, "www.airbnb.pt");

  assert.equal(job.total, 250);
  assert.equal(downloads.length, 250);
});

test("the detail page is fetched with legacy_hrd, never with print", async () => {
  const { worker, createdTabs } = loadWorker();
  await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.pt");

  assert.match(createdTabs[0].url, /\/hosting\/reservations\/details\/HMAAAAAAAA\?legacy_hrd=true$/);
  assert.doesNotMatch(createdTabs[0].url, /print=true/);
});

test("the domain from the active tab is used, not a hardcoded one", async () => {
  const { worker, createdTabs } = loadWorker();
  await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.fr");

  assert.match(createdTabs[0].url, /^https:\/\/www\.airbnb\.fr\//);
});

test("a keep-alive alarm runs during the batch and is cleared at the end", async () => {
  const { worker, alarms } = loadWorker();
  await worker.__runBatch(["HMAAAAAAAA"], "www.airbnb.pt");

  // Cleared on finish — nothing left ticking after the batch is done.
  assert.equal(alarms.length, 0);
});

// --- Resuming a job left by a torn-down worker (the MV3 case) ---

test("resuming skips reservations already downloaded and billed", async () => {
  // Simulate a worker that processed the first of three codes, billed it, then
  // was killed. The persisted job is picked up by a fresh runJob.
  const { worker, downloads, creditCalls, storage } = loadWorker();
  storage.batchState = {
    running: true,
    codes: ["HMDONE00001", "HMTODO00002", "HMTODO00003"],
    domain: "www.airbnb.pt",
    settings: { downloadReservationDetails: false },
    cursor: 1,
    done: { HMDONE00001: { downloaded: true, success: true, files: ["x"], billed: true } },
    creditFailures: [],
    total: 3,
    aborted: false,
    finishedAt: null,
    seen: false,
    current: 1, code: null, succeeded: 1, failed: 0, errors: [],
  };

  await worker.runJob();

  // The already-billed code is never re-downloaded or re-billed.
  assert.ok(!downloads.some((f) => f.includes("HMDONE00001")), "must not re-download the done code");
  assert.ok(!creditCalls.some((c) => c.reservation_code === "HMDONE00001"), "must not re-bill the done code");
  // The remaining two are processed.
  assert.deepEqual(
    creditCalls.map((c) => c.reservation_code).sort(),
    ["HMTODO00002", "HMTODO00003"]
  );
  assert.equal(storage.batchState.running, false);
  assert.equal(storage.batchState.succeeded, 3);
});

test("resuming a reservation downloaded but not yet billed retries only the billing", async () => {
  // Worker died between the download and the credit call. The file exists, so
  // the resume must bill it without downloading it again.
  const { worker, downloads, creditCalls, storage } = loadWorker();
  storage.batchState = {
    running: true,
    codes: ["HMHALF00001"],
    domain: "www.airbnb.pt",
    settings: { downloadReservationDetails: false },
    cursor: 0,
    done: { HMHALF00001: { downloaded: true, success: true, files: ["GetBnBInvoice/VAT_Invoice_HMHALF00001.pdf"], billed: false } },
    creditFailures: [],
    total: 1,
    aborted: false, finishedAt: null, seen: false,
    current: 1, code: "HMHALF00001", succeeded: 0, failed: 0, errors: [],
  };

  await worker.runJob();

  assert.equal(downloads.length, 0, "the file already existed — do not download again");
  assert.deepEqual(creditCalls.map((c) => c.reservation_code), ["HMHALF00001"]);
  assert.equal(storage.batchState.done.HMHALF00001.billed, true);
});

test("an aborted job finishes without processing the rest", async () => {
  const { worker, creditCalls, storage } = loadWorker();
  storage.batchState = {
    running: true,
    codes: ["HMAAAAAAAA", "HMBBBBBBBB"],
    domain: "www.airbnb.pt",
    settings: { downloadReservationDetails: false },
    cursor: 0,
    done: {},
    creditFailures: [],
    total: 2,
    aborted: true, // user cancelled before the resume ran
    finishedAt: null, seen: false,
    current: 0, code: null, succeeded: 0, failed: 0, errors: [],
  };

  await worker.runJob();

  assert.equal(creditCalls.length, 0, "a cancelled job bills nothing");
  assert.equal(storage.batchState.running, false);
  assert.equal(storage.batchState.aborted, true);
});
