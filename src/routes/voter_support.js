const express = require("express");

const { authenticate } = require("../admin/access");
const { getSupabaseAdmin } = require("../lib/clients");

const SERVICE_NAME = "Voter Support Assistant";
const SERVICE_PRICE_INR = 15000;
const BOOKING_COLUMNS =
  "id, user_id, user_name, service_name, service_price_inr, booking_status, created_at, idempotency_key";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function firstText(...values) {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}

function toApiBooking(row) {
  return {
    bookingId: row.id,
    userId: row.user_id,
    userName: row.user_name,
    serviceName: row.service_name,
    servicePriceInr: row.service_price_inr,
    bookingDate: row.created_at,
    bookingStatus:
      row.booking_status === "pending_review"
        ? "Pending Review"
        : row.booking_status,
  };
}

function isSchemaUnavailable(error) {
  return Boolean(
    error &&
      (error.code === "42P01" ||
        error.code === "PGRST205" ||
        /does not exist|schema cache/i.test(error.message || "")),
  );
}

function isBookingConstraintError(error) {
  return Boolean(
    error &&
      ["22P02", "23502", "23503", "23514"].includes(error.code),
  );
}

function isDatabaseUnavailable(error) {
  if (!error) return false;
  const code = String(error.code || "");
  return (
    code.startsWith("08") ||
    [
      "53300",
      "57P01",
      "PGRST000",
      "PGRST001",
      "PGRST002",
      "PGRST003",
      "ECONNREFUSED",
      "ECONNRESET",
      "ETIMEDOUT",
      "ENOTFOUND",
      "UND_ERR_CONNECT_TIMEOUT",
    ].includes(code) ||
    /fetch failed|network error|connection refused|timed out/i.test(
      error.message || "",
    )
  );
}

function respondBookingError(error, res, next) {
  if (isSchemaUnavailable(error)) {
    return res.status(503).json({ error: "booking_schema_unavailable" });
  }
  if (error && error.code === "23505") {
    return res.status(409).json({ error: "booking_conflict" });
  }
  if (isBookingConstraintError(error)) {
    console.error("voter support booking constraint failure", {
      code: error.code,
      constraint: error.constraint,
    });
    return res.status(500).json({ error: "booking_save_failed" });
  }
  if (isDatabaseUnavailable(error)) {
    console.error("voter support booking database unavailable", {
      code: error.code,
    });
    return res.status(503).json({ error: "booking_unavailable" });
  }
  return next(error);
}

async function findBooking(admin, userId, idempotencyKey) {
  const { data, error } = await admin
    .from("voter_support_bookings")
    .select(BOOKING_COLUMNS)
    .eq("user_id", userId)
    .eq("idempotency_key", idempotencyKey)
    .maybeSingle();
  if (error) throw error;
  return data;
}

function createVoterSupportRouter({
  authenticateUser = authenticate,
  getAdmin = getSupabaseAdmin,
} = {}) {
  const router = express.Router();

  router.get("/bookings", async (req, res, next) => {
    try {
      const user = await authenticateUser(req);
      if (!user || !user.id) {
        return res.status(401).json({ error: "unauthorized" });
      }

      const { data, error } = await getAdmin()
        .from("voter_support_bookings")
        .select(BOOKING_COLUMNS)
        .eq("user_id", user.id)
        .order("created_at", { ascending: false })
        .limit(100);
      if (error) throw error;

      return res.json({ bookings: (data || []).map(toApiBooking) });
    } catch (error) {
      return respondBookingError(error, res, next);
    }
  });

  router.post("/bookings", async (req, res, next) => {
    try {
      const user = await authenticateUser(req);
      if (!user || !user.id) {
        return res.status(401).json({ error: "unauthorized" });
      }

      const idempotencyKey = String(req.get("Idempotency-Key") || "").trim();
      if (!UUID_RE.test(idempotencyKey)) {
        return res.status(400).json({ error: "invalid_idempotency_key" });
      }

      const admin = getAdmin();
      const existing = await findBooking(admin, user.id, idempotencyKey);
      if (existing) {
        return res.status(200).json({
          booking: toApiBooking(existing),
          created: false,
        });
      }

      const { data: profile, error: profileError } = await admin
        .from("profiles")
        .select("full_name")
        .eq("id", user.id)
        .maybeSingle();
      if (profileError) throw profileError;

      const metadata =
        user.user_metadata && typeof user.user_metadata === "object"
          ? user.user_metadata
          : {};
      const userName = firstText(
        profile && profile.full_name,
        metadata.full_name,
        metadata.fullName,
        metadata.name,
      ).slice(0, 160);
      if (!userName) {
        return res.status(400).json({ error: "profile_details_required" });
      }

      const { data: row, error: insertError } = await admin
        .from("voter_support_bookings")
        .insert({
          user_id: user.id,
          user_name: userName,
          service_name: SERVICE_NAME,
          service_price_inr: SERVICE_PRICE_INR,
          booking_status: "pending_review",
          idempotency_key: idempotencyKey,
        })
        .select(BOOKING_COLUMNS)
        .single();

      if (insertError && insertError.code === "23505") {
        const duplicate = await findBooking(admin, user.id, idempotencyKey);
        if (duplicate) {
          return res.status(200).json({
            booking: toApiBooking(duplicate),
            created: false,
          });
        }
      }
      if (insertError) throw insertError;

      return res.status(201).json({
        booking: toApiBooking(row),
        created: true,
      });
    } catch (error) {
      return respondBookingError(error, res, next);
    }
  });

  return router;
}

module.exports = {
  createVoterSupportRouter,
  toApiBooking,
  UUID_RE,
};
