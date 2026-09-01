console.log("[GetBnBInvoice] Extension is running on this page.");

const ROW_SELECTOR = 'tr[data-testid="host-reservations-table-row"]';
const CODE_PATTERN = /^HM[A-Z0-9]{6,}$/;

// How long to wait for a page of results to swap in after clicking through the
// pager, and how often to check. Airbnb usually takes well under a second, but
// a slow connection on a large account can take several. Grouped so the test
// suite can collapse the waits.
const PAGING = { swapTimeout: 20000, swapPoll: 250 };

let collectAborted = false;

function scrapeReservations() {
  const rows = document.querySelectorAll(ROW_SELECTOR);
  const reservations = [];

  rows.forEach(row => {
    const cells = row.querySelectorAll("td");
    if (cells.length < 2) return;

    // Find the confirmation code — matches HM followed by alphanumeric chars
    let code = null;
    let amount = null;
    let checkin = null;
    let guest = null;

    for (const cell of cells) {
      const text = cell.textContent.trim();
      if (CODE_PATTERN.test(text)) {
        code = text;
      } else if (text.includes("€") && /\d/.test(text)) {
        // Amount column — the symbol trails the number in most EU locales
        // ("1 234,56 €") and leads it in a few ("€1,234.56").
        amount = text;
      }
    }

    // Check-in date is in the 4th cell (index 3)
    if (cells.length > 3) {
      checkin = cells[3].textContent.trim();
    }

    // The guest cell holds the only link in the row, and its text is just the
    // name — the "N adults" line beside it is not part of the anchor.
    const guestLink = row.querySelector("a");
    if (guestLink) {
      guest = guestLink.textContent.trim();
    }

    if (code) {
      reservations.push({ code, guest, amount, checkin });
    }
  });

  return reservations;
}

// --- Pagination ---
//
// Airbnb paginates the reservations table with buttons, not links: there is no
// per-page URL to jump to, and the date filter lives in a dialog whose state
// never reaches the query string. So rather than reproducing Airbnb's filters,
// we walk whatever the current filter returned, one page at a time.

function paginationNav() {
  // This aria-label stays in English even on localised pages, but don't rely on
  // it alone: fall back to any nav that looks like a pager (numbered buttons
  // plus at least one non-numbered control).
  const byLabel = document.querySelector('nav[aria-label="Table pagination"]');
  if (byLabel) return byLabel;

  return (
    [...document.querySelectorAll("nav")].find(nav => {
      const buttons = [...nav.querySelectorAll("button")];
      const numbered = buttons.filter(b => /^\d+$/.test(b.textContent.trim()));
      return numbered.length >= 2 && buttons.length > numbered.length;
    }) || null
  );
}

// The previous/next controls are icon-only, and their aria-labels are
// translated, so identify them by position: they bracket the numbered buttons.
function nextButton(nav) {
  if (!nav) return null;
  const buttons = [...nav.querySelectorAll("button")];
  const last = buttons[buttons.length - 1];
  if (!last || /^\d+$/.test(last.textContent.trim())) return null;
  return last;
}

function pageNumbers(nav) {
  if (!nav) return [];
  return [...nav.querySelectorAll("button")]
    .map(b => parseInt(b.textContent.trim(), 10))
    .filter(n => !Number.isNaN(n));
}

function currentPage(nav) {
  if (!nav) return 1;
  const marked = [...nav.querySelectorAll("button")].find(b => {
    const current = b.getAttribute("aria-current");
    return current === "page" || current === "true";
  });
  const parsed = parseInt(marked?.textContent.trim() ?? "", 10);
  return Number.isNaN(parsed) ? 1 : parsed;
}

// What the popup shows before committing to a full collection: how many rows
// are on screen now, and how much more there is behind the pager.
function paginationInfo() {
  const nav = paginationNav();
  const numbers = pageNumbers(nav);
  const rowsHere = document.querySelectorAll(ROW_SELECTOR).length;

  if (!nav || numbers.length === 0) {
    return { rowsHere, currentPage: 1, lastPage: 1, hasMore: false, estimatedTotal: rowsHere };
  }

  const lastPage = Math.max(...numbers);
  const page = currentPage(nav);
  const next = nextButton(nav);

  return {
    rowsHere,
    currentPage: page,
    lastPage,
    hasMore: Boolean(next) && !next.disabled && page < lastPage,
    // Airbnb never states the row count, so estimate from a full page. The last
    // page is usually partial, which makes this an upper bound.
    estimatedTotal: lastPage * rowsHere,
  };
}

function firstCodeOnPage() {
  const cells = document.querySelector(ROW_SELECTOR)?.querySelectorAll("td");
  if (!cells) return null;
  for (const cell of cells) {
    const text = cell.textContent.trim();
    if (CODE_PATTERN.test(text)) return text;
  }
  return null;
}

// Resolves once the table shows a different page, so we never scrape the same
// rows twice or read a half-swapped table.
async function waitForPageSwap(previousFirstCode) {
  let waited = 0;
  while (waited < PAGING.swapTimeout) {
    await sleep(PAGING.swapPoll);
    waited += PAGING.swapPoll;
    const now = firstCodeOnPage();
    if (now && now !== previousFirstCode) return true;
  }
  return false;
}

// One collection at a time. A reopened popup can offer "Load all pages" again
// while a previous run is still walking the table; two loops sharing the same
// pager would consume each other's page-swap signals.
let collecting = false;

async function collectAllPages() {
  if (collecting) {
    return { reservations: [], pagesRead: 0, error: "Já está a recolher páginas." };
  }
  collecting = true;
  collectAborted = false;

  try {
    // Always begin at page 1, whatever page the user left the table on.
    // Otherwise the earlier pages are never read, yet the popup would report
    // the total as complete — silently dropping reservations from the front.
    if (!(await goToFirstPage())) {
      return { reservations: [], pagesRead: 0, error: "Não consegui voltar à primeira página." };
    }

    const collected = [];
    const seen = new Set();
    let pagesRead = 0;

    while (true) {
      if (collectAborted) {
        await goToFirstPage();
        return { reservations: collected, pagesRead, aborted: true };
      }

      // Skip rows already gathered — defensive, in case Airbnb repeats one
      // across a page boundary while the underlying list shifts.
      for (const reservation of scrapeReservations()) {
        if (!seen.has(reservation.code)) {
          seen.add(reservation.code);
          collected.push(reservation);
        }
      }
      pagesRead++;

      const nav = paginationNav();
      const info = paginationInfo();
      notifyPopup({
        action: "collectProgress",
        pagesRead,
        lastPage: info.lastPage,
        found: collected.length,
      });

      const next = nextButton(nav);
      if (!next || next.disabled || info.currentPage >= info.lastPage) break;

      const before = firstCodeOnPage();
      next.click();
      if (!(await waitForPageSwap(before))) {
        await goToFirstPage();
        return {
          reservations: collected,
          pagesRead,
          error: `A página ${pagesRead + 1} demorou demasiado a carregar.`,
        };
      }
    }

    await goToFirstPage();
    return { reservations: collected, pagesRead, aborted: false };
  } finally {
    collecting = false;
  }
}

// Jump the table to page 1. Airbnb always renders the "1" button, even when the
// pager is truncated to "1 … 248 249 250", so this works from any page — unlike
// looking for a mid-range page number that truncation may have hidden.
async function goToFirstPage() {
  const nav = paginationNav();
  if (!nav) return true; // single page: already there
  if (currentPage(nav) === 1) return true;

  const one = [...nav.querySelectorAll("button")].find(
    b => b.textContent.trim() === "1"
  );
  if (!one) return false;

  const before = firstCodeOnPage();
  one.click();
  return waitForPageSwap(before);
}

function notifyPopup(message) {
  chrome.runtime.sendMessage(message).catch(() => {});
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.action === "getReservations") {
    sendResponse({
      reservations: scrapeReservations(),
      pagination: paginationInfo(),
    });
    return true;
  }

  if (message.action === "collectAllPages") {
    collectAllPages()
      .then(result => sendResponse(result))
      .catch(err => sendResponse({ reservations: [], error: err.message }));
    return true;
  }

  if (message.action === "abortCollect") {
    collectAborted = true;
    sendResponse({ ok: true });
    return true;
  }

  return false;
});

// Exposed for the test suite; `module` does not exist in a content script.
if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    scrapeReservations,
    paginationInfo,
    paginationNav,
    nextButton,
    currentPage,
    pageNumbers,
    collectAllPages,
    goToFirstPage,
    // Lets a test drive the abort path without a popup message.
    abortCollect: () => { collectAborted = true; },
    PAGING,
  };
}
