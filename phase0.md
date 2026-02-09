# Phase 0 — Square “Voice Agent Bridge” (Demo MVP)

## Goal (Phase 0 only)
Validate the end-to-end integration loop **without bookings yet**:

- ElevenLabs agent (web widget, text mode OK) can call a public tool URL
- Public tool URL reaches a local backend via Cloudflare Tunnel
- Local backend can call **Square Customers Search** successfully
- Backend returns results in the **same compact JSON shape** used in the dental app phone endpoints

**Scope in this phase**
- ✅ Static HTML test page with ElevenLabs widget
- ✅ Minimal backend (Node, single file, no framework)
- ✅ One “customer search by last-4 digits” endpoint (+ optional `/health`)
- ✅ Cloudflare Tunnel to expose backend publicly
- ✅ ElevenLabs tool configured to call the backend

**Out of scope (later phases)**
- Availability, booking creation, reschedule/cancel
- OAuth / merchant onboarding
- Production security model (beyond basic “keep token server-side”)

---

## Success criteria (definition of done)
1. From the embedded ElevenLabs widget (text or voice), the agent calls a tool `searchPatient({ query: "3846" })`.
2. The tool hits the Cloudflare URL → tunnels to local backend.
3. The backend calls Square `POST /v2/customers/search` with `phone_number.fuzzy="3846"`.
4. The tool returns:
   - `{ ok: true, patients: [...] }` when a match exists, with `patients[0].phone` ending in `3846`
   - `{ ok: false, reason: "not_found", attempted: "3846", patients: [] }` when no match exists

---

## Architecture (Phase 0)

```
Browser: static HTML + ElevenLabs widget
        |
        |  tool call (HTTPS)
        v
Cloudflare Tunnel public URL
        |
        v
Local Node server (single file)
        |
        |  Square API (Bearer token)
        v
Square: Customers Search API
```

---

## Implementation plan

### A) Static HTML test harness (client)
**File**
- Use an HTML file similar to `ws_aidoc/index.html` (embed `<elevenlabs-convai agent-id="...">` + widget script).

**Notes**
- We will test in the widget using **text input** first (no phone/telephony).
- The widget itself does not store Square credentials; it only calls tool URLs.

---

### B) Minimal backend (Node v20, single file)
**Choice**
- Node v20 is available locally (`node --version` is v20.x), which includes `fetch`.
- Use built-in `http` module. No Express.

**Endpoints**
1. `GET /health`
   - Returns `{ ok: true }`
   - Purpose: quick connectivity check (tunnel + server routing)

2. `GET /api/agent/search-patient?query=3846`
   - Input: `query` must be **exactly 4 digits**
   - Calls Square Customers Search:
     - `POST https://connect.squareup.com/v2/customers/search`
     - Body:
       - `query.filter.phone_number.fuzzy = "3846"`
       - `limit = 10`
     - Headers:
       - `Authorization: Bearer $SQUARE_TOKEN`
       - `Square-Version: $SQUARE_VERSION`
       - `Content-Type: application/json`
   - Filters Square results to only customers whose digits-only phone ends with the last-4.
   - Returns “dental-style” JSON.

**Environment variables (backend)**
- `SQUARE_TOKEN` (required): Production access token (keep server-side only)
- `SQUARE_VERSION` (recommended): set to the value used in `square.md` (e.g. `2026-01-22`)
- `PORT` (optional): default `3007`

**Response contract (must be stable)**
- On success (1+ matches):

```json
{
  "ok": true,
  "patients": [
    {
      "id": "SQUARE_CUSTOMER_ID",
      "name": "Given Family",
      "first_name": "Given",
      "last_name": "Family",
      "phone": "+15416023846"
    }
  ]
}
```

- On not found:

```json
{
  "ok": false,
  "reason": "not_found",
  "attempted": "3846",
  "patients": []
}
```

- On invalid input (not 4 digits):

```json
{ "ok": false, "reason": "invalid_input" }
```

- On Square failure (401/403/5xx/etc.):

```json
{ "ok": false, "reason": "square_error" }
```

**What to extract from Square (drop everything else)**
- `customer.id`
- `customer.given_name`
- `customer.family_name`
- `customer.phone_number`

---

### C) Local verification (before ElevenLabs)
Verify backend independently with curl (local only):
- `GET http://localhost:3007/health`
- `GET http://localhost:3007/api/agent/search-patient?query=3846`

Then verify the backend is correctly calling Square by comparing results with the known-working curls in `square.md`:
- `POST /v2/customers/search` with `phone_number.fuzzy`

---

### D) Cloudflare Tunnel exposure

**Goal**
- Expose the local Node server (example: `localhost:3007`) at a public HTTPS URL so ElevenLabs tools can reach it.

**Tunnel shape (conceptual)**
- Public URL → local `http://localhost:3007`

**Checklist**
- Start the Node server locally first.
- Start Cloudflare Tunnel pointing to the server port.
- Confirm public `GET /health` returns `{ ok: true }`.
- Use the public URL as the base for ElevenLabs tool definitions.

**Notes**
- For demo, a single tunnel for the backend is enough.
- The static HTML page can be opened locally; it does not need to be tunneled unless you want to share it.

---

### E) ElevenLabs tool configuration (Phase 0)
Configure a single server tool in ElevenLabs.

**Tool name**
- `searchPatient`

**Parameters**
- `query` (string): **last 4 digits only** (e.g., `"3846"`)

**HTTP mapping**
- Method: `GET`
- URL: `<PUBLIC_BASE_URL>/api/agent/search-patient?query={{query}}`

**Expected output**
- Must match the response contract above (`ok`, `reason`, `patients[]`).

**Agent prompt note**
- In the prompt, instruct the agent to ask for “last four digits of your phone number” and pass only those 4 digits to `searchPatient`.
- If multiple patients returned, ask the caller to confirm which one (read 1–2 names max).

---

### F) End-to-end test plan (Phase 0)
Run these tests in order. The goal is to isolate failures quickly.

**1) Backend only (local)**
- `GET /health` locally
- `GET /api/agent/search-patient?query=3846` locally

**2) Backend through tunnel**
- `GET /health` via the Cloudflare public URL
- `GET /api/agent/search-patient?query=3846` via the Cloudflare public URL

**3) ElevenLabs tool call**
- In the agent conversation (text mode), ask something like:
  - “My last four digits are 3846”
- Confirm that:
  - the tool is called
  - the tool returns structured JSON
  - the agent speaks back the matched name (or “not found” path)

**4) Negative cases**
- Unknown last-4: expect `{ ok:false, reason:"not_found" }`
- Invalid input (e.g., “38a6”): expect `{ ok:false, reason:"invalid_input" }` and the agent should ask again.

---

## Troubleshooting checklist
- **Tool doesn’t fire**: confirm tool name/params match prompt and tool configuration (case-sensitive).
- **Tool fires but times out**: tunnel not running, wrong port, or backend not listening.
- **Backend returns `square_error`**:
  - missing/invalid `SQUARE_TOKEN`
  - missing/incorrect `Square-Version`
  - Square API permission/account mismatch
- **Fuzzy returns surprising matches**:
  - ensure server-side filtering `phone_number` endsWith(last4)
  - if still ambiguous, return multiple patients and force confirmation

---

## Deliverables (files / artifacts)
- Static HTML test page with widget embed (for local testing)
- One Node server file (single endpoint + optional `/health`)
- Cloudflare tunnel command/config (documented)
- One ElevenLabs server tool definition: `searchPatient({ query })`

---

## Next phase (preview)
Once Phase 0 is stable:
- Add `createPatient` (Square `POST /v2/customers`)
- Add `getDaySlots` (Square availability search)
- Add `bookAppointment` (Square bookings create)
