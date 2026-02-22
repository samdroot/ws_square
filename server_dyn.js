/**
 * server_dyn.js - Voice agent server with dynamic variables and tools
 * 
 * Endpoints:
 * - POST /api/initiation  - ElevenLabs conversation initiation webhook
 * - GET  /api/check-slot  - Check/fetch appointment availability
 * - POST /api/book-appointment - Create booking (and customer if needed)
 * - POST /api/modify-booking - Cancel or reschedule booking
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
const SERVICE_VARIATION_VERSION = Number(process.env.SERVICE_VARIATION_VERSION || "1770508501287");
const MASTER_CACHE_DAYS = 10;
const INITIAL_EXPOSED_DAYS = 5;

// Team members for barber name lookup
const TEAM_MEMBERS = [
  { name: "Jared", fullName: "Jared Petruzzella", id: "TMne1LwGoHglPJxE" },
  { name: "Chris", fullName: "Chris Mills", id: "TMBpHZolwKd-HJou" },
];

// Search window for availability
const OFFICE_START_HOUR = 0;
const OFFICE_END_HOUR = 23;

// Module-level availability cache sent to agent (initially 5 days, can grow during call)
let baseAvailability = null;

// Master server cache for next two weeks (single source of truth on server)
let masterAvailabilityCache = null;

// Dates currently exposed to the agent in {{availability}}
let exposedAvailabilityDates = new Set();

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

  // Try exact match on short name
  const exact = TEAM_MEMBERS.find((m) => normalizeBarberName(m.name) === normalized);
  if (exact) return exact;

  // Try full name match
  const fullMatch = TEAM_MEMBERS.find((m) => normalizeBarberName(m.fullName) === normalized);
  if (fullMatch) return fullMatch;

  // Try first name match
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

/**
 * Get the next N days starting from today (in EST)
 */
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

/**
 * Get current EST timestamp
 */
function getEstTimestamp() {
  const now = new Date();
  const estOffset = -5 * 60;
  const estNow = new Date(now.getTime() + (estOffset - now.getTimezoneOffset()) * 60000);
  return estNow.toISOString().replace("Z", "-05:00");
}

function resetExposedDates() {
  exposedAvailabilityDates = new Set(getNextDays(INITIAL_EXPOSED_DAYS));
}

function buildAvailabilityFromMaster() {
  if (!masterAvailabilityCache) return null;

  const days = {};
  const sortedDates = Array.from(exposedAvailabilityDates).sort((a, b) => a.localeCompare(b));
  for (const date of sortedDates) {
    if (masterAvailabilityCache.days?.[date]) {
      days[date] = masterAvailabilityCache.days[date];
    }
  }

  const includedDates = Object.keys(days).sort((a, b) => a.localeCompare(b));
  const today = getNextDays(1)[0];

  return {
    tz: masterAvailabilityCache.tz,
    slot_minutes: masterAvailabilityCache.slot_minutes,
    as_of: getEstTimestamp(),
    today,
    window_start: includedDates[0] || today,
    window_end: includedDates[includedDates.length - 1] || today,
    days,
  };
}

// ============================================================================
// Square API Functions
// ============================================================================

async function searchCustomersByPhone(phoneQuery) {
  let digits = toDigits(phoneQuery);
  
  // Strip US country code if present (11 digits starting with "1")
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
  
  // Filter results: phone must end with or contain the query digits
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

/**
 * Search availability for a single barber on a given date
 * Returns array of available times in HH:MM format
 */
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

  // Convert UTC times to EST HH:MM format
  const availabilities = Array.isArray(data.availabilities) ? data.availabilities : [];
  return availabilities.map((slot) => {
    const utcDate = new Date(slot.start_at);
    const estDate = new Date(utcDate.getTime() - 5 * 60 * 60 * 1000);
    return `${estDate.getUTCHours().toString().padStart(2, "0")}:${estDate.getUTCMinutes().toString().padStart(2, "0")}`;
  });
}

/**
 * Fetch availability for the next N days for all barbers
 * Returns compact format for prompt injection
 */
async function fetchAvailabilityForDays(numDays = 5) {
  const days = getNextDays(numDays);
  const result = {
    tz: "America/New_York",
    slot_minutes: 30,
    as_of: getEstTimestamp(),
    days: {},
  };

  // Fetch all days in parallel
  const dayPromises = days.map(async (date) => {
    // Fetch all barbers for this day in parallel.
    // IMPORTANT: do not mutate dayData during parallel requests, otherwise the
    // JSON key insertion order can vary depending on which request finishes first.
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

    // Build object in deterministic TEAM_MEMBERS order
    const dayData = Object.fromEntries(entries);
    return { date, dayData };
  });

  const dayResults = await Promise.all(dayPromises);
  
  for (const { date, dayData } of dayResults) {
    // Check if all barbers have empty arrays (could be closed day)
    const totalSlots = Object.values(dayData).flat().length;
    if (totalSlots === 0) {
      // Could be closed - mark as null, or keep empty arrays
      // For now, keep empty arrays to distinguish "fully booked" from "closed"
      result.days[date] = dayData;
    } else {
      result.days[date] = dayData;
    }
  }

  return result;
}

/**
 * Check slot availability - separate API call per barber to get complete data
 * Always queries ALL barbers for comprehensive alternatives
 * Returns: { date, time, barber, available, alternatives }
 */
async function checkSlotAvailability({ date, time, barber }) {
  const targetMember = barber && barber !== "any" ? resolveTeamMember(barber) : null;
  
  // Always query ALL barbers for comprehensive alternatives
  const slots = [];
  for (const member of TEAM_MEMBERS) {
    const times = await searchBarberAvailability(date, member.id);
    for (const t of times) {
      slots.push({ time: t, barber: member.name });
    }
  }

  // Check if requested time is available (for specific barber if requested)
  let matchingSlots;
  if (targetMember) {
    // Check only the requested barber's availability
    matchingSlots = slots.filter(s => s.time === time && s.barber === targetMember.name);
  } else {
    // Check if any barber is available at that time
    matchingSlots = slots.filter(s => s.time === time);
  }
  const available = matchingSlots.length > 0;

  // Determine which barber to return
  // - If specific barber requested: use that
  // - If "any" and available: pick first available barber at that time (follows TEAM_MEMBERS order)
  // - If "any" and not available: return "any"
  let selectedBarber;
  if (targetMember) {
    selectedBarber = targetMember.name;
  } else if (available && matchingSlots.length > 0) {
    selectedBarber = matchingSlots[0].barber;
  } else {
    selectedBarber = "any";
  }

  // Build comprehensive alternatives:
  // 1. Other barbers at same time
  // 2. Earlier times (closest first)
  // 3. Later times (closest first)
  const requestedMinutes = timeToMinutes(time);
  const otherSlots = slots.filter(s => !(s.time === time && s.barber === selectedBarber));
  
  // Same time, different barber
  const sameTime = otherSlots
    .filter(s => s.time === time)
    .slice(0, 2);
  
  // Earlier times (sorted by closest to requested)
  const earlier = otherSlots
    .filter(s => timeToMinutes(s.time) < requestedMinutes)
    .sort((a, b) => timeToMinutes(b.time) - timeToMinutes(a.time)) // Closest first
    .slice(0, 2);
  
  // Later times (sorted by closest to requested)
  const later = otherSlots
    .filter(s => timeToMinutes(s.time) > requestedMinutes)
    .sort((a, b) => timeToMinutes(a.time) - timeToMinutes(b.time)) // Closest first
    .slice(0, 2);
  
  // Combine: same time first, then interleave earlier/later
  const alternatives = [
    ...sameTime,
    ...earlier,
    ...later,
  ].map(({ time, barber }) => ({ time, barber }));

  return {
    date,
    time,
    barber: selectedBarber,
    available,
    alternatives,
  };
}

async function listCustomerBookings(customerId) {
  // Get all upcoming bookings from today onwards
  // Only set start_at_min, no end date - Square returns all future bookings
  const now = new Date();
  
  // Format current time in EST (UTC-5) for the query
  // This ensures we get bookings from "now" in EST timezone
  const estOffset = -5 * 60; // EST is UTC-5
  const estNow = new Date(now.getTime() + (estOffset - now.getTimezoneOffset()) * 60000);
  const startDate = estNow.toISOString().split("T")[0];

  const params = new URLSearchParams();
  params.set("customer_id", customerId);
  params.set("start_at_min", `${startDate}T00:00:00-05:00`);
  // No start_at_max - returns all future bookings without 31-day limit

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
  
  // Filter out cancelled bookings and transform
  // Convert UTC times to EST for display
  const activeBookings = bookings
    .filter((b) => b.status !== "CANCELLED_BY_SELLER" && b.status !== "CANCELLED_BY_CUSTOMER")
    .map((b) => {
      // Square returns start_at in UTC (e.g., "2026-02-17T19:00:00Z")
      // Convert to EST for display
      const utcDate = new Date(b.start_at);
      const estDate = new Date(utcDate.getTime() - 5 * 60 * 60 * 1000); // UTC-5
      
      const date = estDate.toISOString().split("T")[0];
      const hours = estDate.getUTCHours().toString().padStart(2, "0");
      const minutes = estDate.getUTCMinutes().toString().padStart(2, "0");
      
      // Get barber name from appointment segments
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
    // apt.date and apt.time are already in EST from listCustomerBookings
    // Create date string and format for display
    const dateStr = `${apt.date}T${apt.time}:00`;
    
    // Parse the date parts directly since they're already in EST
    const [year, month, day] = apt.date.split("-").map(Number);
    const [hours, minutes] = apt.time.split(":").map(Number);
    
    // Format day name
    const dateObj = new Date(year, month - 1, day);
    const dayName = dateObj.toLocaleDateString("en-US", { weekday: "long" });
    const monthDay = dateObj.toLocaleDateString("en-US", { month: "short", day: "numeric" });
    
    // Format time nicely (e.g., "2:00 PM")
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

// ============================================================================
// HTTP Server
// ============================================================================

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || "/", `http://${req.headers.host}`);

  // Log requests
  console.log(`[${new Date().toISOString()}] ${req.method} ${url.pathname}`);

  // CORS preflight
  if (req.method === "OPTIONS") {
    res.writeHead(204, {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    });
    return res.end();
  }

  // ============================================================================
  // Main endpoint: Conversation Initiation Webhook
  // ============================================================================
  if (req.method === "POST" && url.pathname === "/api/initiation") {
    try {
      const body = await readBody(req);
      const requestData = JSON.parse(body || "{}");
      
      // Extract caller phone from ElevenLabs request
      const callerPhone = requestData.caller_id || requestData.from_number || "";
      
      console.log(`[${new Date().toISOString()}] Initiation webhook - caller: ${callerPhone}`);
      console.log(`[${new Date().toISOString()}] Request data:`, JSON.stringify(requestData));

      // Default values for new/unknown customer
      let customerName = "there";
      let customerPhone = callerPhone;
      let customerId = "";
      let customerStatus = "new";
      let appointmentsList = "No upcoming appointments.";
      let availability = null;

      // Get availability from master cache (or warm it if needed)
      const availabilityPromise = (async () => {
        if (!SQUARE_TOKEN) return null;

        // Warm master cache on-demand if startup warm failed/not finished
        if (!masterAvailabilityCache) {
          console.log(`[${new Date().toISOString()}] Master cache not ready, warming ${MASTER_CACHE_DAYS}-day cache`);
          masterAvailabilityCache = await fetchAvailabilityForDays(MASTER_CACHE_DAYS);
        }

        // At call start, always expose only the next 5 days
        resetExposedDates();
        return buildAvailabilityFromMaster();
      })().catch((err) => {
        console.error(`[${new Date().toISOString()}] Failed to get cached availability:`, err.message);
        return null;
      });

      // Look up customer if we have a phone number
      if (callerPhone && SQUARE_TOKEN) {
        console.log(`[${new Date().toISOString()}] Searching Square for phone: ${callerPhone}`);
        
        const customerResult = await searchCustomersByPhone(callerPhone);
        
        if (customerResult.ok && customerResult.customers.length > 0) {
          const customer = customerResult.customers[0]; // Take first match
          customerName = customer.name;
          customerPhone = customer.phone;
          customerId = customer.id;
          customerStatus = "returning";
          
          console.log(`[${new Date().toISOString()}] Found customer: ${customerName} (${customerId})`);
          
          // Fetch their bookings
          const bookingsResult = await listCustomerBookings(customerId);
          if (bookingsResult.ok) {
            appointmentsList = formatAppointmentsList(bookingsResult.bookings);
            console.log(`[${new Date().toISOString()}] Found ${bookingsResult.bookings.length} upcoming appointments`);
          }
        } else {
          console.log(`[${new Date().toISOString()}] Customer not found - treating as new`);
        }
      } else if (!SQUARE_TOKEN) {
        console.log(`[${new Date().toISOString()}] WARNING: SQUARE_TOKEN not set, using defaults`);
      }

      // Wait for availability data
      availability = await availabilityPromise;
      if (availability) {
        // Store currently exposed availability
        baseAvailability = availability;
        const totalSlots = Object.values(availability.days).flatMap(d => Object.values(d || {}).flat()).length;
        console.log(`[${new Date().toISOString()}] Fetched availability: ${Object.keys(availability.days).length} days, ${totalSlots} total slots`);
      }

      // Return dynamic variables (no prompt override needed)
      const response = {
        dynamic_variables: {
          customer_name: customerName,
          customer_phone: customerPhone,
          customer_id: customerId,
          customer_status: customerStatus,
          appointments_list: appointmentsList,
          availability: availability ? JSON.stringify(availability, null, 2) : "Availability data unavailable.",
        },
      };

      // Log dynamic variables (with availability shown separately for readability)
      const { availability: _, ...varsWithoutAvailability } = response.dynamic_variables;
      console.log(`[${new Date().toISOString()}] Returning dynamic variables:`, JSON.stringify(varsWithoutAvailability, null, 2));
      if (availability) {
        console.log(`[${new Date().toISOString()}] Availability (5 days):`, JSON.stringify(availability, null, 2));
      }
      return sendJson(res, 200, response);

    } catch (error) {
      console.error(`[${new Date().toISOString()}] Initiation webhook error:`, error);
      return sendJson(res, 500, { error: "Failed to process initiation webhook" });
    }
  }

  // ============================================================================
  // Tool endpoint: Check Slot Availability (returns merged availability)
  // ============================================================================
  if ((req.method === "GET" || req.method === "POST") && url.pathname === "/api/check-slot") {
    try {
      // Get date parameter
      const date = req.method === "GET" 
        ? (url.searchParams.get("date") || "").trim()
        : (JSON.parse(await readBody(req) || "{}").date || "").trim();
      
      console.log(`[${new Date().toISOString()}] check-slot request: date=${date}`);

      // Validate date format (YYYY-MM-DD)
      if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
        return sendJson(res, 400, {
          error: `Invalid date format: "${date}". Use YYYY-MM-DD format.`,
        });
      }

      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { error: "Server configuration error: missing SQUARE_TOKEN" });
      }

      // Ensure master cache exists
      if (!masterAvailabilityCache) {
        console.log(`[${new Date().toISOString()}] Master cache not ready, warming ${MASTER_CACHE_DAYS}-day cache`);
        masterAvailabilityCache = await fetchAvailabilityForDays(MASTER_CACHE_DAYS);
        if (exposedAvailabilityDates.size === 0) {
          resetExposedDates();
        }
      }

      // If date is outside master cache, fetch once from Square and append to master cache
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
      } else {
        console.log(`[${new Date().toISOString()}] Using master cache for ${date}`);
      }

      // Expand exposed dates for this call/context
      exposedAvailabilityDates.add(date);
      const merged = buildAvailabilityFromMaster();
      if (!merged) {
        return sendJson(res, 500, { error: "Failed to build availability from cache" });
      }

      // Keep exposed availability as base
      baseAvailability = merged;

      const totalSlots = Object.values(merged.days).flatMap(d => Object.values(d || {}).flat()).length;
      console.log(`[${new Date().toISOString()}] check-slot response: ${Object.keys(merged.days).length} days, ${totalSlots} total slots`);
      console.log(`[${new Date().toISOString()}] Exposed dates:`, JSON.stringify(Array.from(exposedAvailabilityDates)));
      
      return sendJson(res, 200, merged);

    } catch (error) {
      console.error(`[${new Date().toISOString()}] check-slot error:`, error);
      return sendJson(res, 500, { error: "Failed to check availability" });
    }
  }

  // ============================================================================
  // Tool endpoint: Book Appointment (creates customer when needed)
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
  // Tool endpoint: Modify Booking (cancel or reschedule)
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

      // Reschedule action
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

  // Health check
  if (req.method === "GET" && url.pathname === "/health") {
    return sendJson(res, 200, { status: "ok", timestamp: new Date().toISOString() });
  }

  // 404
  sendJson(res, 404, { error: "Not found" });
});

// ============================================================================
// Start server
// ============================================================================

server.listen(PORT, async () => {
  console.log(`\n🚀 Voice Agent Server running on http://localhost:${PORT}`);
  console.log(`\n📡 Endpoints:`);
  console.log(`   POST /api/initiation   (ElevenLabs initiation webhook)`);
  console.log(`   GET  /api/check-slot   (Fallback availability tool)`);
  console.log(`   POST /api/book-appointment (Booking tool)`);
  console.log(`   POST /api/modify-booking (Modify booking tool)`);
  console.log(`   GET  /health           (Health check)`);
  console.log(`\n🔧 Configuration:`);
  console.log(`   SQUARE_TOKEN: ${SQUARE_TOKEN ? "✓ set" : "✗ missing"}`);
  console.log(`   LOCATION_ID: ${LOCATION_ID}`);
  console.log(`\n📋 Initiation webhook returns:`);
  console.log(`   - customer_name, customer_phone, customer_id, customer_status`);
  console.log(`   - appointments_list`);
  console.log(`   - availability (5-day availability for all barbers)`);
  console.log(`\n🛠️  checkSlot tool (fallback for dates beyond 5-day window):`);
  console.log(`   Input:  { date }`);
  console.log(`   Output: merged availability (updates agent's availability variable)`);
  console.log(`\n🛠️  bookAppointment tool:`);
  console.log(`   Input:  { customer_id, phone, given_name?, date, time, barber }`);
  console.log(`   Output: { ok, booking_id, customer_id }`);
  console.log(`\n🛠️  modifyBooking tool:`);
  console.log(`   Input:  { action, booking_id, date?, time?, barber? }`);
  console.log(`   Output: { ok, booking_id }`);
  console.log(`\n💡 Expose with: cloudflared tunnel --url http://localhost:${PORT}\n`);

  // Warm 14-day master availability cache at startup
  if (SQUARE_TOKEN) {
    try {
      console.log(`[${new Date().toISOString()}] Warming ${MASTER_CACHE_DAYS}-day availability cache...`);
      masterAvailabilityCache = await fetchAvailabilityForDays(MASTER_CACHE_DAYS);
      resetExposedDates();
      const totalSlots = Object.values(masterAvailabilityCache.days).flatMap(d => Object.values(d || {}).flat()).length;
      console.log(`[${new Date().toISOString()}] Master cache ready: ${Object.keys(masterAvailabilityCache.days).length} days, ${totalSlots} total slots`);
    } catch (error) {
      console.error(`[${new Date().toISOString()}] Failed to warm master cache:`, error.message);
    }
  }
});
