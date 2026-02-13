import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 3007);
const SQUARE_TOKEN = process.env.SQUARE_TOKEN || "";
const SQUARE_VERSION = process.env.SQUARE_VERSION || "2026-01-22";
const SQUARE_BASE = "https://connect.squareup.com";

// Square booking IDs (from your Square setup)
const LOCATION_ID = process.env.LOCATION_ID || "LPMN0EJTYY6ZG";
const SERVICE_VARIATION_ID = process.env.SERVICE_VARIATION_ID || "5E2UGCJSA5HPYMVIQK4PMLT4";
const SERVICE_VARIATION_VERSION = Number(process.env.SERVICE_VARIATION_VERSION || "1770508501287");
const TEAM_MEMBERS = [
  { name: "Jared Petruzzella", id: "TMne1LwGoHglPJxE" },
  { name: "Chris Mills", id: "TMBpHZolwKd-HJou" },
];

// Search window covers full day — Square returns only slots within configured business hours
const OFFICE_START_HOUR = 0;
const OFFICE_END_HOUR = 23;

// ElevenLabs agent ID (update this after creating your Square agent)
const ELEVENLABS_AGENT_ID = "agent_5301kh1jg29jfxv91j96hxm68tn2";

const HTML_PAGE = `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Square Booking Assistant</title>
    <style>
        * { margin: 0; padding: 0; box-sizing: border-box; }
        body {
            font-family: system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
            min-height: 100vh;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
            color: #ffffff;
            padding: 2rem;
        }
        .container { text-align: center; max-width: 600px; }
        h1 { font-size: 2.5rem; font-weight: 600; margin-bottom: 1rem; }
        p { font-size: 1.125rem; color: #a0aec0; line-height: 1.6; }
        .hint {
            margin-top: 2rem;
            padding: 1rem 1.5rem;
            background: rgba(255, 255, 255, 0.1);
            border-radius: 8px;
            font-size: 0.875rem;
            color: #cbd5e0;
        }
    </style>
</head>
<body>
    <div class="container">
        <h1>Square Booking Assistant</h1>
        <p>Click the widget in the bottom-right corner to start a conversation.</p>
        <div class="hint">
            Phase 0 Test: Patient search by phone (last 4 digits or full number)
        </div>
    </div>
    <elevenlabs-convai agent-id="${ELEVENLABS_AGENT_ID}"></elevenlabs-convai>
    <script src="https://unpkg.com/@elevenlabs/convai-widget-embed" async type="text/javascript"></script>
</body>
</html>`;

function sendJson(res, status, body) {
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(JSON.stringify(body));
}

function toDigits(value) {
  return String(value || "").replace(/\D/g, "");
}

function normalizeBarberName(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function isValidPhoneQuery(value) {
  // Accept 4+ digits (last-4, partial, or full phone)
  const digits = toDigits(value);
  return digits.length >= 4;
}

async function searchCustomersByPhone(phoneQuery) {
  // Normalize to digits only
  const digits = toDigits(phoneQuery);
  
  const response = await fetch(`${SQUARE_BASE}/v2/customers/search`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      query: {
        filter: {
          phone_number: { fuzzy: digits },
        },
      },
      limit: 10,
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.errors?.[0]?.detail || "Square API error";
    return { ok: false, reason: "square_error", message };
  }

  const customers = Array.isArray(data.customers) ? data.customers : [];
  
  // Filter results: phone must end with or contain the query digits
  const matches = customers
    .filter((customer) => {
      const phoneDigits = toDigits(customer.phone_number);
      // For short queries (4-6 digits), match ending; for longer queries, match contains
      if (digits.length <= 6) {
        return phoneDigits.endsWith(digits);
      }
      return phoneDigits.includes(digits);
    })
    .map((customer) => ({
      id: customer.id,
      name: `${customer.given_name || ""} ${customer.family_name || ""}`.trim() || "Unknown",
      first_name: customer.given_name || "",
      last_name: customer.family_name || "",
      phone: customer.phone_number || "",
    }));

  if (matches.length === 0) {
    return { ok: false, reason: "not_found", attempted: phoneQuery, customers: [] };
  }

  return { ok: true, customers: matches };
}

async function createCustomer({ first_name, last_name, phone, date_of_birth, email }) {
  const customerData = {
    given_name: first_name.trim(),
    phone_number: phone.trim(),
  };

  if (last_name) customerData.family_name = String(last_name).trim();

  // Optional fields
  if (date_of_birth) customerData.birthday = date_of_birth;
  if (email) customerData.email_address = email.trim();

  const response = await fetch(`${SQUARE_BASE}/v2/customers`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(customerData),
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.errors?.[0]?.detail || "Square API error";
    return { ok: false, reason: "square_error", message };
  }

  const customer = data.customer;
  return {
    ok: true,
    customer: {
      id: customer.id,
      name: `${customer.given_name || ""} ${customer.family_name || ""}`.trim(),
      first_name: customer.given_name || "",
      last_name: customer.family_name || "",
      phone: customer.phone_number || "",
      date_of_birth: customer.birthday || null,
    },
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => {
      try {
        resolve(JSON.parse(data || "{}"));
      } catch {
        reject(new Error("Invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

async function searchAvailability(date, teamMemberId) {
  // date is YYYY-MM-DD
  // Build start/end times for the day
  // Using ISO format with timezone offset
  const startAt = `${date}T${String(OFFICE_START_HOUR).padStart(2, "0")}:00:00-05:00`;
  const endAt = `${date}T${String(OFFICE_END_HOUR).padStart(2, "0")}:00:00-05:00`;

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
          start_at_range: {
            start_at: startAt,
            end_at: endAt,
          },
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
    const message = data?.errors?.[0]?.detail || "Square API error";
    throw new Error(message);
  }

  // Extract available slots from Square response
  // Square returns: { availabilities: [{ start_at: "2026-02-10T09:00:00Z", ... }, ...] }
  const availabilities = Array.isArray(data.availabilities) ? data.availabilities : [];
  
  // Convert to HH:MM format (extract hour:minute from ISO timestamp)
  return availabilities.map((slot) => {
    const dt = new Date(slot.start_at);
    // Get hours and minutes in local time
    const hours = dt.getHours().toString().padStart(2, "0");
    const minutes = dt.getMinutes().toString().padStart(2, "0");
    return `${hours}:${minutes}`;
  });
}

async function getAvailabilityByBarber(date) {
  const byMember = [];
  const byTime = {};

  for (const member of TEAM_MEMBERS) {
    const slots = await searchAvailability(date, member.id);
    byMember.push({
      barber: member.name,
      slots,
    });

    for (const time of slots) {
      if (!byTime[time]) {
        byTime[time] = [];
      }
      byTime[time].push(member.name);
    }
  }

  return { by_member: byMember, by_time: byTime };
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
    .map((time) => {
      const minutes = timeToMinutes(time);
      return { time, minutes, distance: Math.abs(minutes - requestedMinutes) };
    })
    .filter((entry) => Number.isFinite(entry.minutes) && Number.isFinite(entry.distance))
    .sort((a, b) => a.distance - b.distance || a.minutes - b.minutes)
    .slice(0, limit)
    .map((entry) => entry.time);
}

async function checkSlotAvailability({ date, time, barber }) {
  const availability = await getAvailabilityByBarber(date);

  if (barber) {
    const member = resolveTeamMemberId(barber);
    if (!member) {
      return {
        ok: false,
        reason: "unknown_barber",
        error: `Unknown barber: ${barber}`,
      };
    }

    const barberAvailability = availability.by_member.find(
      (entry) => normalizeBarberName(entry.barber) === normalizeBarberName(member.name)
    );
    const slots = barberAvailability?.slots || [];
    if (slots.includes(time)) {
      return {
        ok: true,
        available: true,
        date,
        time,
        barber: member.name,
      };
    }

    return {
      ok: true,
      available: false,
      date,
      time,
      barber: member.name,
      suggested_times: getNearestTimes(slots, time),
    };
  }

  const barbersAtTime = availability.by_time[time] || [];
  if (barbersAtTime.length > 0) {
    return {
      ok: true,
      available: true,
      date,
      time,
      barber: barbersAtTime[0],
    };
  }

  return {
    ok: true,
    available: false,
    date,
    time,
    suggested_times: getNearestTimes(Object.keys(availability.by_time), time),
  };
}

function resolveTeamMemberId(barberName) {
  const normalized = normalizeBarberName(barberName);
  if (!normalized) return null;

  // 1) Exact full-name match (preferred)
  const exact = TEAM_MEMBERS.find((member) => normalizeBarberName(member.name) === normalized);
  if (exact) return exact;

  // 2) Fallback: unique first-name match (safe only when unambiguous)
  // Example: "Jared" -> "Jared Petruzzella" if there is exactly one Jared
  if (normalized.includes(" ")) return null;
  const firstNameMatches = TEAM_MEMBERS.filter((member) => {
    const memberFirst = normalizeBarberName(member.name).split(" ")[0];
    return memberFirst === normalized;
  });
  if (firstNameMatches.length === 1) return firstNameMatches[0];

  return null;
}

async function createBooking({ customer_id, date, time, team_member_id, barber }) {
  // Convert date (YYYY-MM-DD) and time (HH:MM) to ISO timestamp with timezone
  // Using EST timezone (-05:00)
  const startAt = `${date}T${time}:00-05:00`;

  const response = await fetch(`${SQUARE_BASE}/v2/bookings`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      booking: {
        location_id: LOCATION_ID,
        start_at: startAt,
        customer_id: customer_id,
        appointment_segments: [
          {
            team_member_id,
            service_variation_id: SERVICE_VARIATION_ID,
            service_variation_version: SERVICE_VARIATION_VERSION,
          },
        ],
      },
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.errors?.[0]?.detail || "Square API error";
    return { ok: false, reason: "square_error", message };
  }

  const booking = data.booking;
  return {
    ok: true,
    appointment: {
      id: booking.id,
      date,
      time,
      barber,
    },
  };
}

async function listCustomerBookings({ customer_id, start_date, end_date }) {
  // Build query params
  const params = new URLSearchParams();
  params.set("customer_id", customer_id);
  
  // Convert dates to RFC 3339 timestamps with timezone
  if (start_date) {
    params.set("start_at_min", `${start_date}T00:00:00-05:00`);
  }
  if (end_date) {
    params.set("start_at_max", `${end_date}T23:59:59-05:00`);
    // If looking backward (end_date set, no start_date), default to 30 days back
    // Square doesn't reliably return all past bookings without start_at_min
    if (!start_date) {
      const lookback = new Date(end_date);
      lookback.setDate(lookback.getDate() - 30);
      const defaultStart = lookback.toISOString().split("T")[0];
      params.set("start_at_min", `${defaultStart}T00:00:00-05:00`);
    }
  }

  const response = await fetch(`${SQUARE_BASE}/v2/bookings?${params.toString()}`, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.errors?.[0]?.detail || "Square API error";
    return { ok: false, reason: "square_error", message };
  }

  const bookings = Array.isArray(data.bookings) ? data.bookings : [];
  
  // Filter out cancelled bookings and transform to simple format
  const activeBookings = bookings
    .filter((b) => b.status !== "CANCELLED_BY_SELLER" && b.status !== "CANCELLED_BY_CUSTOMER")
    .map((b) => {
      const dt = new Date(b.start_at);
      const date = dt.toISOString().split("T")[0];
      const hours = dt.getHours().toString().padStart(2, "0");
      const minutes = dt.getMinutes().toString().padStart(2, "0");
      return {
        id: b.id,
        date,
        time: `${hours}:${minutes}`,
        status: b.status,
      };
    })
    // Sort by date/time
    .sort((a, b) => {
      const dtA = new Date(`${a.date}T${a.time}`);
      const dtB = new Date(`${b.date}T${b.time}`);
      return dtA - dtB;
    });

  return { ok: true, bookings: activeBookings };
}

async function cancelBooking(booking_id) {
  const response = await fetch(`${SQUARE_BASE}/v2/bookings/${booking_id}/cancel`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.errors?.[0]?.detail || "Square API error";
    return { ok: false, reason: "square_error", message };
  }

  return {
    ok: true,
    cancelled_booking: {
      id: data.booking?.id || booking_id,
    },
  };
}

async function rescheduleBooking({ booking_id, date, time }) {
  // Convert date (YYYY-MM-DD) and time (HH:MM) to ISO timestamp with timezone
  const startAt = `${date}T${time}:00-05:00`;

  const response = await fetch(`${SQUARE_BASE}/v2/bookings/${booking_id}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      booking: {
        start_at: startAt,
      },
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.errors?.[0]?.detail || "Square API error";
    return { ok: false, reason: "square_error", message };
  }

  return {
    ok: true,
    appointment: {
      id: data.booking?.id || booking_id,
      date,
      time,
    },
  };
}

function sendHtml(res, html) {
  res.writeHead(200, { "Content-Type": "text/html" });
  res.end(html);
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    // Log all API requests for debugging
    if (url.pathname.startsWith("/api/")) {
      console.log(`[${new Date().toISOString()}] ${req.method} ${url.pathname}${url.search}`);
    }

    // Serve the test page at root
    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
      return sendHtml(res, HTML_PAGE);
    }

    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { ok: true });
    }

    // Get current date (for resolving "today", "tomorrow", etc.)
    if (req.method === "GET" && url.pathname === "/api/agent/current-date") {
      const now = new Date();
      const days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
      const today = now.toISOString().split("T")[0]; // YYYY-MM-DD
      const dayOfWeek = days[now.getDay()];
      return sendJson(res, 200, { today, dayOfWeek });
    }

    // Get available slots for a day
    if (req.method === "GET" && url.pathname === "/api/agent/get-day-slots") {
      const date = (url.searchParams.get("date") || "").trim();

      // Validate date format
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendJson(res, 400, {
          ok: false,
          reason: "invalid_date",
          error: "Missing or invalid date. Use YYYY-MM-DD format.",
        });
      }

      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token" });
      }

      let result;
      try {
        result = await getAvailabilityByBarber(date);
      } catch (error) {
        return sendJson(res, 502, {
          ok: false,
          reason: "square_error",
          error: error instanceof Error ? error.message : "Square API error",
        });
      }

      return sendJson(res, 200, {
        ok: true,
        date,
        by_member: result.by_member,
        by_time: result.by_time,
      });
    }

    // Deterministic slot check for a requested date/time/barber
    if (req.method === "GET" && url.pathname === "/api/agent/check-slot") {
      const date = (url.searchParams.get("date") || "").trim();
      const time = (url.searchParams.get("time") || "").trim();
      const barber = (url.searchParams.get("barber") || "").trim();

      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendJson(res, 400, {
          ok: false,
          reason: "invalid_date",
          error: "Missing or invalid date. Use YYYY-MM-DD format.",
        });
      }

      if (!time || !/^\d{2}:\d{2}$/.test(time)) {
        return sendJson(res, 400, {
          ok: false,
          reason: "invalid_time",
          error: "Missing or invalid time. Use HH:MM format.",
        });
      }

      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token" });
      }

      let result;
      try {
        result = await checkSlotAvailability({
          date,
          time,
          barber: barber || null,
        });
      } catch (error) {
        return sendJson(res, 502, {
          ok: false,
          reason: "square_error",
          error: error instanceof Error ? error.message : "Square API error",
        });
      }

      if (!result.ok && result.reason === "unknown_barber") {
        return sendJson(res, 400, result);
      }

      return sendJson(res, 200, result);
    }

    // Get customer bookings (for cancel/reschedule flows)
    if (req.method === "GET" && url.pathname === "/api/agent/get-customer-bookings") {
      const customer_id = (url.searchParams.get("customer_id") || "").trim();
      const start_date = (url.searchParams.get("start_date") || "").trim();
      const end_date = (url.searchParams.get("end_date") || "").trim();

      if (!customer_id) {
        return sendJson(res, 400, { ok: false, reason: "missing_customer_id" });
      }

      // Validate date formats if provided
      const dateRegex = /^\d{4}-\d{2}-\d{2}$/;
      if (start_date && !dateRegex.test(start_date)) {
        return sendJson(res, 400, {
          ok: false,
          reason: "invalid_date",
          error: "Invalid start_date format. Use YYYY-MM-DD.",
        });
      }
      if (end_date && !dateRegex.test(end_date)) {
        return sendJson(res, 400, {
          ok: false,
          reason: "invalid_date",
          error: "Invalid end_date format. Use YYYY-MM-DD.",
        });
      }

      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token" });
      }

      // Only validate 31-day range if BOTH dates are provided
      if (start_date && end_date) {
        const startMs = new Date(start_date).getTime();
        const endMs = new Date(end_date).getTime();
        const daysDiff = (endMs - startMs) / (24 * 60 * 60 * 1000);
        if (daysDiff > 31) {
          return sendJson(res, 400, {
            ok: false,
            reason: "date_range_too_long",
            error: "Date range cannot exceed 31 days when both dates are specified.",
          });
        }
      }

      const result = await listCustomerBookings({
        customer_id,
        start_date: start_date || null,
        end_date: end_date || null,
      });

      if (!result.ok) {
        return sendJson(res, 502, result);
      }

      return sendJson(res, 200, {
        ok: true,
        customer_id,
        bookings: result.bookings,
      });
    }

    if (req.method === "GET" && url.pathname === "/api/agent/search-patient") {
      const query = (url.searchParams.get("query") || "").trim();

      if (!isValidPhoneQuery(query)) {
        return sendJson(res, 400, { ok: false, reason: "invalid_input", hint: "Need at least 4 digits" });
      }

      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token" });
      }

      const result = await searchCustomersByPhone(query);
      const status = result.ok ? 200 : result.reason === "not_found" ? 200 : 502;
      return sendJson(res, status, result);
    }

    // Create customer
    if (req.method === "POST" && url.pathname === "/api/agent/create-patient") {
      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token" });
      }

      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { ok: false, reason: "invalid_json" });
      }

      const { first_name, last_name, phone, date_of_birth, email } = body;

      // Validate required fields
      if (!first_name || !phone) {
        return sendJson(res, 400, {
          ok: false,
          reason: "missing_fields",
          error: "Missing required fields: first_name, phone",
        });
      }

      const result = await createCustomer({ first_name, last_name, phone, date_of_birth, email });
      const status = result.ok ? 201 : 502;
      return sendJson(res, status, result);
    }

    // Book appointment
    if (req.method === "POST" && url.pathname === "/api/agent/book-appointment") {
      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token" });
      }

      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { ok: false, reason: "invalid_json" });
      }

      const { customer_id, date, time, barber } = body;

      // Validate required fields
      if (!customer_id || !date || !time || !barber) {
        return sendJson(res, 400, {
          ok: false,
          reason: "missing_fields",
          error: "Missing required fields: customer_id, date, time, barber",
        });
      }

      // Validate date format (YYYY-MM-DD)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendJson(res, 400, {
          ok: false,
          reason: "invalid_date",
          error: "Invalid date format. Use YYYY-MM-DD.",
        });
      }

      // Validate time format (HH:MM)
      if (!/^\d{2}:\d{2}$/.test(time)) {
        return sendJson(res, 400, {
          ok: false,
          reason: "invalid_time",
          error: "Invalid time format. Use HH:MM.",
        });
      }

      const member = resolveTeamMemberId(barber);
      if (!member) {
        return sendJson(res, 400, {
          ok: false,
          reason: "unknown_barber",
          error: `Unknown barber: ${barber}`,
        });
      }

      const result = await createBooking({
        customer_id,
        date,
        time,
        team_member_id: member.id,
        barber: member.name,
      });
      const status = result.ok ? 201 : 502;
      return sendJson(res, status, result);
    }

    // Cancel booking
    if (req.method === "POST" && url.pathname === "/api/agent/cancel-booking") {
      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token" });
      }

      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { ok: false, reason: "invalid_json" });
      }

      const { booking_id } = body;

      if (!booking_id) {
        return sendJson(res, 400, { ok: false, reason: "missing_booking_id" });
      }

      const result = await cancelBooking(booking_id);
      const status = result.ok ? 200 : 502;
      return sendJson(res, status, result);
    }

    // Reschedule booking
    if (req.method === "POST" && url.pathname === "/api/agent/reschedule-booking") {
      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token" });
      }

      let body;
      try {
        body = await readBody(req);
      } catch {
        return sendJson(res, 400, { ok: false, reason: "invalid_json" });
      }

      const { booking_id, date, time } = body;

      // Validate required fields
      if (!booking_id || !date || !time) {
        return sendJson(res, 400, {
          ok: false,
          reason: "missing_fields",
          error: "Missing required fields: booking_id, date, time",
        });
      }

      // Validate date format (YYYY-MM-DD)
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendJson(res, 400, {
          ok: false,
          reason: "invalid_date",
          error: "Invalid date format. Use YYYY-MM-DD.",
        });
      }

      // Validate time format (HH:MM)
      if (!/^\d{2}:\d{2}$/.test(time)) {
        return sendJson(res, 400, {
          ok: false,
          reason: "invalid_time",
          error: "Invalid time format. Use HH:MM.",
        });
      }

      const result = await rescheduleBooking({ booking_id, date, time });
      const status = result.ok ? 200 : 502;
      return sendJson(res, status, result);
    }

    return sendJson(res, 404, { ok: false, reason: "not_found" });
  } catch (error) {
    return sendJson(res, 500, { ok: false, reason: "server_error" });
  }
});

server.listen(PORT, () => {
  console.log(`[square-bridge] listening on http://localhost:${PORT}`);
});
