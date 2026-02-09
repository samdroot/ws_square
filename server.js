import http from "node:http";
import { URL } from "node:url";

const PORT = Number(process.env.PORT || 3007);
const SQUARE_TOKEN = process.env.SQUARE_TOKEN || "";
const SQUARE_VERSION = process.env.SQUARE_VERSION || "2026-01-22";
const SQUARE_BASE = "https://connect.squareup.com";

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

function isLastFour(value) {
  return /^\d{4}$/.test(value);
}

async function searchCustomersByLast4(last4) {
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
          phone_number: { fuzzy: last4 },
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
      return phoneDigits.endsWith(last4);
    })
    .map((customer) => ({
      id: customer.id,
      name: `${customer.given_name || ""} ${customer.family_name || ""}`.trim() || "Unknown",
      first_name: customer.given_name || "",
      last_name: customer.family_name || "",
      phone: customer.phone_number || "",
    }));

  if (matches.length === 0) {
    return { ok: false, reason: "not_found", attempted: last4, patients: [] };
  }

  return { ok: true, patients: matches };
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host}`);

    if (req.method === "GET" && url.pathname === "/health") {
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === "GET" && url.pathname === "/api/agent/search-patient") {
      const query = (url.searchParams.get("query") || "").trim();

      if (!isLastFour(query)) {
        return sendJson(res, 400, { ok: false, reason: "invalid_input" });
      }

      if (!SQUARE_TOKEN) {
        return sendJson(res, 500, { ok: false, reason: "missing_token" });
      }

      const result = await searchCustomersByLast4(query);
      const status = result.ok ? 200 : result.reason === "not_found" ? 200 : 502;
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
