// Shared with the service worker — see config.js, loaded before this script.
const { API: API_URLS, MAX_BATCH_SIZE, STORAGE, DEFAULT_SETTINGS } = window.GBNB;
const SETTINGS_KEY = STORAGE.settings;
const BATCH_STATE_KEY = STORAGE.batchState;

// Rough per-reservation cost, used only to warn before a long run: one page
// load plus one invoice, or two page loads when details are included.
const SECONDS_PER_RESERVATION = 6;
const SECONDS_PER_RESERVATION_WITH_DETAILS = 10;

// Which pages count as "the reservations list" is decided by the manifest, not
// by a second pattern kept in sync by hand: the popup must never claim to
// support a domain the extension has no permission to inject into.
function matchPatternToRegExp(pattern) {
  // A match pattern is <scheme>://<host><path>, and the wildcards mean
  // different things in each part. Escaping the whole string and turning every
  // "*" into ".*" would let a host wildcard run past the "/" and match a
  // completely different site that merely mentions ours in its query string —
  // e.g. "https://*.airbnb.pt/*" would accept
  // "https://evil.example/?next=https://www.airbnb.pt/hosting/reservations".
  const parsed = /^(\*|https?):\/\/(\*|(?:\*\.)?[^/*]+)(\/.*)$/.exec(pattern);
  if (!parsed) return /(?!)/; // unparseable pattern matches nothing
  const [, scheme, host, path] = parsed;

  const escape = (part) => part.replace(/[.+^${}()|[\]\\?]/g, "\\$&");

  const schemeRe = scheme === "*" ? "https?" : scheme;
  const hostRe =
    host === "*"
      ? "[^/]+"
      : host.startsWith("*.")
        // "*.airbnb.pt" covers airbnb.pt and its subdomains, and nothing else.
        ? `(?:[^/]+\\.)?${escape(host.slice(2))}`
        : escape(host);
  // Only in the path does "*" mean "anything at all".
  const pathRe = escape(path).replace(/\*/g, ".*");

  // Chrome matches host patterns regardless of port, so an explicit port in the
  // URL (a TLS-inspecting proxy, a local harness) must not defeat the match.
  return new RegExp(`^${schemeRe}://${hostRe}(?::\\d+)?${pathRe}$`);
}

function isReservationsPage(url) {
  if (!url) return false;
  const patterns =
    chrome.runtime.getManifest().content_scripts?.[0]?.matches || [];
  return patterns.some((pattern) => matchPatternToRegExp(pattern).test(url));
}

// How long after a batch ends we still surface its result when the popup is
// reopened. Long enough to catch someone coming back to check, short enough not
// to greet them with yesterday's run.
const RECENT_BATCH_MS = 10 * 60 * 1000;

const el = (id) => document.getElementById(id);

// Reservations currently listed in the popup — one page's worth until the user
// collects the rest.
let reservations = [];
let settings = { ...DEFAULT_SETTINGS };
let collecting = false;

// --- API ---

async function apiCall(endpoint, body) {
  const res = await fetch(API_URLS[endpoint], {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!res.ok && res.status >= 500) throw new Error("server_error");
  return res.json();
}

// --- Settings ---

async function loadSettings() {
  const stored = await chrome.storage.local.get(SETTINGS_KEY);
  settings = { ...DEFAULT_SETTINGS, ...(stored[SETTINGS_KEY] || {}) };
  return settings;
}

async function saveSettings() {
  await chrome.storage.local.set({ [SETTINGS_KEY]: settings });
}

// --- Screens ---

const SCREENS = ["loading", "intro", "no-credits", "not-on-airbnb", "reservations-area"];

function showScreen(id) {
  SCREENS.forEach((name) => {
    const node = el(name);
    if (node) node.style.display = name === id ? "block" : "none";
  });
}

function updateCreditBadge(count) {
  el("credit-count").textContent = count;
  el("credit-badge").style.display = "flex";
}

// --- License ---

function setupIntro() {
  const haveKeyBtn = el("have-key-btn");
  haveKeyBtn.addEventListener("click", () => {
    haveKeyBtn.style.display = "none";
    el("key-area").style.display = "block";
    el("key-input").focus();
  });
  el("activate-btn").addEventListener("click", handleActivateKey);
}

async function handleActivateKey() {
  const btn = el("activate-btn");
  const errorEl = el("key-error");
  const key = el("key-input").value.trim().toUpperCase();

  if (!key || !key.startsWith("GBNB-")) {
    errorEl.textContent = "Invalid key format (GBNB-XXXX-XXXX-XXXX).";
    errorEl.style.display = "block";
    return;
  }

  btn.disabled = true;
  const btnOriginal = btn.innerHTML;
  btn.textContent = "Validating...";
  errorEl.style.display = "none";

  try {
    const result = await apiCall("checkCredit", { key });
    if (result.error === "invalid_key") {
      errorEl.textContent = "Invalid license key.";
      errorEl.style.display = "block";
    } else {
      await chrome.storage.local.set({ [STORAGE.licenseKey]: key });
      location.reload();
      return;
    }
  } catch (e) {
    errorEl.textContent = "Network error. Please try again.";
    errorEl.style.display = "block";
  }

  btn.disabled = false;
  btn.innerHTML = btnOriginal;
}

// --- Talking to the page ---

// The content script is only injected on page load. If the Airbnb tab was
// already open when the extension was installed or reloaded — or the user
// navigated there within the SPA — sendMessage fails, so inject on demand.
async function askPage(message) {
  const tabId = await activeTabId();
  try {
    return await chrome.tabs.sendMessage(tabId, message);
  } catch (_) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
    return chrome.tabs.sendMessage(tabId, message);
  }
}

async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab;
}

async function activeTabId() {
  return (await activeTab()).id;
}

// --- Rendering the list ---

function renderReservations(list) {
  const container = el("reservation-list");
  container.textContent = "";

  list.forEach((r) => {
    const item = document.createElement("div");
    item.className = "reservation-item";

    const label = document.createElement("label");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = true;
    checkbox.value = r.code;
    label.appendChild(checkbox);

    // Build with textContent, never innerHTML: guest names come from Airbnb's
    // DOM and would otherwise be injected straight into the popup.
    [
      ["code", r.code],
      ["checkin", r.checkin || ""],
      ["guest", r.guest || ""],
      ["amount", r.amount || ""],
    ].forEach(([cls, value]) => {
      const span = document.createElement("span");
      span.className = cls;
      span.textContent = value;
      label.appendChild(span);
    });

    item.appendChild(label);
    container.appendChild(item);
  });

  updateDownloadButton();
}

function setStatus(text) {
  el("status").textContent = text;
}

function checkedCodes() {
  return [...el("reservation-list").querySelectorAll('input[type="checkbox"]:checked')]
    .map((cb) => cb.value);
}

function formatDuration(seconds) {
  if (seconds < 90) return `${Math.round(seconds)}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours}h${String(minutes % 60).padStart(2, "0")}`;
}

function estimateSeconds(count) {
  const per = settings.downloadReservationDetails
    ? SECONDS_PER_RESERVATION_WITH_DETAILS
    : SECONDS_PER_RESERVATION;
  return count * per;
}

function updateDownloadButton() {
  const btn = el("download-btn");
  const textEl = btn.querySelector(".btn-text");
  const count = checkedCodes().length;

  if (count === 0) {
    textEl.textContent = "Download selected";
    btn.disabled = true;
    return;
  }

  const capped = Math.min(count, MAX_BATCH_SIZE);
  const suffix = ` · ~${formatDuration(estimateSeconds(capped))}`;
  textEl.textContent =
    count > MAX_BATCH_SIZE
      ? `Download first ${MAX_BATCH_SIZE} of ${count}${suffix}`
      : `Download ${count} selected${suffix}`;
  btn.disabled = collecting;
}

// --- Collecting across pages ---

function renderPaginationBar(pagination) {
  const bar = el("pagination-bar");
  const loaded = reservations.length;

  // Everything the filter returned is already listed — no part/whole to explain.
  if (!pagination || !pagination.hasMore) {
    bar.style.display = "none";
    setStatus(`${loaded} ${loaded === 1 ? "reservation" : "reservations"}`);
    return;
  }

  // Otherwise the popup is showing one page out of several, and the two numbers
  // are meaningless unless we say which is the part and which is the whole.
  setStatus(`Showing ${loaded} of ~${pagination.estimatedTotal}`);
  el("pagination-text").textContent =
    `This is page ${pagination.currentPage} of ${pagination.lastPage}. Load the rest to select across all of them.`;
  el("collect-all-btn").textContent = `Load all ${pagination.lastPage} pages`;
  bar.style.display = "flex";
}

async function collectAllPages() {
  collecting = true;
  el("pagination-bar").style.display = "none";
  el("collect-progress").style.display = "flex";
  el("collect-progress-text").textContent = "Reading page 1...";
  updateDownloadButton();

  // Carry the user's deselections across the re-render. renderReservations
  // checks every box, so without this a run started after unchecking some rows
  // would silently re-select them all.
  const shownBefore = reservations.map((r) => r.code);
  const checkedBefore = new Set(checkedCodes());
  const deselected = new Set(shownBefore.filter((code) => !checkedBefore.has(code)));

  try {
    const result = await askPage({ action: "collectAllPages" });
    if (result?.reservations?.length) {
      reservations = result.reservations;
      renderReservations(reservations);
      applyDeselection(deselected);
    }
    if (result?.error) {
      setStatus(`Stopped after ${result.pagesRead} pages — ${result.error}`);
    } else if (result?.aborted) {
      setStatus(`Stopped at ${reservations.length} reservations (${result.pagesRead} pages read)`);
    } else {
      setStatus(`All ${reservations.length} reservations loaded`);
    }
  } catch (err) {
    setStatus("Couldn't read the other pages. Try reloading the page.");
    console.error("[GetBnBInvoice]", err);
  } finally {
    collecting = false;
    el("collect-progress").style.display = "none";
    updateDownloadButton();
  }
}

function applyDeselection(deselectedCodes) {
  if (!deselectedCodes.size) return;
  el("reservation-list")
    .querySelectorAll('input[type="checkbox"]')
    .forEach((cb) => {
      if (deselectedCodes.has(cb.value)) cb.checked = false;
    });
  updateDownloadButton();
}

// --- Batch download ---

function showBatchRunning(state) {
  el("download-btn").style.display = "none";
  el("cancel-btn").style.display = "flex";
  el("progress-area").style.display = "block";
  el("keep-going-note").style.display = "flex";

  const bar = el("progress-bar");
  bar.classList.add("animating");
  bar.classList.remove("complete");

  if (state) applyProgress(state.current, state.total, state.code);
}

function applyProgress(current, total, code) {
  const pct = total ? Math.round((current / total) * 100) : 0;
  el("progress-bar").style.width = `${pct}%`;
  el("progress").textContent = code
    ? `Processing ${code} (${current} of ${total})`
    : `Starting... (0 of ${total})`;
}

function showBatchComplete(summary) {
  const bar = el("progress-bar");
  bar.style.width = "100%";
  bar.classList.remove("animating");
  bar.classList.add("complete");
  el("keep-going-note").style.display = "none";
  el("progress-area").style.display = "block";

  const progress = el("progress");
  progress.textContent = "";

  if (summary.error) {
    progress.textContent =
      `Stopped: ${summary.error} (${summary.succeeded} of ${summary.total} completed)`;
  } else if (summary.cancelled) {
    progress.textContent = `Cancelled. ${summary.succeeded} downloaded.`;
  } else if (summary.failed > 0) {
    progress.textContent = `Done! ${summary.succeeded} succeeded, ${summary.failed} failed.`;
    const detail = document.createElement("span");
    detail.className = "error-detail";
    detail.textContent = (summary.errors || []).join(" · ");
    progress.appendChild(document.createElement("br"));
    progress.appendChild(detail);
  } else {
    progress.textContent = `Done! ${summary.succeeded} downloaded.`;
  }

  // Downloads that never got billed would otherwise pass unnoticed.
  const unbilled = summary.creditFailures?.length || 0;
  if (unbilled > 0) {
    const note = document.createElement("span");
    note.className = "error-detail";
    note.textContent = `${unbilled} download${unbilled === 1 ? "" : "s"} could not be billed — check the service worker console.`;
    progress.appendChild(document.createElement("br"));
    progress.appendChild(note);
  }

  resetButtons();
}

function resetButtons() {
  const cancelBtn = el("cancel-btn");
  cancelBtn.style.display = "none";
  cancelBtn.disabled = false;
  cancelBtn.querySelector(".btn-text").textContent = "Cancel";
  el("download-btn").style.display = "flex";
  updateDownloadButton();
}

function showCreditWarning(remaining, selected) {
  el("credit-warning-msg").textContent =
    remaining <= 0
      ? "You have no credits left. Please purchase more to continue."
      : `You have ${remaining} credits but selected ${selected} reservations. Deselect ${selected - remaining} to continue.`;
  el("credit-warning").style.display = "flex";
  updateDownloadButton();
}

async function startDownload() {
  const codes = checkedCodes().slice(0, MAX_BATCH_SIZE);
  if (codes.length === 0) return;

  el("credit-warning").style.display = "none";

  const btn = el("download-btn");
  btn.disabled = true;
  btn.querySelector(".btn-text").textContent = "Checking credits...";

  const { licenseKey } = await chrome.storage.local.get(STORAGE.licenseKey);
  if (licenseKey) {
    try {
      const credit = await apiCall("checkCredit", { key: licenseKey });
      if (credit.remaining < codes.length) {
        showCreditWarning(credit.remaining, codes.length);
        return;
      }
    } catch (_) {
      // Credit check failed — proceed; the backend checks again per download.
    }
  }

  updateDownloadButton();
  showBatchRunning({ current: 0, total: codes.length, code: null });

  let result;
  try {
    const domain = new URL((await activeTab()).url).hostname;
    result = await chrome.runtime.sendMessage({
      action: "batchDownload",
      codes,
      domain,
    });
  } catch (err) {
    // The service worker may have been asleep and failed to wake for this
    // message. Without this the promise rejects unhandled, resetButtons never
    // runs, and the popup is stuck on a 0% bar for a batch that never started.
    el("progress").textContent = "Couldn't start the download. Please try again.";
    console.error("[GetBnBInvoice] batchDownload failed to start:", err);
    resetButtons();
    return;
  }

  // The popup may have been reopened mid-batch, in which case the message above
  // resolves for whoever is listening; guard against a missing result.
  if (result && !result.success) {
    el("progress").textContent = `Error: ${result.error}`;
    resetButtons();
  }
}

// --- Message handling ---

chrome.runtime.onMessage.addListener((message) => {
  if (message.action === "collectProgress") {
    el("collect-progress-text").textContent =
      `Reading page ${message.pagesRead} of ${message.lastPage} · ${message.found} found`;
  }
  if (message.action === "progress") {
    if (message.status === "cancelled") {
      el("progress").textContent =
        `Cancelled after ${message.current} of ${message.total}`;
    } else {
      applyProgress(message.current, message.total, message.code);
    }
  }
  if (message.action === "creditUpdate") {
    updateCreditBadge(message.remaining);
  }
  if (message.action === "batchComplete") {
    showBatchComplete(message);
  }
});

// --- Page bootstrap ---

// Returns true when the reservations list is actually on screen, so the caller
// (rejoinBatch) knows whether overlaying batch progress on it makes sense.
async function renderReservationsScreen() {
  const tab = await activeTab();

  if (!isReservationsPage(tab.url)) {
    showScreen("not-on-airbnb");
    return false;
  }

  let response;
  try {
    response = await askPage({ action: "getReservations" });
  } catch (err) {
    showScreen("not-on-airbnb");
    el("not-on-airbnb").querySelector(".hint").textContent =
      "Couldn't read this page. Try reloading it, then reopen the extension.";
    console.error("[GetBnBInvoice]", err);
    return false;
  }

  reservations = response?.reservations || [];

  if (reservations.length === 0) {
    showScreen("not-on-airbnb");
    el("not-on-airbnb").querySelector(".hint").textContent =
      "No reservations found on this page.";
    return false;
  }

  showScreen("reservations-area");
  renderReservations(reservations);
  // Sets the status line too: what "40" means depends on the pagination state.
  renderPaginationBar(response?.pagination);
  return true;
}

function wireControls() {
  el("select-all-btn").addEventListener("click", () => {
    el("reservation-list")
      .querySelectorAll('input[type="checkbox"]')
      .forEach((cb) => (cb.checked = true));
    updateDownloadButton();
  });

  el("deselect-all-btn").addEventListener("click", () => {
    el("reservation-list")
      .querySelectorAll('input[type="checkbox"]')
      .forEach((cb) => (cb.checked = false));
    updateDownloadButton();
  });

  el("reservation-list").addEventListener("change", () => {
    el("credit-warning").style.display = "none";
    updateDownloadButton();
  });

  el("collect-all-btn").addEventListener("click", collectAllPages);

  el("collect-cancel-btn").addEventListener("click", async () => {
    el("collect-progress-text").textContent = "Stopping...";
    await askPage({ action: "abortCollect" });
  });

  el("details-toggle").addEventListener("change", async (e) => {
    settings.downloadReservationDetails = e.target.checked;
    await saveSettings();
    updateDownloadButton();
  });

  el("download-btn").addEventListener("click", startDownload);

  el("cancel-btn").addEventListener("click", async () => {
    const btn = el("cancel-btn");
    btn.disabled = true;
    btn.querySelector(".btn-text").textContent = "Cancelling...";
    await chrome.runtime.sendMessage({ action: "abortBatch" });
  });
}

async function init() {
  await loadSettings();
  el("details-toggle").checked = settings.downloadReservationDetails;
  wireControls();

  const { licenseKey } = await chrome.storage.local.get(STORAGE.licenseKey);
  if (!licenseKey) {
    showScreen("intro");
    setupIntro();
    return;
  }

  try {
    const result = await apiCall("checkCredit", { key: licenseKey });
    if (result.error === "invalid_key") {
      await chrome.storage.local.remove(STORAGE.licenseKey);
      showScreen("intro");
      setupIntro();
      return;
    }
    // Any other error shape (rate limited, maintenance) has no numeric
    // remaining. Treat it like a network failure — skip the badge and let the
    // per-download check catch it — rather than showing "undefined credits".
    if (typeof result.remaining !== "number") {
      throw new Error(result.error || "unexpected_credit_response");
    }
    updateCreditBadge(result.remaining);
    if (result.remaining <= 0) {
      showScreen("no-credits");
      return;
    }
  } catch (e) {
    // API error — continue; credits are checked again at download time.
    console.error("[GetBnBInvoice] Credit check failed:", e);
  }

  const onList = await renderReservationsScreen();

  await rejoinBatch(onList);
}

// Surface a one-line batch note wherever the user actually is. On the
// reservations screen the status line is visible; otherwise the not-on-airbnb
// hint is, and writing to a hidden #status would tell them nothing.
function noteBatch(onList, text) {
  if (onList) {
    setStatus(text);
  } else {
    el("not-on-airbnb").querySelector(".hint").textContent = text;
  }
}

// The popup is disposable, the download is not: a batch started earlier may
// still be running, or may have finished while the popup was closed.
async function rejoinBatch(onList) {
  const stored = await chrome.storage.local.get(BATCH_STATE_KEY);
  const batch = stored[BATCH_STATE_KEY];
  if (!batch) return;

  if (batch.running) {
    // Ask the worker rather than trusting the flag. If it was restarted
    // mid-batch — reloading the extension does exactly that — the stored flag
    // is stale and would otherwise leave the popup stuck on a frozen progress
    // bar with no way back.
    let stillRunning = false;
    try {
      const status = await chrome.runtime.sendMessage({ action: "batchStatus" });
      stillRunning = Boolean(status?.running);
    } catch (_) {
      stillRunning = false;
    }

    if (stillRunning) {
      // Only overlay the live progress bar when the reservations list is on
      // screen; flipping to an empty reservations-area from another page would
      // hide the accurate "not on Airbnb" message behind a bar with no list.
      if (onList) {
        showScreen("reservations-area");
        showBatchRunning(batch);
      } else {
        noteBatch(false, `A download is running (${batch.current || 0} of ${batch.total || 0}). Open your reservations page to watch it.`);
      }
      return;
    }

    await chrome.storage.local.set({
      [BATCH_STATE_KEY]: { ...batch, running: false, interrupted: true },
    });
    noteBatch(onList, `Last download was interrupted after ${batch.current || 0} of ${batch.total || 0}.`);
    return;
  }

  // Report a batch that finished while the popup was closed — once, and only
  // while the result is still fresh. Marking it seen stops the summary
  // reappearing over the list every time the popup is reopened.
  const age = Date.now() - (batch.finishedAt || 0);
  if (batch.finishedAt && !batch.seen && age < RECENT_BATCH_MS) {
    await chrome.storage.local.set({ [BATCH_STATE_KEY]: { ...batch, seen: true } });
    if (onList) {
      showScreen("reservations-area");
      showBatchComplete(batch);
    } else {
      noteBatch(false, `Last download finished: ${batch.succeeded || 0} downloaded.`);
    }
  }
}

init();

// Exposed for the test suite; `module` does not exist in an extension page.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    matchPatternToRegExp,
    isReservationsPage,
    formatDuration,
    // For the test suite to drive flows without a real browser.
    _test: {
      init,
      collectAllPages,
      applyDeselection,
      checkedCodes,
      renderReservations,
      updateCreditBadge,
      get reservations() { return reservations; },
      set reservations(v) { reservations = v; },
    },
  };
}
