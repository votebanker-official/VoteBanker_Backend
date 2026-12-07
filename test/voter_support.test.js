const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const express = require("express");

const { createVoterSupportRouter } = require("../src/routes/voter_support");

const userA = {
  id: "00000000-0000-4000-8000-000000000001",
  user_metadata: { name: "Untrusted Name" },
};
const userB = {
  id: "00000000-0000-4000-8000-000000000002",
  user_metadata: { name: "Second Leader" },
};
const userWithoutName = {
  id: "00000000-0000-4000-8000-000000000003",
};
const keyA = "10000000-0000-4000-8000-000000000001";
const keyB = "10000000-0000-4000-8000-000000000002";

function fakeAdmin({ profiles = {}, insertError: configuredInsertError } = {}) {
  const bookings = [];
  let nextId = 1;

  return {
    bookings,
    client: {
      from(table) {
        let filters = {};
        let insertedRow;
        let insertError;
        const query = {
          select() {
            return query;
          },
          eq(column, value) {
            filters[column] = value;
            return query;
          },
          order() {
            return query;
          },
          limit() {
            return query;
          },
          async maybeSingle() {
            if (table === "profiles") {
              return { data: profiles[filters.id] || null, error: null };
            }
            const row = bookings.find((booking) =>
              Object.entries(filters).every(
                ([column, value]) => booking[column] === value,
              ),
            );
            return { data: row || null, error: null };
          },
          insert(row) {
            const duplicate = bookings.find(
              (booking) =>
                booking.user_id === row.user_id &&
                booking.idempotency_key === row.idempotency_key,
            );
            if (duplicate) {
              insertError = { code: "23505", message: "unique violation" };
              return query;
            }
            if (configuredInsertError) {
              insertError = configuredInsertError;
              return query;
            }
            if (
              row.service_name !== "Voter Support Assistant" ||
              row.service_price_inr !== 15000 ||
              row.booking_status !== "pending_review"
            ) {
              insertError = {
                code: "23514",
                constraint: "voter_support_bookings_service",
                message: "check constraint violation",
              };
              return query;
            }
            insertedRow = {
              id: `booking-${nextId++}`,
              ...row,
              created_at: "2026-12-02T06:30:00.000Z",
            };
            bookings.push(insertedRow);
            return query;
          },
          async single() {
            return { data: insertedRow || null, error: insertError || null };
          },
          then(resolve, reject) {
            const rows = bookings.filter((booking) =>
              Object.entries(filters).every(
                ([column, value]) => booking[column] === value,
              ),
            );
            return Promise.resolve({ data: rows, error: null }).then(
              resolve,
              reject,
            );
          },
        };
        return query;
      },
    },
  };
}

async function withServer({ users, admin }, run) {
  const app = express();
  app.use(express.json());
  app.use(
    "/api/voter-support",
    createVoterSupportRouter({
      authenticateUser: async (req) => users[req.get("Authorization")] || null,
      getAdmin: () => admin.client,
    }),
  );
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  try {
    await run(`http://127.0.0.1:${port}/api/voter-support/bookings`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function postBooking(url, token, idempotencyKey, body = {}) {
  return fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(token ? { Authorization: token } : {}),
      ...(idempotencyKey ? { "Idempotency-Key": idempotencyKey } : {}),
    },
    body: JSON.stringify(body),
  });
}

test("booking records use authenticated profiles and are idempotent per user", async () => {
  const admin = fakeAdmin({
    profiles: {
      [userA.id]: { full_name: "Asha Leader" },
      [userB.id]: { full_name: "Second Leader Profile" },
    },
  });
  const users = {
    "Bearer token-a": userA,
    "Bearer token-b": userB,
  };

  await withServer({ users, admin }, async (url) => {
    const first = await postBooking(url, "Bearer token-a", keyA, {
      user_id: userB.id,
      user_name: "Forged Name",
      service_price_inr: 1,
    });
    assert.equal(first.status, 201);
    const firstBody = await first.json();
    assert.equal(firstBody.created, true);
    assert.equal(firstBody.booking.userId, userA.id);
    assert.equal(firstBody.booking.userName, "Asha Leader");
    assert.equal(firstBody.booking.serviceName, "Voter Support Assistant");
    assert.equal(firstBody.booking.servicePriceInr, 15000);
    assert.equal(firstBody.booking.bookingStatus, "Pending Review");
    assert.equal(firstBody.booking.bookingDate, "2026-12-02T06:30:00.000Z");

    const duplicate = await postBooking(url, "Bearer token-a", keyA);
    assert.equal(duplicate.status, 200);
    const duplicateBody = await duplicate.json();
    assert.equal(duplicateBody.created, false);
    assert.equal(duplicateBody.booking.bookingId, firstBody.booking.bookingId);
    assert.equal(admin.bookings.length, 1);

    const secondBooking = await postBooking(url, "Bearer token-a", keyB);
    assert.equal(secondBooking.status, 201);
    const otherUserBooking = await postBooking(url, "Bearer token-b", keyA);
    assert.equal(otherUserBooking.status, 201);
    assert.equal(admin.bookings.length, 3);
    const otherUserBody = await otherUserBooking.json();
    assert.equal(otherUserBody.booking.userId, userB.id);
    assert.equal(otherUserBody.booking.userName, "Second Leader Profile");

    const userARecords = await fetch(url, {
      headers: { Authorization: "Bearer token-a" },
    });
    const userAList = await userARecords.json();
    assert.equal(userAList.bookings.length, 2);
    assert.ok(userAList.bookings.every((booking) => booking.userId === userA.id));

    const userBRecords = await fetch(url, {
      headers: { Authorization: "Bearer token-b" },
    });
    const userBList = await userBRecords.json();
    assert.equal(userBList.bookings.length, 1);
    assert.equal(userBList.bookings[0].userId, userB.id);
  });
});

test("booking creation rejects unauthenticated users and invalid idempotency keys", async () => {
  const admin = fakeAdmin();
  await withServer({ users: { "Bearer token-a": userA }, admin }, async (url) => {
    const unauthorized = await postBooking(url, null, keyA);
    assert.equal(unauthorized.status, 401);

    const invalidKey = await postBooking(url, "Bearer token-a", "not-a-uuid");
    assert.equal(invalidKey.status, 400);
    assert.equal((await invalidKey.json()).error, "invalid_idempotency_key");
    assert.equal(admin.bookings.length, 0);
  });
});

test("booking creation requires a profile name", async () => {
  const admin = fakeAdmin();
  await withServer(
    { users: { "Bearer token-c": userWithoutName }, admin },
    async (url) => {
      const response = await postBooking(url, "Bearer token-c", keyA);
      assert.equal(response.status, 400);
      assert.equal((await response.json()).error, "profile_details_required");
      assert.equal(admin.bookings.length, 0);
    },
  );
});

test("booking constraint failures return a clear server error", async () => {
  const admin = fakeAdmin({
    profiles: { [userA.id]: { full_name: "Asha Leader" } },
    insertError: {
      code: "23514",
      constraint: "voter_support_bookings_service",
      message: "check constraint violation",
    },
  });
  await withServer({ users: { "Bearer token-a": userA }, admin }, async (url) => {
    const response = await postBooking(url, "Bearer token-a", keyA);
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "booking_save_failed" });
    assert.equal(admin.bookings.length, 0);
  });
});

test("booking database outages return a retryable service-unavailable error", async () => {
  const admin = fakeAdmin({
    profiles: { [userA.id]: { full_name: "Asha Leader" } },
    insertError: { code: "08006", message: "connection failure" },
  });
  await withServer({ users: { "Bearer token-a": userA }, admin }, async (url) => {
    const response = await postBooking(url, "Bearer token-a", keyA);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "booking_unavailable" });
    assert.equal(admin.bookings.length, 0);
  });
});
