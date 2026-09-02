importScripts("config.js");

console.log("[GetBnBInvoice] Background service worker started.");

const { MAX_BATCH_SIZE, STORAGE, DEFAULT_SETTINGS, DOWNLOAD_FOLDER, API } = self.GBNB;
const BATCH_STATE_KEY = STORAGE.batchState;
const SETTINGS_KEY = STORAGE.settings;

const MAX_RETRIES = 1;
const KEEPALIVE_ALARM = "gbnb-keepalive";

// Grouped so the test suite can collapse them. Airbnb renders the detail page
// well after the load event, hence the waits either side of the capture.
const TIMING = {
  betweenReservations: 2000,
  afterDetailLoad: 3000,
  afterInvoiceLoad: 2000,
  beforeRetry: 1000,
  pageLoadTimeout: 15000,
};

// abortRequested is read by handlePrintToPDF to interrupt a reservation mid-way.
let abortRequested = false;
// True only while runJob's loop is executing in THIS worker instance. Distinct
// from the job's persisted "running" flag, which outlives the worker: MV3 tears
// down idle workers, so the flag can say "running" when nothing is.
let jobRunning = false;

async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] || {}) };
}

// --- The batch as a persisted, resumable job ---
//
// A long run (hundreds of reservations, tens of minutes) will outlive the
// service worker: MV3 stops idle workers, and Chrome may reclaim one mid-batch.
// So the batch is not an in-memory loop — it is a job in storage that any worker
// instance can pick up and continue. Each reservation records whether it was
// downloaded and whether it was billed, so resuming never re-downloads a file
// and, above all, never bills a reservation twice.

async function loadJob() {
  const stored = await chrome.storage.local.get(BATCH_STATE_KEY);
  return stored[BATCH_STATE_KEY] || null;
}

async function saveJob(job) {
  await chrome.storage.local.set({ [BATCH_STATE_KEY]: job });
}

async function useCredit(reservationCode) {
  const { licenseKey } = await chrome.storage.local.get(STORAGE.licenseKey);
  if (!licenseKey) throw new Error("no_license");
  const res = await fetch(API.useCredit, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: licenseKey, reservation_code: reservationCode }),
  });
  if (!res.ok && res.status >= 500) throw new Error("server_error");
  const data = await res.json();
  if (data.error === "no_credits") throw new Error("no_credits");
  if (data.error === "invalid_key") throw new Error("invalid_key");
  if (data.error) throw new Error(data.error);
  return data.remaining;
}

// Keep the worker alive during a batch, and — if it is torn down anyway — wake
// it to resume. 0.5 min is the shortest period chrome.alarms allows; each firing
// resets the idle timer and re-enters runJob (a no-op if already running).
function startKeepAlive() {
  chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 0.5 });
}
function stopKeepAlive() {
  chrome.alarms.clear(KEEPALIVE_ALARM);
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === KEEPALIVE_ALARM) runJob();
});

async function startBatch(codes, domain) {
  const capped = codes.slice(0, MAX_BATCH_SIZE);
  const settings = await getSettings();
  const job = {
    running: true,
    codes: capped,
    domain,
    settings,
    cursor: 0,
    // code -> { downloaded, success, files, error, billed }
    done: {},
    creditFailures: [],
    total: capped.length,
    aborted: false,
    finishedAt: null,
    seen: false,
    // Popup-facing progress fields, kept in sync as the job advances.
    current: 0,
    code: null,
    succeeded: 0,
    failed: 0,
    errors: [],
  };
  await saveJob(job);
  startKeepAlive();
}

function countSucceeded(job) {
  return Object.values(job.done).filter((e) => e.success).length;
}
function countFailed(job) {
  return Object.values(job.done).filter((e) => !e.success).length;
}
function collectErrors(job) {
  return Object.entries(job.done)
    .filter(([, e]) => !e.success)
    .map(([code, e]) => `${code}: ${e.error}`);
}

// Download one reservation with a single retry, translating an abort into a
// clean stop rather than a burned retry.
async function downloadWithRetry(code, domain, settings) {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    try {
      return await handlePrintToPDF(code, domain, settings);
    } catch (err) {
      if (err.message === "aborted") return { success: false, error: "cancelled", aborted: true };
      if (attempt < MAX_RETRIES) {
        console.log(`[GetBnBInvoice] Retry ${attempt + 1} for ${code}: ${err.message}`);
        await sleep(TIMING.beforeRetry);
      } else {
        return { success: false, error: err.message };
      }
    }
  }
}

// The single place the job advances. Guarded so only one loop runs per worker;
// safe to call from startBatch, the keep-alive alarm, a status query, or worker
// startup — extra calls return immediately.
async function runJob() {
  if (jobRunning) return;
  jobRunning = true;
  try {
    let job = await loadJob();
    if (!job || !job.running) return;
    abortRequested = Boolean(job.aborted);

    while (job.cursor < job.codes.length) {
      // Re-read each iteration: abort may have been set by a message, or another
      // field changed, since the last write.
      job = await loadJob();
      if (!job || !job.running) return;

      if (job.aborted || abortRequested) {
        await finish(job, { cancelled: true });
        return;
      }

      const code = job.codes[job.cursor];
      const entry = job.done[code];

      // Fully processed already (billed, or a terminal download failure): skip.
      // This is what makes a resume safe — no re-download, no second charge.
      if (entry && (entry.billed === true || entry.success === false)) {
        job.cursor++;
        await saveJob(job);
        continue;
      }

      notifyPopup({ action: "progress", current: job.cursor + 1, total: job.total, code, status: "downloading" });
      job.current = job.cursor + 1;
      job.code = code;
      await saveJob(job);

      // If a prior worker downloaded this but died before billing, the files
      // exist — reuse them and retry only the billing.
      let result;
      if (entry && entry.downloaded) {
        result = { success: entry.success, files: entry.files, error: entry.error };
      } else {
        result = await downloadWithRetry(code, job.domain, job.settings);
        job.done[code] = {
          downloaded: true,
          success: result.success,
          files: result.files || [],
          error: result.error,
          billed: false,
        };
        await saveJob(job);
        // An abort surfaced from inside the download: stop the whole batch.
        if (result.aborted) {
          await finish(job, { cancelled: true });
          return;
        }
      }

      if (result.success) {
        try {
          const remaining = await useCredit(code);
          job.done[code].billed = true;
          await saveJob(job);
          notifyPopup({ action: "creditUpdate", remaining });
        } catch (creditErr) {
          if (creditErr.message === "no_credits") {
            // The file is already downloaded, so let the user keep it, but stop
            // rather than hand out the rest for free.
            job.done[code].billed = true; // do not retry this one on resume
            await saveJob(job);
            await finish(job, { outOfCredits: true });
            return;
          }
          // A hard billing failure: the user keeps the file but nobody is
          // charged. Record it, and mark billed so a resume does not loop
          // retrying it forever.
          console.warn(`[GetBnBInvoice] Credit deduction failed for ${code}: ${creditErr.message}`);
          job.creditFailures.push(`${code}: ${creditErr.message}`);
          job.done[code].billed = true;
          await saveJob(job);
        }
      }

      job.succeeded = countSucceeded(job);
      job.failed = countFailed(job);
      job.cursor++;
      await saveJob(job);

      if (job.cursor < job.codes.length) await sleep(TIMING.betweenReservations);
    }

    await finish(job, {});
  } finally {
    jobRunning = false;
  }
}

async function finish(job, { cancelled = false, outOfCredits = false } = {}) {
  job.running = false;
  job.finishedAt = Date.now();
  job.aborted = cancelled;
  job.succeeded = countSucceeded(job);
  job.failed = countFailed(job);
  job.errors = collectErrors(job);

  const summary = {
    total: job.total,
    succeeded: job.succeeded,
    failed: job.failed,
    errors: job.errors,
    creditFailures: job.creditFailures,
    cancelled,
  };
  if (outOfCredits) {
    summary.error = `Out of credits after ${job.cursor + 1} of ${job.total} reservations`;
    job.error = summary.error;
  }

  await saveJob(job);
  stopKeepAlive();
  notifyPopup({ action: "batchComplete", ...summary });

  if (job.creditFailures.length) {
    console.warn(
      `[GetBnBInvoice] ${job.creditFailures.length} of ${job.total} downloads were not billed:`,
      job.creditFailures
    );
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "batchDownload") {
    (async () => {
      const job = await loadJob();
      if (job && job.running) {
        sendResponse({ success: false, error: "A download is already running" });
        return;
      }
      abortRequested = false;
      await startBatch(message.codes, message.domain);
      // Fire and forget: progress and completion reach the popup via messages,
      // and the job survives this response.
      runJob();
      sendResponse({ success: true, started: true });
    })();
    return true;
  }
  if (message.action === "abortBatch") {
    (async () => {
      abortRequested = true;
      const job = await loadJob();
      if (job && job.running) {
        job.aborted = true;
        await saveJob(job);
      }
      sendResponse({ success: true });
    })();
    return true;
  }
  if (message.action === "batchStatus") {
    (async () => {
      const job = await loadJob();
      const active = Boolean(job && job.running);
      // Opening the popup also nudges a resume if the worker was restarted.
      if (active && !jobRunning) runJob();
      sendResponse({ running: active });
    })();
    return true;
  }
  return false;
});

// On worker startup, resume a job a torn-down instance left running.
(async () => {
  const job = await loadJob();
  if (job && job.running) {
    startKeepAlive();
    runJob();
  }
})();

// --- Single reservation download ---

async function handlePrintToPDF(code, domain, settings) {
  const resolved = settings || (await getSettings());

  // Plain /hosting/reservations/details/<code> now redirects to the new
  // /hosting/stay/<code> panel, which prints the guest profile rather than the
  // booking. legacy_hrd=true keeps the old printable detail page, which carries
  // both the payment breakdown and the VAT invoice link. Airbnb's own "Print"
  // action adds print=true as well, but that fires window.print() and blocks
  // the renderer on the dialog — printToPDF already renders with print media.
  const url = `https://${domain}/hosting/reservations/details/${code}?legacy_hrd=true`;
  console.log(`[GetBnBInvoice] Opening reservation: ${url}`);

  const tab = await chrome.tabs.create({ url, active: false });

  try {
    await waitForTabLoad(tab.id);
    await sleep(TIMING.afterDetailLoad);

    const files = [];

    if (resolved.downloadReservationDetails) {
      const receiptPdf = await capturePageAsPDF(tab.id);
      const receiptFilename = `${DOWNLOAD_FOLDER}/Reservation_${code}.pdf`;
      await downloadPDF(receiptPdf, receiptFilename);
      files.push(receiptFilename);
      console.log(`[GetBnBInvoice] Downloaded: ${receiptFilename}`);
    }

    // Find VAT invoice link(s) on the detail page
    const invoiceLinks = await findInvoiceLinks(tab.id);

    if (invoiceLinks.length === 0) {
      console.log(`[GetBnBInvoice] No VAT invoices found for ${code}`);
    }

    for (let i = 0; i < invoiceLinks.length; i++) {
      // Check between invoices: a reservation with an invoice plus a credit
      // note takes several page loads, and Cancel should not have to wait for
      // all of them.
      if (abortRequested) throw new Error("aborted");

      const invoiceUrl = invoiceLinks[i];
      console.log(`[GetBnBInvoice] Opening invoice: ${invoiceUrl}`);

      await chrome.tabs.update(tab.id, { url: invoiceUrl });
      await waitForTabLoad(tab.id);
      await sleep(TIMING.afterInvoiceLoad);

      const invoicePdf = await capturePageAsPDF(tab.id);
      const suffix = invoiceLinks.length > 1 ? `_${i + 1}` : "";
      const invoiceFilename = `${DOWNLOAD_FOLDER}/VAT_Invoice_${code}${suffix}.pdf`;
      await downloadPDF(invoicePdf, invoiceFilename);
      files.push(invoiceFilename);
      console.log(`[GetBnBInvoice] Downloaded: ${invoiceFilename}`);
    }

    await chrome.tabs.remove(tab.id);

    if (files.length === 0) {
      return { success: false, error: "No documents found for this reservation" };
    }
    return { success: true, files, invoiceCount: invoiceLinks.length };
  } catch (err) {
    console.error(`[GetBnBInvoice] Error processing ${code}:`, err);
    // Clean up
    try { await chrome.debugger.detach({ tabId: tab.id }); } catch (_) {}
    try { await chrome.tabs.remove(tab.id); } catch (_) {}
    throw err;
  }
}

// --- Helpers ---

async function capturePageAsPDF(tabId) {
  await chrome.debugger.attach({ tabId }, "1.3");
  try {
    const result = await chrome.debugger.sendCommand(
      { tabId },
      "Page.printToPDF",
      {
        printBackground: true,
        preferCSSPageSize: true,
        marginTop: 0.4,
        marginBottom: 0.4,
        marginLeft: 0.4,
        marginRight: 0.4,
      }
    );
    return result.data;
  } finally {
    // Always detach: a stranded debugger session keeps the yellow banner up and
    // blocks the next attach on this tab.
    try { await chrome.debugger.detach({ tabId }); } catch (_) {}
  }
}

async function downloadPDF(base64Data, filename) {
  const dataUrl = `data:application/pdf;base64,${base64Data}`;
  await chrome.downloads.download({ url: dataUrl, filename, saveAs: false });
}

async function findInvoiceLinks(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: async () => {
      const wait = (ms) => new Promise(r => setTimeout(r, ms));
      const collect = () =>
        Array.from(document.querySelectorAll('a[href*="/invoice/"]')).map(a => a.href);

      const upfront = collect();
      if (upfront.length) return upfront;

      // Fallback for the new /hosting/stay/<code> panel, which we land on if
      // legacy_hrd ever stops working: there the invoice link only renders once
      // the earnings panel is opened. That trigger has no stable testid and its
      // aria-label is localised, so match it by the currency amount instead.
      const candidates = Array.from(
        document.querySelectorAll('button, [role="button"]')
      ).filter(b => /\d/.test(b.textContent) && /[€$£]/.test(b.textContent));

      for (const btn of candidates) {
        btn.click();
        for (let i = 0; i < 10; i++) {
          await wait(500);
          const links = collect();
          if (links.length) return links;
        }
      }
      return collect();
    },
  });
  return results[0]?.result || [];
}

function waitForTabLoad(tabId) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(listener);
      reject(new Error(`Page load timeout after ${TIMING.pageLoadTimeout}ms`));
    }, TIMING.pageLoadTimeout);

    function listener(id, changeInfo) {
      if (id === tabId && changeInfo.status === "complete") {
        clearTimeout(timeout);
        chrome.tabs.onUpdated.removeListener(listener);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(listener);
  });
}

function notifyPopup(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// Exposed for the test suite; `module` does not exist in a service worker.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    startBatch,
    runJob,
    loadJob,
    saveJob,
    handlePrintToPDF,
    getSettings,
    TIMING,
    // Run a batch to completion and hand back the final job — the awaitable
    // path tests use in place of the fire-and-forget message handler.
    __runBatch: async (codes, domain) => {
      abortRequested = false;
      await startBatch(codes, domain);
      await runJob();
      return loadJob();
    },
    __abort: () => { abortRequested = true; },
  };
}
