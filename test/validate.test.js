const test = require("node:test");
const assert = require("node:assert/strict");
const { parseEmail, parseKey, parseReservationCode, clientIp, limits } = require("../functions/validate");

test("parseEmail normalises and accepts a real address", () => {
  assert.deepEqual(parseEmail("  Paulo@Bastos.IO "), { value: "paulo@bastos.io" });
});

test("parseEmail rejects missing @ and empty input", () => {
  assert.equal(parseEmail("notanemail").error, "invalid_email");
  assert.equal(parseEmail("").error, "invalid_email");
  assert.equal(parseEmail(undefined).error, "invalid_email");
});

test("parseEmail rejects an over-length address before it can bloat Firestore", () => {
  const huge = "a".repeat(limits.MAX_EMAIL) + "@x.com";
  assert.equal(parseEmail(huge).error, "invalid_email");
});

test("parseKey rejects empty as missing and over-length as invalid", () => {
  assert.equal(parseKey("").error, "missing_key");
  assert.equal(parseKey(undefined).error, "missing_key");
  assert.equal(parseKey("x".repeat(limits.MAX_KEY + 1)).error, "invalid_key");
  assert.deepEqual(parseKey(" GBNB-AAAA-BBBB-CCCC "), { value: "GBNB-AAAA-BBBB-CCCC" });
});

test("parseReservationCode allows absence but caps length", () => {
  assert.deepEqual(parseReservationCode(""), { value: null });
  assert.deepEqual(parseReservationCode("HMSX2BSQ4X"), { value: "HMSX2BSQ4X" });
  assert.equal(parseReservationCode("x".repeat(limits.MAX_RESERVATION_CODE + 1)).error, "invalid_reservation_code");
});

test("clientIp takes the client hop from X-Forwarded-For", () => {
  const req = { headers: { "x-forwarded-for": "203.0.113.7, 35.191.0.1, 130.211.0.1" }, ip: "10.0.0.1" };
  assert.equal(clientIp(req), "203.0.113.7");
});

test("clientIp falls back to req.ip, then to a constant", () => {
  assert.equal(clientIp({ headers: {}, ip: "10.0.0.1" }), "10.0.0.1");
  assert.equal(clientIp({ headers: {} }), "unknown");
});
