#!/usr/bin/env node
/**
 * Clear all bookings from today onwards
 * Usage: SQUARE_TOKEN=$SQUARE_TOKEN node scripts/clear-schedule.js [--dry-run]
 */

const SQUARE_TOKEN = process.env.SQUARE_TOKEN || "";
const SQUARE_VERSION = "2026-01-22";
const SQUARE_BASE = "https://connect.squareup.com";
const LOCATION_ID = "LPMN0EJTYY6ZG";

const DRY_RUN = process.argv.includes("--dry-run");

async function getBookingsFromToday() {
  // Get today in EST
  const now = new Date();
  const estOffset = -5 * 60;
  const estNow = new Date(now.getTime() + (estOffset - now.getTimezoneOffset()) * 60000);
  const today = estNow.toISOString().split("T")[0];

  console.log(`Fetching bookings from ${today} onwards...`);

  const params = new URLSearchParams();
  params.set("location_id", LOCATION_ID);
  params.set("start_at_min", `${today}T00:00:00-05:00`);
  params.set("limit", "200");

  const allBookings = [];
  let cursor;
  let page = 0;

  while (true) {
    if (cursor) {
      params.set("cursor", cursor);
    } else {
      params.delete("cursor");
    }

    const response = await fetch(`${SQUARE_BASE}/v2/bookings?${params.toString()}`, {
      headers: {
        Authorization: `Bearer ${SQUARE_TOKEN}`,
        "Square-Version": SQUARE_VERSION,
      },
    });

    const data = await response.json();
    if (!response.ok) {
      console.error("Error fetching bookings:", data.errors?.[0]?.detail);
      return [];
    }

    page++;
    const bookingsPage = Array.isArray(data.bookings) ? data.bookings : [];
    allBookings.push(...bookingsPage);

    cursor = data.cursor;
    if (!cursor) break;
  }

  console.log(`Fetched ${allBookings.length} bookings from ${page} page(s).`);

  // Filter out already cancelled bookings
  const bookings = allBookings.filter(
    (b) => b.status !== "CANCELLED_BY_SELLER" && b.status !== "CANCELLED_BY_CUSTOMER"
  );

  return bookings;
}

async function cancelBooking(bookingId, version) {
  const response = await fetch(`${SQUARE_BASE}/v2/bookings/${bookingId}/cancel`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ booking_version: version }),
  });

  const data = await response.json();
  return response.ok;
}

async function main() {
  if (!SQUARE_TOKEN) {
    console.error("Error: SQUARE_TOKEN not set");
    process.exit(1);
  }

  console.log(DRY_RUN ? "=== DRY RUN ===" : "=== CLEARING SCHEDULE ===");

  const bookings = await getBookingsFromToday();
  console.log(`Found ${bookings.length} active bookings\n`);

  if (bookings.length === 0) {
    console.log("Nothing to cancel.");
    return;
  }

  let cancelled = 0;
  let errors = 0;

  for (const booking of bookings) {
    const date = booking.start_at.split("T")[0];
    const time = new Date(booking.start_at).toLocaleTimeString("en-US", {
      hour: "numeric",
      minute: "2-digit",
      timeZone: "America/New_York",
    });

    if (DRY_RUN) {
      console.log(`Would cancel: ${date} ${time} (${booking.id})`);
      cancelled++;
    } else {
      const ok = await cancelBooking(booking.id, booking.version);
      if (ok) {
        console.log(`Cancelled: ${date} ${time}`);
        cancelled++;
      } else {
        console.log(`Failed: ${date} ${time}`);
        errors++;
      }
    }
  }

  console.log(`\n=== SUMMARY ===`);
  console.log(`Cancelled: ${cancelled}`);
  console.log(`Errors: ${errors}`);
}

main().catch(console.error);
