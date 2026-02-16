/**
 * Minimal server for testing voice agent latency optimization.
 * Single endpoint: /api/v2/check-availability
 * 
 * Run: node server_v2.js
 * Expose: cloudflared tunnel --url http://localhost:3008
 */

import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 3008);
const SQUARE_TOKEN = process.env.SQUARE_TOKEN || "";
const SQUARE_VERSION = process.env.SQUARE_VERSION || "2026-01-22";
const SQUARE_BASE = "https://connect.squareup.com";

// Square booking IDs
const LOCATION_ID = process.env.LOCATION_ID || "LPMN0EJTYY6ZG";
const SERVICE_VARIATION_ID = process.env.SERVICE_VARIATION_ID || "5E2UGCJSA5HPYMVIQK4PMLT4";

const TEAM_MEMBERS = [
  { name: "Jared Petruzzella", id: "TMne1LwGoHglPJxE" },
  { name: "Chris Mills", id: "TMBpHZolwKd-HJou" },
];

// --- Helper Functions ---

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(body));
}

function normalizeBarberName(value) {
  return String(value || "").trim().replace(/\s+/g, " ").toLowerCase();
}

function resolveTeamMemberId(barberName) {
  const normalized = normalizeBarberName(barberName);
  if (!normalized) return null;

  // Exact match
  const exact = TEAM_MEMBERS.find((m) => normalizeBarberName(m.name) === normalized);
  if (exact) return exact;

  // First name match (if unambiguous)
  if (!normalized.includes(" ")) {
    const matches = TEAM_MEMBERS.filter((m) => {
      const firstName = normalizeBarberName(m.name).split(" ")[0];
      return firstName === normalized;
    });
    if (matches.length === 1) return matches[0];
  }

  return null;
}

function timeToMinutes(time) {
  if (!/^\d{2}:\d{2}$/.test(String(time || ""))) return NaN;
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

function getNearestTimes(availableTimes, requestedTime, limit = 3) {
  const requestedMinutes = timeToMinutes(requestedTime);
  const uniqueTimes = Array.from(new Set(availableTimes));

  return uniqueTimes
    .filter((time) => time !== requestedTime)
    .map((time) => ({
      time,
      minutes: timeToMinutes(time),
      distance: Math.abs(timeToMinutes(time) - requestedMinutes),
    }))
    .filter((e) => Number.isFinite(e.minutes) && Number.isFinite(e.distance))
    .sort((a, b) => a.distance - b.distance || a.minutes - b.minutes)
    .slice(0, limit)
    .map((e) => e.time);
}

// --- Square API Functions ---

async function searchAvailability(date, teamMemberId) {
  const startAt = `${date}T00:00:00-05:00`;
  const endAt = `${date}T23:00:00-05:00`;

  const response = await fetch(`${SQUARE_BASE}/v2/bookings/availability/search`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: {
        filter: {
          location_id: LOCATION_ID,
          start_at_range: { start_at: startAt, end_at: endAt },
          segment_filters: [
            {
              service_variation_id: SERVICE_VARIATION_ID,
              team_member_id_filter: { any: [teamMemberId] },
            },
          ],
        },
      },
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    throw new Error(data?.errors?.[0]?.detail || "Square API error");
  }

  const availabilities = Array.isArray(data.availabilities) ? data.availabilities : [];
  return availabilities.map((slot) => {
    const dt = new Date(slot.start_at);
    return `${dt.getHours().toString().padStart(2, "0")}:${dt.getMinutes().toString().padStart(2, "0")}`;
  });
}

async function getAvailabilityByBarber(date) {
  const byMember = [];
  const byTime = {};

  for (const member of TEAM_MEMBERS) {
    const slots = await searchAvailability(date, member.id);
    byMember.push({ barber: member.name, slots });

    for (const time of slots) {
      if (!byTime[time]) byTime[time] = [];
      byTime[time].push(member.name);
    }
  }

  return { by_member: byMember, by_time: byTime };
}

async function checkSlotAvailability({ date, time, barber }) {
  const availability = await getAvailabilityByBarber(date);

  // If specific barber requested
  if (barber) {
    const member = resolveTeamMemberId(barber);
    if (!member) {
      return { available: false, error: `Unknown barber: ${barber}` };
    }

    const barberAvail = availability.by_member.find(
      (e) => normalizeBarberName(e.barber) === normalizeBarberName(member.name)
    );
    const slots = barberAvail?.slots || [];

    if (slots.includes(time)) {
      return { available: true, date, time, barber: member.name };
    }

    return {
      available: false,
      date,
      time,
      barber: member.name,
      alternatives: getNearestTimes(slots, time),
    };
  }

  // Any barber
  const barbersAtTime = availability.by_time[time] || [];
  if (barbersAtTime.length > 0) {
    return { available: true, date, time, barber: barbersAtTime[0] };
  }

  return {
    available: false,
    date,
    time,
    alternatives: getNearestTimes(Object.keys(availability.by_time), time),
  };
}

// --- HTTP Server ---

const server = http.createServer(async (req, res) => {
  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }

  const url = new URL(req.url || "/", `http://${req.headers.host}`);

  // Log all API requests for debugging
  if (url.pathname.startsWith("/api/")) {
    console.log(`[${new Date().toISOString()}] ${req.method} ${url.pathname}${url.search}`);
  }

  // Health check
  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { status: "ok", version: "v2" });
  }

  // Get customer info (hardcoded for workflow testing)
  if (req.method === "GET" && url.pathname === "/api/v2/get-customer-info") {
    return sendJson(res, 200, {
      name: "John Smith",
      phone: "+15551234567",
      customer_id: "CUST_TEST_001"
    });
  }

  // Get upcoming appointments (hardcoded for workflow testing)
  if (req.method === "GET" && url.pathname === "/api/v2/get-appointments") {
    return sendJson(res, 200, {
      customer_id: "CUST_TEST_001",
      appointments: [
        { date: "2026-02-20", time: "14:00", barber: "Chris Mills", service: "Haircut" },
        { date: "2026-02-25", time: "10:00", barber: "Jared Petruzzella", service: "Haircut" }
      ]
    });
  }

  // Main endpoint: Check availability
  if (req.method === "GET" && url.pathname === "/api/v2/check-availability") {
    const date = (url.searchParams.get("date") || "").trim();
    const time = (url.searchParams.get("time") || "").trim();
    const barber = (url.searchParams.get("barber") || "").trim();

    // Validate date
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return sendJson(res, 400, { available: false, error: "Invalid date. Use YYYY-MM-DD." });
    }

    // Validate time
    if (!time || !/^\d{2}:\d{2}$/.test(time)) {
      return sendJson(res, 400, { available: false, error: "Invalid time. Use HH:MM." });
    }

    if (!SQUARE_TOKEN) {
      return sendJson(res, 500, { available: false, error: "Server configuration error." });
    }

    try {
      const result = await checkSlotAvailability({ date, time, barber: barber || null });
      return sendJson(res, 200, result);
    } catch (error) {
      console.error("Error:", error);
      return sendJson(res, 502, { available: false, error: "Could not check availability." });
    }
  }

  // 404 for everything else
  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`\n🚀 Server v2 running on http://localhost:${PORT}`);
  console.log(`\n📡 Endpoints:`);
  console.log(`   GET /api/v2/check-availability?date=YYYY-MM-DD&time=HH:MM&barber=optional`);
  console.log(`   GET /api/v2/get-customer-info`);
  console.log(`   GET /api/v2/get-appointments`);
  console.log(`\n💡 Expose with: cloudflared tunnel --url http://localhost:${PORT}\n`);
});
