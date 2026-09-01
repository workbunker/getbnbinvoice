const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");

// A live-ish Airbnb reservations table: a pager whose buttons actually swap the
// rows, so collectAllPages walks real DOM the way it does in the browser. Each
// page holds `perPage` rows with distinct codes, so we can prove which pages
// were visited from the collected result.
function buildTable({ pages = 4, perPage = 3, startPage = 1, truncatePager = false } = {}) {
  const dom = new JSDOM(`<!doctype html><html><body>
    <table><tbody id="rows"></tbody></table>
    <nav aria-label="Table pagination" id="pager"></nav>
  </body></html>`);
  const doc = dom.window.document;
  let current = startPage;

  const codeFor = (page, i) => `HM${String(page).padStart(4, "0")}${String(i).padStart(4, "0")}`;

  function renderRows() {
    const tbody = doc.getElementById("rows");
    tbody.innerHTML = "";
    for (let i = 0; i < perPage; i++) {
      const tr = doc.createElement("tr");
      tr.setAttribute("data-testid", "host-reservations-table-row");
      tr.innerHTML = `<td>Concluída</td><td><a href="#">Guest ${i}</a></td><td>—</td>`
        + `<td>1 jan</td><td>2 jan</td><td>hoje</td><td>Listing</td>`
        + `<td>${codeFor(current, i)}</td><td>100,00 €</td><td>Rever</td>`;
      tbody.appendChild(tr);
    }
  }

  function renderPager() {
    const nav = doc.getElementById("pager");
    nav.innerHTML = "";
    const add = (label, { num = false, aria = null, onClick = null, disabled = false } = {}) => {
      const b = doc.createElement("button");
      b.textContent = label;
      if (aria) b.setAttribute("aria-current", aria);
      if (disabled) b.disabled = true;
      if (onClick) b.addEventListener("click", onClick);
      nav.appendChild(b);
    };

    add("", { onClick: () => goTo(current - 1), disabled: current === 1 }); // prev

    // Which numbered buttons render. When truncated, Airbnb shows 1, a gap, and
    // the last few — never the middle pages.
    let shown;
    if (!truncatePager || pages <= 6) {
      shown = Array.from({ length: pages }, (_, i) => i + 1);
    } else {
      shown = [1, pages - 2, pages - 1, pages];
    }
    for (const n of shown) {
      add(String(n), { num: true, aria: n === current ? "page" : null, onClick: () => goTo(n) });
    }

    add("", { onClick: () => goTo(current + 1), disabled: current === pages }); // next
  }

  function goTo(page) {
    if (page < 1 || page > pages || page === current) return;
    current = page;
    renderRows();
    renderPager();
  }

  renderRows();
  renderPager();
  return { dom, doc, get current() { return current; } };
}

function loadContent(doc) {
  global.document = doc;
  global.window = doc.defaultView;
  global.chrome = {
    runtime: { onMessage: { addListener() {} }, sendMessage: () => Promise.resolve() },
  };
  delete require.cache[require.resolve("../extension/content.js")];
  const api = require("../extension/content.js");
  api.PAGING.swapPoll = 1;         // collapse the deliberate waits
  api.PAGING.swapTimeout = 500;
  return api;
}

test("collects every page even when the table starts on a later page", async () => {
  // The C1 regression: starting a collection on page 2 dropped page 1 entirely
  // while the popup still claimed the total was complete.
  const table = buildTable({ pages: 4, perPage: 3, startPage: 2 });
  const content = loadContent(table.doc);

  const result = await content.collectAllPages();

  assert.equal(result.reservations.length, 12, "all 4 pages × 3 rows");
  const pagesSeen = new Set(result.reservations.map((r) => r.code.slice(2, 6)));
  assert.deepEqual([...pagesSeen].sort(), ["0001", "0002", "0003", "0004"]);
});

test("returns the table to page 1 after a full collection", async () => {
  const table = buildTable({ pages: 3, perPage: 2, startPage: 1 });
  const content = loadContent(table.doc);

  await content.collectAllPages();
  assert.equal(table.current, 1);
});

test("returns to page 1 even from a truncated pager after reaching the end", async () => {
  // The I4 regression: returnToPage looked for a mid-range page button that a
  // truncated pager ("1 … 248 249 250") never renders, stranding the user on
  // the last page. Page 1 is always rendered, so heading there always works.
  const table = buildTable({ pages: 250, perPage: 1, startPage: 1, truncatePager: true });
  const content = loadContent(table.doc);

  const result = await content.collectAllPages();
  assert.equal(result.reservations.length, 250);
  assert.equal(table.current, 1, "back on page 1, not stranded on 250");
});

test("aborting returns the table to page 1", async () => {
  // The I3 regression: the abort path returned immediately without restoring
  // the page, leaving the user wherever the walk had reached.
  const table = buildTable({ pages: 5, perPage: 2, startPage: 1 });
  const content = loadContent(table.doc);

  // Abort after the first progress notification lands.
  global.chrome.runtime.sendMessage = () => {
    content.abortCollect();
    return Promise.resolve();
  };

  const result = await content.collectAllPages();
  assert.equal(result.aborted, true);
  assert.equal(table.current, 1, "restored to page 1 despite aborting mid-walk");
});

test("a single-page result needs no paging and stays put", async () => {
  const dom = new JSDOM(`<!doctype html><html><body>
    <table><tbody>
      <tr data-testid="host-reservations-table-row">
        <td>Concluída</td><td><a href="#">G</a></td><td>—</td><td>1 jan</td><td>2 jan</td>
        <td>hoje</td><td>Listing</td><td>HMONLYPAGE1</td><td>50,00 €</td><td>Rever</td>
      </tr>
    </tbody></table>
  </body></html>`);
  const content = loadContent(dom.window.document);

  const result = await content.collectAllPages();
  assert.equal(result.reservations.length, 1);
  assert.equal(result.aborted, false);
});
