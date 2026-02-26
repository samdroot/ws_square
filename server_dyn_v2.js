/**
 * server_dyn_v2.js - Voice agent server with slim prefetch and focused checkSlot
 *
 * Key change from v1: availability is no longer sent as full time arrays.
 * The initiation webhook returns a lightweight summary (slot counts + next_available).
 * The checkSlot tool takes date+time+barber and returns a definitive yes/no
 * with nearby alternatives — the LLM never does array membership checking.
 *
 * Endpoints:
 * - POST /api/initiation      - ElevenLabs conversation initiation webhook
 * - GET  /api/check-slot       - Check specific slot availability (date+time+barber)
 * - POST /api/book-appointment - Create booking (and customer if needed)
 * - POST /api/modify-booking   - Cancel or reschedule booking
 */

import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 3008);
const SQUARE_TOKEN = process.env.SQUARE_TOKEN || "";
const SQUARE_VERSION = process.env.SQUARE_VERSION || "2026-01-22";
const SQUARE_BASE = "https://connect.squareup.com";

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY || "";
const ELEVENLABS_AGENT_ID = process.env.ELEVENLABS_AGENT_ID || "";
const ELEVENLABS_PHONE_NUMBER_ID = process.env.ELEVENLABS_PHONE_NUMBER_ID || "";
const TWILIO_PHONE_NUMBER = process.env.TWILIO_PHONE_NUMBER || "+18334021611";

const LOCATION_ID = process.env.LOCATION_ID || "LPMN0EJTYY6ZG";
const SERVICE_VARIATION_ID = process.env.SERVICE_VARIATION_ID || "5E2UGCJSA5HPYMVIQK4PMLT4";
const SERVICE_VARIATION_VERSION = Number(process.env.SERVICE_VARIATION_VERSION || "1770508501287");
const MASTER_CACHE_DAYS = 10;
const NEARBY_COUNT = 5;

const TEAM_MEMBERS = [
  { name: "Jared", fullName: "Jared Petruzzella", id: "TMne1LwGoHglPJxE" },
  { name: "Chris", fullName: "Chris Mills", id: "TMBpHZolwKd-HJou" },
];

const OFFICE_START_HOUR = 0;
const OFFICE_END_HOUR = 23;

let masterAvailabilityCache = null;

// ============================================================================
// Helper Functions
// ============================================================================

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

function getBarberName(teamMemberId) {
  const member = TEAM_MEMBERS.find((m) => m.id === teamMemberId);
  return member ? member.name : "Unknown";
}

function normalizeBarberName(value) {
  return String(value || "")
    .trim()
    .replace(/\s+/g, " ")
    .toLowerCase();
}

function resolveTeamMember(barberName) {
  const normalized = normalizeBarberName(barberName);
  if (!normalized) return null;

  const exact = TEAM_MEMBERS.find((m) => normalizeBarberName(m.name) === normalized);
  if (exact) return exact;

  const fullMatch = TEAM_MEMBERS.find((m) => normalizeBarberName(m.fullName) === normalized);
  if (fullMatch) return fullMatch;

  const firstNameMatches = TEAM_MEMBERS.filter((m) => {
    const memberFirst = normalizeBarberName(m.fullName).split(" ")[0];
    return memberFirst === normalized;
  });
  if (firstNameMatches.length === 1) return firstNameMatches[0];

  return null;
}

function timeToMinutes(time) {
  if (!/^\d{2}:\d{2}$/.test(String(time || ""))) return NaN;
  const [h, m] = time.split(":").map(Number);
  return h * 60 + m;
}

function getNextDays(numDays) {
  const days = [];
  const now = new Date();
  const estOffset = -5 * 60;
  const estNow = new Date(now.getTime() + (estOffset - now.getTimezoneOffset()) * 60000);

  for (let i = 0; i < numDays; i++) {
    const d = new Date(estNow);
    d.setDate(d.getDate() + i);
    days.push(d.toISOString().split("T")[0]);
  }
  return days;
}

function getEstTimestamp() {
  const now = new Date();
  const estOffset = -5 * 60;
  const estNow = new Date(now.getTime() + (estOffset - now.getTimezoneOffset()) * 60000);
  return estNow.toISOString().replace("Z", "-05:00");
}

function getEstTimeHHMM() {
  const ts = getEstTimestamp();
  return ts.split("T")[1].substring(0, 5);
}

/**
 * Build lightweight availability summary from master cache.
 * Contains slot counts per barber per day and earliest opening per barber.
 * No individual time arrays — the LLM never sees raw slot lists.
 */
function buildAvailabilitySummary() {
  if (!masterAvailabilityCache) return null;

  const today = getNextDays(1)[0];
  const sortedDates = Object.keys(masterAvailabilityCache.days || {}).sort();

  const day_summary = {};

  for (const date of sortedDates) {
    const dayData = masterAvailabilityCache.days[date];
    if (!dayData) continue;

    const barberCounts = {};
    let dayTotal = 0;

    for (const member of TEAM_MEMBERS) {
      const slots = dayData[member.name] || [];
      barberCounts[member.name] = slots.length;
      dayTotal += slots.length;
    }

    day_summary[date] = dayTotal === 0 ? "closed" : barberCounts;
  }

  return {
    today,
    window_start: sortedDates[0] || today,
    window_end: sortedDates[sortedDates.length - 1] || today,
    day_summary,
  };
}

/**
 * Compute nearby slots for each barber on a given day.
 * When requestedTime is provided: N closest by proximity, then sorted chronologically.
 * When requestedTime is null: first N slots chronologically (earliest on that day).
 */
function computeNearby(dayData, requestedTime) {
  const nearby = {};

  for (const member of TEAM_MEMBERS) {
    const slots = dayData[member.name] || [];
    if (slots.length === 0) {
      nearby[member.name] = [];
      continue;
    }

    if (requestedTime) {
      const reqMin = timeToMinutes(requestedTime);
      nearby[member.name] = [...slots]
        .sort((a, b) => Math.abs(timeToMinutes(a) - reqMin) - Math.abs(timeToMinutes(b) - reqMin))
        .slice(0, NEARBY_COUNT)
        .sort((a, b) => timeToMinutes(a) - timeToMinutes(b));
    } else {
      nearby[member.name] = slots.slice(0, NEARBY_COUNT);
    }
  }

  return nearby;
}

// ============================================================================
// Square API Functions
// ============================================================================

async function searchCustomersByPhone(phoneQuery) {
  let digits = toDigits(phoneQuery);
  
  if (digits.length === 11 && digits.startsWith("1")) {
    digits = digits.slice(1);
  }
  
  if (digits.length < 4) {
    return { ok: false, reason: "invalid_query", message: "Phone must have at least 4 digits" };
  }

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
  
  const matches = customers
    .filter((customer) => {
      const phoneDigits = toDigits(customer.phone_number);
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
    return { ok: false, reason: "not_found", customers: [] };
  }

  return { ok: true, customers: matches };
}

async function createCustomerForBooking({ given_name, phone_number }) {
  const response = await fetch(`${SQUARE_BASE}/v2/customers`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${SQUARE_TOKEN}`,
      "Square-Version": SQUARE_VERSION,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      given_name: String(given_name || "").trim(),
      phone_number: String(phone_number || "").trim(),
    }),
  });

  const data = await response.json();
  if (!response.ok) {
    const message = data?.errors?.[0]?.detail || "Square API error";
    return { ok: false, reason: "square_error", message };
  }

  const customer = data.customer || {};
  return {
    ok: true,
    customer: {
      id: customer.id || "",
      given_name: customer.given_name || "",
      family_name: customer.family_name || "",
      name: `${customer.given_name || ""} ${customer.family_name || ""}`.trim(),
      phone: customer.phone_number || "",
    },
  };
}

async function createBookingForCustomer({ customer_id, date, time, barber }) {
  const member = resolveTeamMember(barber);
  if (!member) {
    return { ok: false, reason: "unknown_barber", error: `Unknown barber: "${barber}"` };
  }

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
        customer_id,
        appointment_segments: [
          {
            team_member_id: member.id,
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

  return {
    ok: true,
    booking_id: data.booking?.id || "",
    customer_id,
    barber: member.name,
    date,
    time,
  };
}

async function cancelBookingById(bookingId) {
  const response = await fetch(`${SQUARE_BASE}/v2/bookings/${bookingId}/cancel`, {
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

  return { ok: true, booking_id: data.booking?.id || bookingId };
}

async function rescheduleBookingById({ booking_id, date, time, barber }) {
  const member = resolveTeamMember(barber);
  if (!member) {
    return { ok: false, reason: "unknown_barber", error: `Unknown barber: "${barber}"` };
  }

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
        appointment_segments: [
          {
            team_member_id: member.id,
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

  return { ok: true, booking_id: data.booking?.id || booking_id };
}

async function searchBarberAvailability(date, teamMemberId) {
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
          start_at_range: { start_at: startAt, end_at: endAt },
          segment_filters: [{
            service_variation_id: SERVICE_VARIATION_ID,
            team_member_id_filter: { any: [teamMemberId] },
          }],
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
    const utcDate = new Date(slot.start_at);
    const estDate = new Date(utcDate.getTime() - 5 * 60 * 60 * 1000);
    return `${estDate.getUTCHours().toString().padStart(2, "0")}:${estDate.getUTCMinutes().toString().padStart(2, "0")}`;
  });
}

async function fetchAvailabilityForDays(numDays = 5) {
  const days = getNextDays(numDays);
  const result = {
    tz: "America/New_York",
    slot_minutes: 30,
    as_of: getEstTimestamp(),
    days: {},
  };

  const dayPromises = days.map(async (date) => {
    const entries = await Promise.all(
      TEAM_MEMBERS.map(async (member) => {
        try {
          const times = await searchBarberAvailability(date, member.id);
          return [member.name, times];
        } catch (error) {
          console.error(
            `[${new Date().toISOString()}] Error fetching availability for ${member.name} on ${date}:`,
            error.message
          );
          return [member.name, []];
        }
      })
    );

    const dayData = Object.fromEntries(entries);
    return { date, dayData };
  });

  const dayResults = await Promise.all(dayPromises);
  
  for (const { date, dayData } of dayResults) {
    result.days[date] = dayData;
  }

  return result;
}

async function listCustomerBookings(customerId) {
  const now = new Date();
  const estOffset = -5 * 60;
  const estNow = new Date(now.getTime() + (estOffset - now.getTimezoneOffset()) * 60000);
  const startDate = estNow.toISOString().split("T")[0];

  const params = new URLSearchParams();
  params.set("customer_id", customerId);
  params.set("start_at_min", `${startDate}T00:00:00-05:00`);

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
  
  const activeBookings = bookings
    .filter((b) => b.status !== "CANCELLED_BY_SELLER" && b.status !== "CANCELLED_BY_CUSTOMER")
    .map((b) => {
      const utcDate = new Date(b.start_at);
      const estDate = new Date(utcDate.getTime() - 5 * 60 * 60 * 1000);
      
      const date = estDate.toISOString().split("T")[0];
      const hours = estDate.getUTCHours().toString().padStart(2, "0");
      const minutes = estDate.getUTCMinutes().toString().padStart(2, "0");
      
      const teamMemberId = b.appointment_segments?.[0]?.team_member_id;
      const barber = getBarberName(teamMemberId);
      
      return {
        id: b.id,
        date,
        time: `${hours}:${minutes}`,
        barber,
        status: b.status,
      };
    })
    .sort((a, b) => {
      const dtA = new Date(`${a.date}T${a.time}`);
      const dtB = new Date(`${b.date}T${b.time}`);
      return dtA - dtB;
    });

  return { ok: true, bookings: activeBookings };
}

// ============================================================================
// Format appointments for prompt
// ============================================================================

function formatAppointmentsList(bookings) {
  if (!bookings || bookings.length === 0) {
    return "No upcoming appointments.";
  }

  return bookings.map((apt) => {
    const [year, month, day] = apt.date.split("-").map(Number);
    const [hours, minutes] = apt.time.split(":").map(Number);
    
    const dateObj = new Date(year, month - 1, day);
    const dayName = dateObj.toLocaleDateString("en-US", { weekday: "long" });
    const monthDay = dateObj.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    
    const ampm = hours >= 12 ? "PM" : "AM";
    const hour12 = hours % 12 || 12;
    const timeStr = `${hour12}:${minutes.toString().padStart(2, "0")} ${ampm}`;
    
    return `- ID: ${apt.id} | ${dayName} ${monthDay} at ${timeStr} with ${apt.barber}`;
  }).join("\n");
}

// ============================================================================
// Request body parser
// ============================================================================

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => resolve(body));
    req.on("error", reject);
  });
}

/**
 * Ensure the master cache has data for a given date.
 * Fetches from Square if missing and appends to the cache.
 */
async function ensureDateInCache(date) {
  if (!masterAvailabilityCache) {
    console.log(`[${new Date().toISOString()}] Master cache not ready, warming ${MASTER_CACHE_DAYS}-day cache`);
    masterAvailabilityCache = await fetchAvailabilityForDays(MASTER_CACHE_DAYS);
  }

  if (!masterAvailabilityCache.days?.[date]) {
    console.log(`[${new Date().toISOString()}] Date ${date} outside master cache, fetching from Square`);
    const dayData = {};
    for (const member of TEAM_MEMBERS) {
      try {
        dayData[member.name] = await searchBarberAvailability(date, member.id);
      } catch (err) {
        console.error(`[${new Date().toISOString()}] Error fetching ${member.name} availability:`, err.message);
        dayData[member.name] = [];
      }
    }
    masterAvailabilityCache.days[date] = dayData;
  }
}

/**
 * Build the full customer context for a phone number: customer data,
 * appointments, and availability summary. Used by both the initiation
 * webhook (inbound) and the outbound call endpoint.
 */
async function buildCustomerContext(phoneNumber) {
  let customerName = "there";
  let customerPhone = phoneNumber;
  let customerId = "";
  let customerStatus = "new";
  let appointmentsList = "No upcoming appointments.";

  if (phoneNumber && SQUARE_TOKEN) {
    const customerResult = await searchCustomersByPhone(phoneNumber);
    if (customerResult.ok && customerResult.customers.length > 0) {
      const customer = customerResult.customers[0];
      customerName = customer.name;
      customerPhone = customer.phone;
      customerId = customer.id;
      customerStatus = "returning";

      const bookingsResult = await listCustomerBookings(customerId);
      if (bookingsResult.ok) {
        appointmentsList = formatAppointmentsList(bookingsResult.bookings);
      }
    }
  }

  if (!masterAvailabilityCache) {
    masterAvailabilityCache = await fetchAvailabilityForDays(MASTER_CACHE_DAYS);
  }
  const availability = buildAvailabilitySummary();

  return {
    customerName,
    customerPhone,
    customerId,
    customerStatus,
    appointmentsList,
    availability,
  };
}

// ============================================================================
// HTTP Server
// ============================================================================

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host}`);

  console.log(`[${new Date().toISOString()}] ${req.method} ${url.pathname}`);

  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }

  // ============================================================================
  // Conversation Initiation Webhook — returns slim availability summary
  // ============================================================================
  if (req.method === "POST" && url.pathname === "/api/initiation") {
    try {
      const body = await readBody(req);
      const requestData = JSON.parse(body || "{}");
      
      const callerPhone = requestData.caller_id || requestData.from_number || "";
      const isOutbound = callerPhone === TWILIO_PHONE_NUMBER;
      let customerPhone = isOutbound
        ? (requestData.called_number || "")
        : callerPhone;
      
      console.log(`[${new Date().toISOString()}] Initiation webhook - direction: ${isOutbound ? "outbound" : "inbound"}, customer: ${customerPhone}`);
      console.log(`[${new Date().toISOString()}] Request data:`, JSON.stringify(requestData));

      const ctx = await buildCustomerContext(customerPhone);
      console.log(`[${new Date().toISOString()}] Customer: ${ctx.customerName} (${ctx.customerId || "new"}), ${ctx.appointmentsList === "No upcoming appointments." ? "no appointments" : "has appointments"}`);

      const response = {
        dynamic_variables: {
          customer_name: ctx.customerName,
          customer_phone: ctx.customerPhone,
          customer_id: ctx.customerId,
          customer_status: ctx.customerStatus,
          call_direction: "inbound",
          call_purpose: "",
          call_context: "",
          appointments_list: ctx.appointmentsList,
          availability: ctx.availability ? JSON.stringify(ctx.availability, null, 2) : "Availability data unavailable.",
        },
      };

      const { availability: _, ...varsWithoutAvailability } = response.dynamic_variables;
      console.log(`[${new Date().toISOString()}] Returning dynamic variables:`, JSON.stringify(varsWithoutAvailability, null, 2));
      return sendJson(res, 200, response);

    } catch (error) {
      console.error(`[${new Date().toISOString()}] Initiation webhook error:`, error);
      return sendJson(res, 500, { error: "Failed to process initiation webhook" });
    }
  }

  // ============================================================================
  // checkSlot — date (required) + time (optional) + barber (optional)
  // With time:    returns { date, time, barber, available, nearby }
  // Without time: returns { date, time:null, barber, available, earliest, nearby }
  // ============================================================================
  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/check-slot") {
    try {
      let date, time, barber;
      if (req.method === "GET") {
        date = (url.searchParams.get("date") || "").trim();
        time = (url.searchParams.get("time") || "").trim();
        barber = (url.searchParams.get("barber") || "").trim();
      } else {
        const body = JSON.parse(await readBody(req) || "{}");
        date = String(body.date || "").trim();
        time = String(body.time || "").trim();
        barber = String(body.barber || "").trim();
      }

      console.log(`[${new Date().toISOString()}] check-slot request: date=${date} time=${time || "(any)"} barber=${barber || "(any)"}`);

      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendJson(res, 400, { error: `Invalid date format: "${date}". Use YYYY-MM-DD.` });
      }
      if (time && !/^\d{2}:\d{2}$/.test(time)) {
        return sendJson(res, 400, { error: `Invalid time format: "${time}". Use HH:MM.` });
      }
      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { error: "Server configuration error: missing SQUARE_TOKEN" });
      }

      await ensureDateInCache(date);
      const dayData = masterAvailabilityCache.days[date];
      const targetMember = barber ? resolveTeamMember(barber) : null;

      if (time) {
        // Specific time check
        let available = false;
        let resolvedBarber = barber || "any";

        if (targetMember) {
          available = (dayData[targetMember.name] || []).includes(time);
          resolvedBarber = targetMember.name;
        } else {
          for (const member of TEAM_MEMBERS) {
            if ((dayData[member.name] || []).includes(time)) {
              available = true;
              resolvedBarber = member.name;
              break;
            }
          }
        }

        const nearby = computeNearby(dayData, time);
        const result = { date, time, barber: resolvedBarber, available, nearby };
        console.log(`[${new Date().toISOString()}] check-slot response:`, JSON.stringify(result));
        return sendJson(res, 200, result);

      } else {
        // Day-level query — no specific time
        const earliest = {};
        const latest = {};
        let dayAvailable = false;

        for (const member of TEAM_MEMBERS) {
          const slots = dayData[member.name] || [];
          if (slots.length > 0) {
            earliest[member.name] = slots[0];
            latest[member.name] = slots[slots.length - 1];
            if (!targetMember || targetMember.name === member.name) {
              dayAvailable = true;
            }
          }
        }

        const resolvedBarber = targetMember ? targetMember.name : "any";
        const nearby = computeNearby(dayData, null);
        const result = { date, time: null, barber: resolvedBarber, available: dayAvailable, earliest, latest, nearby };
        console.log(`[${new Date().toISOString()}] check-slot response:`, JSON.stringify(result));
        return sendJson(res, 200, result);
      }

    } catch (error) {
      console.error(`[${new Date().toISOString()}] check-slot error:`, error);
      return sendJson(res, 500, { error: "Failed to check availability" });
    }
  }

  // ============================================================================
  // Book Appointment (creates customer when needed)
  // ============================================================================
  if (req.method === "POST" && url.pathname === "/api/book-appointment") {
    try {
      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token", error: "Server configuration error: missing SQUARE_TOKEN" });
      }

      let params;
      try {
        params = JSON.parse(await readBody(req) || "{}");
      } catch {
        return sendJson(res, 400, { ok: false, reason: "invalid_json", error: "Invalid JSON body" });
      }

      const customerIdInput = String(params.customer_id || "").trim();
      const phone = String(params.phone || "").trim();
      const givenName = String(params.given_name || "").trim();
      const date = String(params.date || "").trim();
      const time = String(params.time || "").trim();
      const barber = String(params.barber || "").trim();

      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendJson(res, 400, { ok: false, reason: "invalid_date", error: `Invalid date format: "${date}". Use YYYY-MM-DD.` });
      }

      if (!time || !/^\d{2}:\d{2}$/.test(time)) {
        return sendJson(res, 400, { ok: false, reason: "invalid_time", error: `Invalid time format: "${time}". Use HH:MM.` });
      }

      const member = resolveTeamMember(barber);
      if (!member) {
        return sendJson(res, 400, { ok: false, reason: "unknown_barber", error: `Unknown barber: "${barber}". Use Jared or Chris.` });
      }

      let customerId = customerIdInput;
      if (!customerId) {
        if (!givenName || normalizeBarberName(givenName) === "there") {
          return sendJson(res, 400, { ok: false, reason: "missing_name", error: "given_name is required for new customers" });
        }
        if (!phone) {
          return sendJson(res, 400, { ok: false, reason: "missing_phone", error: "phone is required for new customers" });
        }

        const createResult = await createCustomerForBooking({
          given_name: givenName,
          phone_number: phone,
        });
        if (!createResult.ok) {
          return sendJson(res, 502, { ok: false, reason: createResult.reason, error: createResult.message || "Failed to create customer" });
        }
        customerId = createResult.customer.id;
      }

      const bookingResult = await createBookingForCustomer({
        customer_id: customerId,
        date,
        time,
        barber: member.name,
      });
      if (!bookingResult.ok) {
        return sendJson(res, 502, { ok: false, reason: bookingResult.reason, error: bookingResult.message || bookingResult.error || "Failed to create booking" });
      }

      return sendJson(res, 201, {
        ok: true,
        booking_id: bookingResult.booking_id,
        customer_id: bookingResult.customer_id,
      });
    } catch (error) {
      console.error(`[${new Date().toISOString()}] book-appointment error:`, error);
      return sendJson(res, 500, { ok: false, reason: "server_error", error: "Failed to book appointment" });
    }
  }

  // ============================================================================
  // Modify Booking (cancel or reschedule)
  // ============================================================================
  if (req.method === "POST" && url.pathname === "/api/modify-booking") {
    try {
      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token", error: "Server configuration error: missing SQUARE_TOKEN" });
      }

      let params;
      try {
        params = JSON.parse(await readBody(req) || "{}");
      } catch {
        return sendJson(res, 400, { ok: false, reason: "invalid_json", error: "Invalid JSON body" });
      }

      const action = String(params.action || "").trim().toLowerCase();
      const bookingId = String(params.booking_id || "").trim();
      const date = String(params.date || "").trim();
      const time = String(params.time || "").trim();
      const barber = String(params.barber || "").trim();

      if (!bookingId) {
        return sendJson(res, 400, { ok: false, reason: "missing_booking_id", error: "booking_id is required" });
      }

      if (action !== "cancel" && action !== "reschedule") {
        return sendJson(res, 400, { ok: false, reason: "invalid_action", error: "action must be 'cancel' or 'reschedule'" });
      }

      if (action === "cancel") {
        const cancelResult = await cancelBookingById(bookingId);
        if (!cancelResult.ok) {
          return sendJson(res, 502, { ok: false, reason: cancelResult.reason, error: cancelResult.message || "Failed to cancel booking" });
        }
        return sendJson(res, 200, { ok: true, booking_id: cancelResult.booking_id });
      }

      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendJson(res, 400, { ok: false, reason: "invalid_date", error: `Invalid date format: "${date}". Use YYYY-MM-DD.` });
      }
      if (!time || !/^\d{2}:\d{2}$/.test(time)) {
        return sendJson(res, 400, { ok: false, reason: "invalid_time", error: `Invalid time format: "${time}". Use HH:MM.` });
      }
      if (!barber) {
        return sendJson(res, 400, { ok: false, reason: "missing_barber", error: "barber is required for reschedule" });
      }

      const rescheduleResult = await rescheduleBookingById({
        booking_id: bookingId,
        date,
        time,
        barber,
      });
      if (!rescheduleResult.ok) {
        return sendJson(res, 502, { ok: false, reason: rescheduleResult.reason, error: rescheduleResult.message || rescheduleResult.error || "Failed to reschedule booking" });
      }

      return sendJson(res, 200, { ok: true, booking_id: rescheduleResult.booking_id });
    } catch (error) {
      console.error(`[${new Date().toISOString()}] modify-booking error:`, error);
      return sendJson(res, 500, { ok: false, reason: "server_error", error: "Failed to modify booking" });
    }
  }

  // ============================================================================
  // Outbound Call — trigger an outbound call via ElevenLabs + Twilio
  // ============================================================================
  if (req.method === "POST" && url.pathname === "/api/outbound-call") {
    try {
      if (!ELEVENLABS_API_KEY || !ELEVENLABS_AGENT_ID || !ELEVENLABS_PHONE_NUMBER_ID) {
        return sendJson(res, 500, { ok: false, error: "Missing ELEVENLABS_API_KEY, ELEVENLABS_AGENT_ID, or ELEVENLABS_PHONE_NUMBER_ID" });
      }

      let params;
      try {
        params = JSON.parse(await readBody(req) || "{}");
      } catch {
        return sendJson(res, 400, { ok: false, error: "Invalid JSON body" });
      }

      const toNumber = String(params.to_number || "").trim();
      if (!toNumber) {
        return sendJson(res, 400, { ok: false, error: "to_number is required" });
      }

      const purpose = String(params.purpose || "general").trim().toLowerCase();
      const context = String(params.context || "").trim();

      console.log(`[${new Date().toISOString()}] Outbound call request: to=${toNumber} purpose=${purpose}`);

      const ctx = await buildCustomerContext(toNumber);
      console.log(`[${new Date().toISOString()}] Outbound: customer=${ctx.customerName} (${ctx.customerId || "new"})`);

      const greeting = ctx.customerName !== "there" ? ctx.customerName.split(" ")[0] : "there";
      let firstMessage;
      switch (purpose) {
        case "reminder":
          firstMessage = `Hi ${greeting}, this is District Barbers. I'm calling about your upcoming appointment.`;
          break;
        case "promo":
          firstMessage = `Hi ${greeting}, this is District Barbers. We have a special offer I wanted to share with you.`;
          break;
        default:
          firstMessage = `Hi ${greeting}, this is District Barbers calling.`;
      }

      const dynamicVars = {
        customer_name: ctx.customerName,
        customer_phone: ctx.customerPhone,
        customer_id: ctx.customerId,
        customer_status: ctx.customerStatus,
        call_direction: "outbound",
        call_purpose: purpose,
        call_context: context,
        appointments_list: ctx.appointmentsList,
        availability: ctx.availability ? JSON.stringify(ctx.availability, null, 2) : "Availability data unavailable.",
      };

      const response = await fetch("https://api.elevenlabs.io/v1/convai/twilio/outbound-call", {
        method: "POST",
        headers: {
          "xi-api-key": ELEVENLABS_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          agent_id: ELEVENLABS_AGENT_ID,
          agent_phone_number_id: ELEVENLABS_PHONE_NUMBER_ID,
          to_number: toNumber,
          conversation_initiation_client_data: {
            conversation_config_override: {
              agent: { first_message: firstMessage },
            },
            dynamic_variables: dynamicVars,
          },
        }),
      });

      const data = await response.json();
      if (!response.ok) {
        console.error(`[${new Date().toISOString()}] ElevenLabs outbound-call failed:`, JSON.stringify(data));
        return sendJson(res, 502, { ok: false, error: data.message || "ElevenLabs API error", detail: data });
      }

      console.log(`[${new Date().toISOString()}] Outbound call initiated: conversation_id=${data.conversation_id} callSid=${data.callSid} purpose=${purpose}`);
      return sendJson(res, 200, {
        ok: true,
        conversation_id: data.conversation_id || "",
        call_sid: data.callSid || "",
        purpose,
      });

    } catch (error) {
      console.error(`[${new Date().toISOString()}] outbound-call error:`, error);
      return sendJson(res, 500, { ok: false, error: "Failed to initiate outbound call" });
    }
  }

  // Health check
  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { status: "ok", timestamp: new Date().toISOString() });
  }

  sendJson(res, 404, { error: "Not found" });
});

// ============================================================================
// Start server
// ============================================================================

server.listen(PORT, async () => {
  console.log(`\n Voice Agent Server v2 running on http://localhost:${PORT}`);
  console.log(`\n Endpoints:`);
  console.log(`   POST /api/initiation       (initiation webhook — slim availability summary)`);
  console.log(`   GET  /api/check-slot        (focused slot check: date+time+barber)`);
  console.log(`   POST /api/book-appointment  (booking tool)`);
  console.log(`   POST /api/modify-booking    (modify booking tool)`);
  console.log(`   GET  /health               (health check)`);
  console.log(`   POST /api/outbound-call     (trigger outbound call)`);
  console.log(`\n Configuration:`);
  console.log(`   SQUARE_TOKEN: ${SQUARE_TOKEN ? "set" : "missing"}`);
  console.log(`   ELEVENLABS_API_KEY: ${ELEVENLABS_API_KEY ? "set" : "missing"}`);
  console.log(`   ELEVENLABS_AGENT_ID: ${ELEVENLABS_AGENT_ID ? "set" : "missing"}`);
  console.log(`   ELEVENLABS_PHONE_NUMBER_ID: ${ELEVENLABS_PHONE_NUMBER_ID ? "set" : "missing"}`);
  console.log(`   LOCATION_ID: ${LOCATION_ID}`);
  console.log(`\n checkSlot tool (v2):`);
  console.log(`   Input:  { date, time, barber? }`);
  console.log(`   Output: { date, time, barber, available, nearby }`);

  if (SQUARE_TOKEN) {
    try {
      console.log(`[${new Date().toISOString()}] Warming ${MASTER_CACHE_DAYS}-day availability cache...`);
      masterAvailabilityCache = await fetchAvailabilityForDays(MASTER_CACHE_DAYS);
      const totalSlots = Object.values(masterAvailabilityCache.days).flatMap(d => Object.values(d || {}).flat()).length;
      console.log(`[${new Date().toISOString()}] Master cache ready: ${Object.keys(masterAvailabilityCache.days).length} days, ${totalSlots} total slots`);
    } catch (error) {
      console.error(`[${new Date().toISOString()}] Failed to warm master cache:`, error.message);
    }
  }
});
