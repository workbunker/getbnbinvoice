const { onRequest } = require("firebase-functions/v2/https");
const { initializeApp } = require("firebase-admin/app");
const { getFirestore, FieldValue } = require("firebase-admin/firestore");
const { parseEmail, parseKey, parseReservationCode, clientIp } = require("./validate");

initializeApp();
const db = getFirestore();
const COLLECTION = "licenses";
const FREE_CREDITS = 15;
const MAX_REGISTRATIONS_PER_IP = 3;

function generateKey() {
  const chars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const group = () =>
    Array.from({ length: 4 }, () =>
      chars[Math.floor(Math.random() * chars.length)]
    ).join("");
  return `GBNB-${group()}-${group()}-${group()}`;
}

function json(res, status, body) {
  res.status(status).json(body);
}

// POST /register — { email } → { success, key, credits }
exports.register = onRequest(
  { region: "europe-west1", cors: true },
  async (req, res) => {
    if (req.method !== "POST")
      return json(res, 405, { error: "method_not_allowed" });

    const email = parseEmail(req.body.email);
    if (email.error) return json(res, 400, { error: email.error });

    const ip = clientIp(req);
    const oneDayAgoMs = Date.now() - 24 * 60 * 60 * 1000;

    // Everything in one transaction so two concurrent requests for the same
    // email cannot both create a license (30 free credits instead of 15). All
    // reads happen before the write, as Firestore transactions require.
    let created;
    try {
      created = await db.runTransaction(async (t) => {
        const existing = await t.get(
          db.collection(COLLECTION).where("email", "==", email.value).limit(1)
        );
        if (!existing.empty) return { alreadyRegistered: true };

        // Per-IP throttle, but only when we are actually about to create — an
        // already-registered email never reaches here. Query by ip equality
        // alone (a single-field index Firestore maintains automatically) and
        // filter the 24h window in code, so no composite index is needed. The
        // cap is best-effort: the IP is client-supplied and spoofable (see
        // clientIp), so this only slows casual farming.
        const fromIp = await t.get(db.collection(COLLECTION).where("ip", "==", ip));
        const recent = fromIp.docs.filter((d) => {
          const ts = d.get("created_at");
          return ts && typeof ts.toMillis === "function" && ts.toMillis() >= oneDayAgoMs;
        });
        if (recent.length >= MAX_REGISTRATIONS_PER_IP) return { rateLimited: true };

        const key = generateKey();
        const ref = db.collection(COLLECTION).doc();
        t.create(ref, {
          key,
          email: email.value,
          ip,
          credits_remaining: FREE_CREDITS,
          credits_total: FREE_CREDITS,
          created_at: FieldValue.serverTimestamp(),
          last_used_at: null,
        });
        // The key is returned only to the caller that just created it — never
        // to a lookup of a pre-existing email (see the 409 below), which would
        // let anyone with a list of emails harvest other people's keys.
        return { key };
      });
    } catch (e) {
      console.error("[register] transaction failed:", e);
      return json(res, 503, { error: "please_retry" });
    }

    if (created.alreadyRegistered) {
      return json(res, 409, {
        error: "already_registered",
        message: "A key was already sent to this email",
      });
    }
    if (created.rateLimited) {
      return json(res, 429, { error: "too_many_registrations" });
    }

    return json(res, 200, { success: true, key: created.key, credits: FREE_CREDITS });
  }
);

// POST /checkCredit — { key } → { remaining, total }
exports.checkCredit = onRequest(
  { region: "europe-west1", cors: true },
  async (req, res) => {
    if (req.method !== "POST")
      return json(res, 405, { error: "method_not_allowed" });

    const key = parseKey(req.body.key);
    if (key.error) return json(res, key.error === "missing_key" ? 400 : 404, { error: key.error });

    const snap = await db
      .collection(COLLECTION)
      .where("key", "==", key.value)
      .limit(1)
      .get();
    if (snap.empty) return json(res, 404, { error: "invalid_key" });

    const data = snap.docs[0].data();
    json(res, 200, {
      remaining: data.credits_remaining,
      total: data.credits_total,
    });
  }
);

// POST /useCredit — { key, reservation_code? } → { remaining }
exports.useCredit = onRequest(
  { region: "europe-west1", cors: true },
  async (req, res) => {
    if (req.method !== "POST")
      return json(res, 405, { error: "method_not_allowed" });

    const key = parseKey(req.body.key);
    if (key.error) return json(res, key.error === "missing_key" ? 400 : 404, { error: key.error });

    const reservationCode = parseReservationCode(req.body.reservation_code);
    if (reservationCode.error) return json(res, 400, { error: reservationCode.error });

    const snap = await db
      .collection(COLLECTION)
      .where("key", "==", key.value)
      .limit(1)
      .get();
    if (snap.empty) return json(res, 404, { error: "invalid_key" });

    const docRef = snap.docs[0].ref;

    try {
      const remaining = await db.runTransaction(async (t) => {
        const doc = await t.get(docRef);
        const credits = doc.data().credits_remaining;
        if (credits <= 0) throw new Error("no_credits");
        t.update(docRef, {
          credits_remaining: credits - 1,
          last_used_at: FieldValue.serverTimestamp(),
        });
        return credits - 1;
      });

      // Log usage for audit trail
      await docRef.collection("usage").add({
        reservation_code: reservationCode.value,
        credits_after: remaining,
        used_at: FieldValue.serverTimestamp(),
      });

      json(res, 200, { remaining });
    } catch (e) {
      if (e.message === "no_credits")
        return json(res, 402, { error: "no_credits", remaining: 0 });
      console.error("[useCredit] transaction failed:", e);
      return json(res, 500, { error: "internal" });
    }
  }
);
