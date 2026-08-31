const test = require("node:test");
const assert = require("node:assert/strict");
const { JSDOM } = require("jsdom");
const { row, pagination, page } = require("./fixtures");

// content.js runs as a content script: it reads a global `document` and
// registers a chrome.runtime listener on load. Provide both, then require it.
function loadContentScript(html) {
  const dom = new JSDOM(html);
  global.document = dom.window.document;
  global.window = dom.window;
  global.chrome = {
    runtime: {
      onMessage: { addListener() {} },
      sendMessage: () => Promise.resolve(),
    },
  };
  delete require.cache[require.resolve("../extension/content.js")];
  return require("../extension/content.js");
}

test("scrapeReservations reads every field from a row", () => {
  const { scrapeReservations } = loadContentScript(page());
  const [reservation] = scrapeReservations();

  assert.equal(reservation.code, "HMSX2BSQ4X");
  assert.equal(reservation.guest, "Archana Palaniappan");
  assert.equal(reservation.checkin, "26 de ago. de 2026");
  assert.equal(reservation.amount, "286,45 €");
});

test("amount is read when the currency symbol trails the number", () => {
  // The original bug: `startsWith("€")` missed every EU-formatted amount.
  const { scrapeReservations } = loadContentScript(
    page({ rows: [row({ amount: "1 234,56 €" })] })
  );
  assert.equal(scrapeReservations()[0].amount, "1 234,56 €");
});

test("amount is read when the currency symbol leads the number", () => {
  const { scrapeReservations } = loadContentScript(
    page({ rows: [row({ amount: "€1,234.56" })] })
  );
  assert.equal(scrapeReservations()[0].amount, "€1,234.56");
});

test("a zero amount on a cancelled booking still counts as an amount", () => {
  const { scrapeReservations } = loadContentScript(
    page({ rows: [row({ status: "Cancelada pelo viajante", amount: "0,00 €" })] })
  );
  assert.equal(scrapeReservations()[0].amount, "0,00 €");
});

test("the listing name is never mistaken for the confirmation code", () => {
  // Listing names are free text and can start with HM.
  const { scrapeReservations } = loadContentScript(
    page({ rows: [row({ listing: "HMS Victory Apartment", code: "HMQ5N4RXKR" })] })
  );
  assert.equal(scrapeReservations()[0].code, "HMQ5N4RXKR");
});

test("rows without a confirmation code are skipped", () => {
  const noCode = `
    <tr data-testid="host-reservations-table-row">
      <td>Pendente</td><td><a href="#">Someone</a></td><td>—</td><td>1 de jan.</td>
      <td>2 de jan.</td><td>hoje</td><td>Listing</td><td></td><td>10,00 €</td><td></td>
    </tr>`;
  const { scrapeReservations } = loadContentScript(
    page({ rows: [noCode, row()] })
  );
  assert.equal(scrapeReservations().length, 1);
});

test("multiple rows are all collected", () => {
  const { scrapeReservations } = loadContentScript(
    page({
      rows: [
        row({ code: "HMAAAAAAAA" }),
        row({ code: "HMBBBBBBBB" }),
        row({ code: "HMCCCCCCCC" }),
      ],
    })
  );
  assert.deepEqual(
    scrapeReservations().map((r) => r.code),
    ["HMAAAAAAAA", "HMBBBBBBBB", "HMCCCCCCCC"]
  );
});

// --- Pagination ---

test("the pager is found and its last page read", () => {
  const { paginationInfo } = loadContentScript(
    page({ pager: pagination({ current: 1, pages: [1, 2, 3, 4, 5], last: 250 }) })
  );
  const info = paginationInfo();

  assert.equal(info.lastPage, 250);
  assert.equal(info.currentPage, 1);
  assert.equal(info.hasMore, true);
});

test("next is identified by position, not by its translated label", () => {
  const englishPager = `
    <nav aria-label="Table pagination">
      <button aria-label="Previous" disabled></button>
      <button aria-current="page">1</button><button>2</button>
      <button aria-label="Next"></button>
    </nav>`;
  const { paginationNav, nextButton } = loadContentScript(
    page({ pager: englishPager })
  );
  const next = nextButton(paginationNav());

  assert.ok(next, "should find the trailing control regardless of language");
  assert.equal(next.getAttribute("aria-label"), "Next");
});

test("the pager is still found when the nav has no aria-label", () => {
  const unlabelled = `
    <nav>
      <button></button>
      <button aria-current="page">1</button><button>2</button><button>3</button>
      <button></button>
    </nav>`;
  const { paginationNav } = loadContentScript(page({ pager: unlabelled }));
  assert.ok(paginationNav(), "falls back to shape-matching the pager");
});

test("a single page of results reports nothing more to load", () => {
  const { paginationInfo } = loadContentScript(page({ pager: "" }));
  const info = paginationInfo();

  assert.equal(info.hasMore, false);
  assert.equal(info.lastPage, 1);
  assert.equal(info.estimatedTotal, 1);
});

test("the last page reports nothing more to load", () => {
  const { paginationInfo } = loadContentScript(
    page({ pager: pagination({ current: 4, pages: [1, 2, 3, 4] }) })
  );
  assert.equal(paginationInfo().hasMore, false);
});

test("the estimate multiplies rows on screen by page count", () => {
  const rows = Array.from({ length: 40 }, (_, i) =>
    row({ code: `HM${String(i).padStart(8, "0")}` })
  );
  const { paginationInfo } = loadContentScript(
    page({ rows, pager: pagination({ current: 1, pages: [1, 2, 3, 4] }) })
  );
  const info = paginationInfo();

  assert.equal(info.rowsHere, 40);
  assert.equal(info.estimatedTotal, 160);
});

test("current page comes from aria-current", () => {
  const { paginationNav, currentPage } = loadContentScript(
    page({ pager: pagination({ current: 3, pages: [1, 2, 3, 4] }) })
  );
  assert.equal(currentPage(paginationNav()), 3);
});
