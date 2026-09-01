importScripts("config.js");

console.log("[GetBnBInvoice] Background service worker started.");

const { MAX_BATCH_SIZE, STORAGE, DEFAULT_SETTINGS, DOWNLOAD_FOLDER, API } = self.GBNB;
const BATCH_STATE_KEY = STORAGE.batchState;
const SETTINGS_KEY = STORAGE.settings;

const MAX_RETRIES = 1;

// Grouped so the test suite can collapse them. Airbnb renders the detail page
// well after the load event, hence the waits either side of the capture.
const TIMING = {
  betweenReservations: 2000,
  afterDetailLoad: 3000,
  afterInvoiceLoad: 2000,
  beforeRetry: 1000,
  pageLoadTimeout: 15000,
};

let abortRequested = false;
// Guards against a second batch being started from a reopened popup while one
// is still running: two batches would fight over tabs and the debugger.
let batchRunning = false;

async function getSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  return { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] || {}) };
}

// The popup is a transient page: it dies whenever the user clicks away, taking
// any in-memory progress with it. Mirroring progress into storage lets a
// reopened popup rejoin a batch that is still running in this worker.
async function setBatchState(patch) {
  const stored = await chrome.storage.local.get(BATCH_STATE_KEY);
  const next = { ...(stored[BATCH_STATE_KEY] || {}), ...patch };
  await chrome.storage.local.set({ [BATCH_STATE_KEY]: next });
  return next;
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

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "batchDownload") {
    if (batchRunning) {
      sendResponse({ success: false, error: "A download is already running" });
      return true;
    }
    abortRequested = false;
    batchRunning = true;
    handleBatchDownload(message.codes, message.domain)
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ success: false, error: err.message }))
      .finally(() => { batchRunning = false; });
    return true;
  }
  if (message.action === "abortBatch") {
    abortRequested = true;
    sendResponse({ success: true });
    return true;
  }
  // The popup asks this instead of trusting the stored flag: if the worker was
  // restarted mid-batch, the storage still says "running" but nothing is.
  if (message.action === "batchStatus") {
    sendResponse({ running: batchRunning });
    return true;
  }
  return false;
});

// --- Batch download ---

async function handleBatchDownload(codes, domain) {
  if (codes.length > MAX_BATCH_SIZE) {
    codes = codes.slice(0, MAX_BATCH_SIZE);
  }

  const settings = await getSettings();
  const total = codes.length;
  const results = [];
  const creditFailures = [];

  await chrome.storage.local.set({
    [BATCH_STATE_KEY]: {
      running: true,
      total,
      current: 0,
      code: null,
      succeeded: 0,
      failed: 0,
      errors: [],
    },
  });

  for (let i = 0; i < total; i++) {
    const code = codes[i];

    if (abortRequested) {
      console.log(`[GetBnBInvoice] Batch aborted at reservation ${i + 1} of ${total}`);
      notifyPopup({ action: "progress", current: i, total, code, status: "cancelled" });
      break;
    }

    notifyPopup({
      action: "progress",
      current: i + 1,
      total,
      code,
      status: "downloading",
    });
    await setBatchState({ current: i + 1, code });

    // Try with retry
    let result;
    for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
      try {
        result = await handlePrintToPDF(code, domain, settings);
        break;
      } catch (err) {
        // A cancel mid-reservation should stop now, not burn the retry redoing
        // work the user asked to abandon.
        if (err.message === "aborted") {
          result = { success: false, error: "cancelled" };
          break;
        }
        if (attempt < MAX_RETRIES) {
          console.log(`[GetBnBInvoice] Retry ${attempt + 1} for ${code}: ${err.message}`);
          await sleep(TIMING.beforeRetry);
        } else {
          result = { success: false, error: err.message };
        }
      }
    }

    // Deduct credit only after successful download
    if (result.success) {
      try {
        const remaining = await useCredit(code);
        notifyPopup({ action: "creditUpdate", remaining });
      } catch (creditErr) {
        if (creditErr.message === "no_credits") {
          // The file was already downloaded, so let the user keep it, but stop
          // here rather than handing out the rest for free.
          results.push({ code, ...result });
          const summary = {
            total: results.length,
            succeeded: results.filter((r) => r.success).length,
            failed: results.filter((r) => !r.success).length,
            errors: results.filter((r) => !r.success).map((r) => `${r.code}: ${r.error}`),
            creditFailures,
            error: `Out of credits after ${i + 1} of ${total} reservations`,
          };
          notifyPopup({ action: "batchComplete", ...summary });
          await setBatchState({ running: false, finishedAt: Date.now(), ...summary });
          // Return the same shape as the normal path: the caller should not have
          // to guess why a batch stopped early.
          return { success: true, ...summary, results };
        }
        // The download already happened, so the user keeps the file — but a
        // silent failure here means credits are consumed by nobody. Record it
        // so the run reports it instead of swallowing it.
        console.warn(`[GetBnBInvoice] Credit deduction failed for ${code}: ${creditErr.message}`);
        creditFailures.push(`${code}: ${creditErr.message}`);
      }
    }
    results.push({ code, ...result });

    await setBatchState({
      succeeded: results.filter(r => r.success).length,
      failed: results.filter(r => !r.success).length,
      creditFailures: creditFailures.length,
    });

    // Delay between reservations (except after the last one)
    if (i < total - 1) {
      await sleep(TIMING.betweenReservations);
    }
  }

  const succeeded = results.filter(r => r.success).length;
  const failed = results.filter(r => !r.success).length;
  const summary = {
    total: results.length,
    succeeded,
    failed,
    errors: results.filter(r => !r.success).map(r => `${r.code}: ${r.error}`),
    creditFailures,
    cancelled: abortRequested,
  };
  if (creditFailures.length) {
    console.warn(
      `[GetBnBInvoice] ${creditFailures.length} of ${results.length} downloads were not billed:`,
      creditFailures
    );
  }

  notifyPopup({ action: "batchComplete", ...summary });
  await setBatchState({ running: false, finishedAt: Date.now(), ...summary });

  return { success: true, ...summary, results };
}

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
    handleBatchDownload, handlePrintToPDF, getSettings, TIMING,
    __abort: () => { abortRequested = true; },
  };
}
