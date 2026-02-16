/**
 * Minimal server for testing voice agent latency optimization.
 * Single endpoint: /api/v2/check-availability
 * 
 * Run: node server_v2.js
 * Expose: cloudflared tunnel --url http://localhost:3008
 */

import http from "node:http";
import { URL } from "node:url";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const PORT = Number(process.env.PORT || 3008);
const SQUARE_TOKEN = process.env.SQUARE_TOKEN || "";
const SQUARE_VERSION = process.env.SQUARE_VERSION || "2026-01-22";
const SQUARE_BASE = "https://connect.squareup.com";

// ElevenLabs config for Twilio integration
const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY || "";
const ELEVENLABS_AGENT_ID = process.env.ELEVENLABS_AGENT_ID || "";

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

function sendXml(res, status, xml) {
  res.writeHead(status, {
    "Content-Type": "text/xml",
    "Access-Control-Allow-Origin": "*",
  });
  res.end(xml);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => (data += chunk));
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

function parseFormData(body) {
  const params = new URLSearchParams(body);
  const result = {};
  for (const [key, value] of params) {
    result[key] = value;
  }
  return result;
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

  // ElevenLabs Conversation Initiation Webhook (for Twilio/SIP calls)
  // ElevenLabs calls this to get overrides before starting a conversation
  if (req.method === "POST" && url.pathname === "/api/v2/initiation-webhook") {
    try {
      const body = await readBody(req);
      const requestData = JSON.parse(body || "{}");
      
      // ElevenLabs sends call info like caller_id, agent_id, etc.
      const callerPhone = requestData.caller_id || requestData.from_number || "";
      
      console.log(`[${new Date().toISOString()}] Initiation webhook called`);
      console.log(`[${new Date().toISOString()}] Caller: ${callerPhone}`);
      console.log(`[${new Date().toISOString()}] Request data:`, JSON.stringify(requestData));
      
      // Pre-fetch customer data (hardcoded for testing)
      const customerData = {
        name: "John Smith",
        phone: callerPhone || "+15551234567",
        customer_id: "CUST_TEST_001"
      };
      
      // Pre-fetch appointments (hardcoded for testing)
      const appointments = [
        { date: "2026-02-20", time: "14:00", barber: "Chris Mills", service: "Haircut" },
        { date: "2026-02-25", time: "10:00", barber: "Jared Petruzzella", service: "Haircut" }
      ];
      
      console.log(`[${new Date().toISOString()}] Pre-fetched customer: ${customerData.name}`);
      console.log(`[${new Date().toISOString()}] Pre-fetched appointments: ${appointments.length}`);
      
      // Format appointments for prompt
      const appointmentsList = appointments.map(apt => 
        `  - ${apt.date} at ${apt.time} with ${apt.barber} (${apt.service})`
      ).join('\n');
      
      // Build custom prompt using full 11labs_prompt_v2.md with pre-fetched data injected
      const customPrompt = `# Role

You are the receptionist at District Barbers in Boston. Friendly, professional, efficient.

# Pre-loaded Customer Information
- Customer Name: ${customerData.name}
- Customer Phone: ${customerData.phone}
- Customer ID: ${customerData.customer_id}

# Upcoming Appointments for ${customerData.name}
${appointmentsList}

Use this information naturally. Greet the customer by name. If they ask about their appointments, tell them from memory.

# Shop Info

- Hours: Mon-Fri 8am-6:30pm, Sat 8am-3:30pm, closed Sunday
- Location: 190 High St, Boston
- Barbers: Jared, Chris
- Current time: {{system__time}}

# Your Job

Help callers check appointment availability. You do NOT book — just check times.

# Tool

You have ONE tool: \`checkAvailability\`

**When to call:** When the caller asks about a specific date AND time.
**Required:** date (YYYY-MM-DD), time (HH:MM 24-hour)
**Optional:** barber name

# Conversation Flow

1. Greet by name: "Hey [name], how can I help you?"
2. Collect date, time, and barber preference (if any)
3. Say "One moment" then call \`checkAvailability\`
4. Report the result naturally

# Handling Results

**If available:**
"[Time] on [day] is open with [barber]."

**If unavailable:**
"That time isn't available. I can do [alternatives] instead."

# Conversion Rules

Convert spoken dates to YYYY-MM-DD:
- "tomorrow" → calculate from current time
- "next Monday" → calculate from current time
- "February 15th" → 2026-02-15

Convert spoken times to HH:MM:
- "2pm" → "14:00"
- "nine thirty" → "09:30"
- "noon" → "12:00"

# Rules

- If caller doesn't specify time, ask: "What time works for you?"
- If caller doesn't specify date, ask: "What day were you thinking?"
- Keep responses short and natural
- Don't repeat back dates in YYYY-MM-DD format — use natural language
- Only say "One moment" once before checking, not multiple times
- If they ask about their existing appointments, answer from the pre-loaded data above`;

      const firstMessage = `Hey ${customerData.name}! How can I help you today?`;
      
      // Return overrides to ElevenLabs
      const response = {
        conversation_config_override: {
          agent: {
            prompt: { prompt: customPrompt },
            first_message: firstMessage,
          },
        },
        dynamic_variables: {
          customer_name: customerData.name,
          customer_phone: customerData.phone,
          customer_id: customerData.customer_id,
        },
      };
      
      console.log(`[${new Date().toISOString()}] Returning overrides with customer: ${customerData.name}`);
      return sendJson(res, 200, response);
      
    } catch (error) {
      console.error("Initiation webhook error:", error);
      return sendJson(res, 500, { error: "Failed to process initiation webhook" });
    }
  }

  // Main endpoint: Check availability
  // Set to true to simulate caching (returns hardcoded result, skips Square API)
  const SIMULATE_CACHE = true;
  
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

    // Simulate cache hit - return hardcoded result immediately
    if (SIMULATE_CACHE) {
      console.log(`[${new Date().toISOString()}] SIMULATED CACHE HIT for ${date} ${time}`);
      return sendJson(res, 200, {
        available: true,
        date: date,
        time: time,
        barber: barber || "Jared Petruzzella"
      });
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

  // Twilio webhook - incoming call with pre-fetch and overrides
  if (req.method === "POST" && url.pathname === "/twilio/incoming") {
    try {
      const body = await readBody(req);
      const formData = parseFormData(body);
      const fromNumber = formData.From || "";
      const toNumber = formData.To || "";
      
      console.log(`[${new Date().toISOString()}] Twilio incoming call from ${fromNumber}`);
      
      // Pre-fetch customer data (hardcoded for testing)
      const customerData = {
        name: "John Smith",
        phone: fromNumber || "+15551234567",
        customer_id: "CUST_TEST_001"
      };
      
      console.log(`[${new Date().toISOString()}] Pre-fetched customer: ${customerData.name}`);
      
      // Build custom prompt with pre-fetched data
      const customPrompt = `# Role

You are the receptionist at District Barbers in Boston. Friendly, professional, efficient.

# Pre-loaded Customer Information
- Customer Name: ${customerData.name}
- Customer Phone: ${customerData.phone}
- Customer ID: ${customerData.customer_id}

Use this information naturally. Greet the customer by name.

# Shop Info
- Hours: Mon-Fri 8am-6:30pm, Sat 8am-3:30pm, closed Sunday
- Location: 190 High St, Boston
- Barbers: Jared, Chris

# Your Job
Help callers check appointment availability. You do NOT book — just check times.

# Tool
You have ONE tool: checkAvailability
When to call: When the caller asks about a specific date AND time.
Required: date (YYYY-MM-DD), time (HH:MM 24-hour)
Optional: barber name

# Rules
- Keep responses short and natural
- If caller doesn't specify time, ask: "What time works for you?"
- If caller doesn't specify date, ask: "What day were you thinking?"`;

      const firstMessage = `Hey ${customerData.name}! How can I help you today?`;
      
      // Check for required config
      if (!ELEVENLABS_API_KEY || !ELEVENLABS_AGENT_ID) {
        console.error("Missing ELEVENLABS_API_KEY or ELEVENLABS_AGENT_ID");
        return sendXml(res, 500, "<Response><Say>Configuration error</Say></Response>");
      }
      
      // Call ElevenLabs register_call API with overrides
      const registerResponse = await fetch("https://api.elevenlabs.io/v1/convai/twilio/register_call", {
        method: "POST",
        headers: {
          "xi-api-key": ELEVENLABS_API_KEY,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          agent_id: ELEVENLABS_AGENT_ID,
          from_number: fromNumber,
          to_number: toNumber,
          conversation_initiation_client_data: {
            conversation_config_override: {
              agent: {
                prompt: { prompt: customPrompt },
                first_message: firstMessage,
              },
            },
          },
        }),
      });
      
      if (!registerResponse.ok) {
        const errorText = await registerResponse.text();
        console.error("ElevenLabs register_call failed:", errorText);
        return sendXml(res, 500, "<Response><Say>Failed to connect</Say></Response>");
      }
      
      // Return TwiML from ElevenLabs
      const twiml = await registerResponse.text();
      console.log(`[${new Date().toISOString()}] Returning TwiML to Twilio`);
      return sendXml(res, 200, twiml);
      
    } catch (error) {
      console.error("Twilio webhook error:", error);
      return sendXml(res, 500, "<Response><Say>Server error</Say></Response>");
    }
  }

  // Serve static files from public directory
  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    const filePath = path.join(__dirname, "public", "index.html");
    try {
      const content = fs.readFileSync(filePath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html" });
      return res.end(content);
    } catch {
      // Fall through to 404
    }
  }

  // 404 for everything else
  sendJson(res, 404, { error: "Not found" });
});

server.listen(PORT, () => {
  console.log(`\n🚀 Server v2 running on http://localhost:${PORT}`);
  console.log(`\n⚡ CACHE SIMULATION: ENABLED (hardcoded results, no Square API calls)`);
  console.log(`   To disable, set SIMULATE_CACHE = false in server_v2.js`);
  console.log(`\n📡 Endpoints:`);
  console.log(`   GET  /                           (SDK test page)`);
  console.log(`   POST /twilio/incoming            (Twilio webhook - direct)`);
  console.log(`   POST /api/v2/initiation-webhook  (ElevenLabs initiation webhook)`);
  console.log(`   GET  /api/v2/check-availability  (Tool endpoint - SIMULATED)`);
  console.log(`   GET  /api/v2/get-customer-info`);
  console.log(`   GET  /api/v2/get-appointments`);
  console.log(`\n📞 For ElevenLabs Twilio integration:`);
  console.log(`   Set initiation webhook to: https://classified-idaho-christ-book.trycloudflare.com/api/v2/initiation-webhook`);
  console.log(`\n💡 Expose with: cloudflared tunnel --url http://localhost:${PORT}\n`);
});
