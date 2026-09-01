// Pure request-shaping helpers, kept free of firebase-admin so they can be unit
// tested without the emulator. index.js owns everything that touches Firestore.

// RFC 5321 caps a mailbox at 254 chars; anything longer is malformed and only
// serves to bloat a Firestore document toward its 1 MiB limit.
const MAX_EMAIL = 254;
// Confirmation codes are short ("HMSX2BSQ4X"); this is generous headroom.
const MAX_RESERVATION_CODE = 64;
// GBNB-XXXX-XXXX-XXXX is 19 chars; cap well above that but bounded.
const MAX_KEY = 32;

function parseEmail(raw) {
  const email = (raw || "").toString().toLowerCase().trim();
  if (!email || !email.includes("@")) return { error: "invalid_email" };
  if (email.length > MAX_EMAIL) return { error: "invalid_email" };
  return { value: email };
}

function parseKey(raw) {
  const key = (raw || "").toString().trim();
  if (!key) return { error: "missing_key" };
  if (key.length > MAX_KEY) return { error: "invalid_key" };
  return { value: key };
}

function parseReservationCode(raw) {
  const code = (raw || "").toString().trim();
  // Optional field — absence is fine; over-length is not.
  if (code.length > MAX_RESERVATION_CODE) return { error: "invalid_reservation_code" };
  return { value: code || null };
}

// Behind Cloud Run, req.ip is the proxy hop unless Express "trust proxy" is set.
// X-Forwarded-For is "client, proxy1, proxy2, ..."; the leftmost entry is the
// client as the Google Front End saw it. It is client-supplied and therefore
// spoofable, so the per-IP cap this feeds is a soft speed bump, not a hard
// guarantee — the real protections are the atomic create and not leaking keys.
function clientIp(req) {
  const xff = (req.headers?.["x-forwarded-for"] || "")
    .toString()
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return xff[0] || req.ip || "unknown";
}

module.exports = {
  parseEmail,
  parseKey,
  parseReservationCode,
  clientIp,
  limits: { MAX_EMAIL, MAX_RESERVATION_CODE, MAX_KEY },
};
