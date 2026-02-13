# Prompt analysis #2 — minimal robustness fixes (validated by live tool failures)

This note focuses on **minimal** prompt changes that improve reliability **without changing your flows** or removing information. It is grounded in the **actual failure JSON** you observed via `curl`:

- `searchCustomer` invalid input:
  - `{"ok":false,"reason":"invalid_input","hint":"Need at least 4 digits"}`
- `getDaySlots` invalid date:
  - `{"ok":false,"reason":"invalid_date","error":"Missing or invalid date. Use YYYY-MM-DD format."}`
- `getCustomerBookings` missing customer id:
  - `{"ok":false,"reason":"missing_customer_id"}`
- `createCustomer` missing fields:
  - `{"ok":false,"reason":"missing_fields","error":"Missing required fields: first_name, phone"}`
- `bookAppointment` missing fields:
  - `{"ok":false,"reason":"missing_fields","error":"Missing required fields: customer_id, date, time, barber"}`
- `rescheduleBooking` missing fields:
  - `{"ok":false,"reason":"missing_fields","error":"Missing required fields: booking_id, date, time"}`

Your current `11labs_prompt_square.md` “Structured tool results” section still documents several failures as `{ ok:false, error:"..." }` (no `reason` / no `hint`). That mismatch can cause the LLM to:

- miss easy repairs (e.g., `invalid_input` → just ask for last 4/full phone),
- treat failures as opaque (no branching by `reason`),
- overfit to error strings (some are “static” messages, not necessarily tailored).

---

## Minimal changes to make the prompt robust

### 1) Add ONE global rule for tool failure shape (smallest, highest impact)

**Why:** your failures are consistently structured as `ok:false` + `reason` and sometimes `error`, `message`, or `hint`.

**Proposed insertion (copy/paste):** add this at the top of `# Structured tool results` (immediately after the heading).

```markdown
## Failure shape (applies to all tools)
On failure, tools return `{ ok: false, reason: "...", error?: "...", message?: "...", hint?: "..." }`.
Always branch on `ok`. Use `reason` to choose the repair step. Do not rely on the exact wording of `error/message`.
```

This keeps your “Structured tool results” block but prevents schema brittleness.

---

### 2) Minimal, line-level fixes inside “Structured tool results”

Below are *small edits* to the existing bullets to reflect tested reality (and server-side behavior).

#### `searchCustomer` — add `invalid_input`

**Add one bullet:**

```markdown
- Invalid input: `{ ok: false, reason: "invalid_input", hint: "Need at least 4 digits" }`
```

#### `getDaySlots` — include `reason` on failure

**Replace:**

```markdown
- Failure: `{ ok: false, error: "..." }`
```

**With:**

```markdown
- Failure: `{ ok: false, reason: "invalid_date" | "square_error" | "...", error: "..." }`
```

(You already document `reason` on `checkSlot`; this makes `getDaySlots` consistent with observed output.)

#### `createCustomer`, `bookAppointment`, `rescheduleBooking`, `cancelBooking`, `getCustomerBookings`

**Replace each generic failure line** that currently looks like:

```markdown
- Failure: `{ ok: false, error: "..." }`
```

**With:**

```markdown
- Failure: `{ ok: false, reason: "...", error?: "...", message?: "..." }`
```

This is intentionally generic and future-proof, while still correct for what you’ve observed. It also covers the server pattern where Square API failures often return `message` (not only `error`).

---

### 3) Add a tiny precondition to avoid `searchCustomer` tool errors (reduces tool thrash)

**Why:** your API rejects <4 digits. Without a prompt guard, the LLM may call `searchCustomer` too early and then have to recover.

**Proposed insertion (copy/paste):** add under `# Customer lookup` (or under `## Customer identification` in `# Rules`).

```markdown
- Only call `searchCustomer` when you have at least 4 digits. If the caller gives fewer than 4 digits, ask for the last 4 digits or the full number first.
```

---

### 4) Make Repair Policy retries safer for state-changing tools (still minimal)

Your Repair Policy says “retry the single most relevant tool once.” That’s great for read-only tools, but risky for state-changing tools if the first attempt succeeded but the response was lost/ambiguous.

**Minimal change:** add one sentence under Repair Policy #6 (Tool error / unknown failure).

```markdown
Note: Only auto-retry read-only tools (`searchCustomer`, `getDaySlots`, `checkSlot`, `getCustomerBookings`).
For state-changing tools (`bookAppointment`, `cancelBooking`, `rescheduleBooking`), do not blindly retry; first verify (e.g., via `getCustomerBookings`) and/or ask the caller to confirm again.
```

This improves correctness without changing your flows.

---

## Optional micro-trims (safe, no behavior change)

These are strictly optional. They reduce repetition without losing information.

### A) Remove one duplicate “hold phrase” rule
You currently have:

- `# Rules → ## Tool behavior`: “Say ONE brief hold phrase…”
- `# Tool usage principles`: repeats essentially the same instruction.

Keeping it in one place is enough.

### B) Add one sentence: “Prefer `reason` over `error` text”
You already have good “don’t read raw tool output” guidance. A single sentence reinforcing `reason`-based branching helps avoid brittle prompting.

---

## Net effect

- **No flow rewrites**
- **No loss of information**
- **Higher reliability** because the prompt matches real tool failure shapes and encourages `reason`-based recovery
- **Less tool thrash** (especially `searchCustomer` with <4 digits)

