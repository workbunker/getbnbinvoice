// Shared between the popup and the service worker. Loaded via a <script> tag in
// popup.html and via importScripts() in background.js, so it assigns onto the
// global rather than exporting: the worker is a classic script, not a module.
//
// Anything both sides must agree on lives here. When the popup and the worker
// each kept their own copy, a change to one silently made the interface lie
// about what the other would do.

self.GBNB = {
  API: {
    checkCredit: "https://europe-west1-getbnbinvoice.cloudfunctions.net/checkCredit",
    useCredit: "https://europe-west1-getbnbinvoice.cloudfunctions.net/useCredit",
  },

  // Upper bound on one run, so a mis-click on an unfiltered account cannot queue
  // thousands of reservations. At 6-10s each this is already ~40 minutes.
  MAX_BATCH_SIZE: 250,

  STORAGE: {
    licenseKey: "licenseKey",
    settings: "settings",
    batchState: "batchState",
  },

  DEFAULT_SETTINGS: {
    // Most people only want the VAT invoice. The booking detail page doubles
    // both the time per reservation and the number of files, so it is opt-in.
    downloadReservationDetails: false,
  },

  // Everything lands in one folder rather than loose in Downloads, so a batch of
  // 200 files stays separable from whatever else was downloaded that day.
  DOWNLOAD_FOLDER: "GetBnBInvoice",
};
