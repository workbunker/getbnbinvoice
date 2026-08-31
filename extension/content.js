console.log("[GetBnBInvoice] Extension is running on this page.");

const ROW_SELECTOR = 'tr[data-testid="host-reservations-table-row"]';
const CODE_PATTERN = /^HM[A-Z0-9]{6,}$/;

// How long to wait for a page of results to swap in after clicking through the
// pager, and how often to check. Airbnb usually takes well under a second, but
// a slow connection on a large account can take several.
const PAGE_SWAP_TIMEOUT = 20000;
const PAGE_SWAP_POLL = 250;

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
  while (waited < PAGE_SWAP_TIMEOUT) {
    await sleep(PAGE_SWAP_POLL);
    waited += PAGE_SWAP_POLL;
    const now = firstCodeOnPage();
    if (now && now !== previousFirstCode) return true;
  }
  return false;
}

async function collectAllPages() {
  collectAborted = false;

  const collected = [];
  const seen = new Set();
  const startPage = currentPage(paginationNav());
  let pagesRead = 0;

  while (true) {
    if (collectAborted) {
      return { reservations: collected, pagesRead, aborted: true };
    }

    // Skip rows already gathered — defensive, in case Airbnb repeats one across
    // a page boundary while the underlying list shifts.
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
      return {
        reservations: collected,
        pagesRead,
        error: `A página ${pagesRead + 1} demorou demasiado a carregar.`,
      };
    }
  }

  await returnToPage(startPage);
  return { reservations: collected, pagesRead, aborted: false };
}

// Put the table back where the user left it, so collecting doesn't silently
// move them to the last page of their results.
async function returnToPage(target) {
  const nav = paginationNav();
  if (!nav || currentPage(nav) === target) return;

  const button = [...nav.querySelectorAll("button")].find(
    b => parseInt(b.textContent.trim(), 10) === target
  );
  if (!button) return;

  const before = firstCodeOnPage();
  button.click();
  await waitForPageSwap(before);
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
  };
}
