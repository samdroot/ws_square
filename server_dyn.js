/**
 * server_dyn.js - Minimal server for testing dynamic variables
 * 
 * Only endpoint: POST /api/initiation
 * Returns dynamic variables for ElevenLabs conversation initiation
 */

import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 3008);
const SQUARE_TOKEN = process.env.SQUARE_TOKEN || "";
const SQUARE_VERSION = process.env.SQUARE_VERSION || "2026-01-22";
const SQUARE_BASE = "https://connect.squareup.com";

// Team members for barber name lookup
const TEAM_MEMBERS = [
  { name: "Jared Petruzzella", id: "TMne1LwGoHglPJxE" },
  { name: "Chris Mills", id: "TMBpHZolwKd-HJou" },
];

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

// ============================================================================
// Square API Functions
// ============================================================================

async function searchCustomersByPhone(phoneQuery) {
  const digits = toDigits(phoneQuery);
  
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

      // Return dynamic variables (no prompt override needed)
      const response = {
        dynamic_variables: {
          customer_name: customerName,
          customer_phone: customerPhone,
          customer_id: customerId,
          customer_status: customerStatus,
          appointments_list: appointmentsList,
        },
      };

      console.log(`[${new Date().toISOString()}] Returning dynamic variables:`, JSON.stringify(response.dynamic_variables, null, 2));
      return sendJson(res, 200, response);

    } catch (error) {
      console.error(`[${new Date().toISOString()}] Initiation webhook error:`, error);
      return sendJson(res, 500, { error: "Failed to process initiation webhook" });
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

server.listen(PORT, () => {
  console.log(`\n🚀 Dynamic Variables Server running on http://localhost:${PORT}`);
  console.log(`\n📡 Endpoint:`);
  console.log(`   POST /api/initiation  (ElevenLabs initiation webhook)`);
  console.log(`   GET  /health          (Health check)`);
  console.log(`\n🔧 Configuration:`);
  console.log(`   SQUARE_TOKEN: ${SQUARE_TOKEN ? "✓ set" : "✗ missing"}`);
  console.log(`\n📋 Dynamic variables returned:`);
  console.log(`   - customer_name`);
  console.log(`   - customer_phone`);
  console.log(`   - customer_id`);
  console.log(`   - customer_status`);
  console.log(`   - appointments_list`);
  console.log(`\n💡 Expose with: cloudflared tunnel --url http://localhost:${PORT}\n`);
});
