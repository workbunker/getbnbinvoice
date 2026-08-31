// Fixtures mirroring the real structure of Airbnb's host reservations table,
// captured from a live account in August 2026. Guest names, codes and amounts
// are invented — the point is the shape, not the data.
//
// Column order on that page:
//   0 status · 1 guest (the row's only link) · 2 spacer · 3 check-in
//   4 check-out · 5 booked · 6 listing · 7 confirmation code · 8 amount
//   9 actions

function row({
  status = "Deixar uma avaliação",
  guest = "Archana Palaniappan",
  guests = "1 adulto",
  checkin = "26 de ago. de 2026",
  checkout = "30 de ago. de 2026",
  booked = "25 de ago. de 2026",
  bookedTime = "10:00 WET",
  listing = "Alfama Renovated Studio with River View",
  code = "HMSX2BSQ4X",
  amount = "286,45 €",
  action = "Rever",
} = {}) {
  return `
    <tr data-testid="host-reservations-table-row">
      <td>${status}</td>
      <td><a href="https://www.airbnb.pt/hosting/thread/123">${guest}</a><div>${guests}</div></td>
      <td>—</td>
      <td>${checkin}</td>
      <td>${checkout}</td>
      <td>${booked}<div>${bookedTime}</div></td>
      <td>${listing}</td>
      <td>${code}</td>
      <td>${amount}</td>
      <td>${action}</td>
    </tr>`;
}

// Airbnb's pager: icon-only prev/next controls bracketing numbered buttons, with
// aria-current on the active page. The labels are localised; the nav's
// aria-label is not.
function pagination({ current = 1, pages = [1, 2, 3, 4], last = null } = {}) {
  const numbers = pages
    .map(
      (n) =>
        `<button ${n === current ? 'aria-current="page"' : ""}>${n}</button>`
    )
    .join("");
  const ellipsisAndLast = last ? `<span>…</span><button>${last}</button>` : "";
  return `
    <nav aria-label="Table pagination">
      <button aria-label="Anterior" ${current === 1 ? "disabled" : ""}></button>
      ${numbers}
      ${ellipsisAndLast}
      <button aria-label="Próximo"></button>
    </nav>`;
}

function page({ rows = [row()], pager = pagination() } = {}) {
  return `<!doctype html><html><body>
    <table><tbody>${rows.join("")}</tbody></table>
    ${pager}
  </body></html>`;
}

module.exports = { row, pagination, page };
