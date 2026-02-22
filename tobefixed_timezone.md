# Timezone inconsistency (to be fixed)

## Summary

The server returns an `availability` JSON that includes an `as_of` timestamp. When running the *same* `server_dyn.js` in two environments:

- **Fly.io** (`ws-square.fly.dev`)
- **Local laptop** exposed via **Cloudflare Tunnel** (`*.trycloudflare.com`)

we observed `as_of` differs by ~5 hours, even when the availability payload is otherwise similar.

This is a **server-code timezone bug**, not Cloudflare. The root cause is reliance on the **host machine’s local timezone** (via `Date#getTimezoneOffset()`) in `getEstTimestamp()`.

## Observed behavior

- Fly and Cloudflare-tunneled local respond with the same schema: `tz`, `slot_minutes`, `as_of`, `days`.
- The `days[date][barber]` slot lists often match, but:
  - `as_of` differs (Fly looked correct; local looked ~5 hours early).
  - JSON hashes differ because `as_of` is time-dependent and object key ordering can vary.

## Root cause

### 1) `as_of` depends on host timezone

`getEstTimestamp()` attempts to compute EST by subtracting offsets using `now.getTimezoneOffset()`.

On a machine configured to **UTC** (typical for servers/containers), `getTimezoneOffset()` is `0`, so the function effectively subtracts 5 hours and produces a “reasonable” `-05:00` timestamp.

On a machine configured to **EST** (e.g., a laptop in winter), `getTimezoneOffset()` is `+300`. The math becomes \(-300 - 300 = -600\) minutes (10 hours), causing `as_of` to be ~5 hours too early.

So **Fly looked correct partly by accident** because the VM timezone is UTC, not because it is physically hosted in a US region.

### 2) Availability conversion is mostly host-independent (but not DST-correct)

Availability times are derived from Square’s UTC timestamps (`...Z`) and converted by subtracting 5 hours and then using `getUTCHours()/getUTCMinutes()`. That avoids host-local timezone effects, so Fly vs local generally produce the same slot times.

However, this approach hardcodes **UTC-5** and `-05:00`, which will be wrong during daylight saving time (New York is UTC-4 then).

### 3) Output can differ even when “data is the same”

Even if the availability data matches, response hashes can differ due to:

- **`as_of`** being computed at request time.
- **Object key order** variability (barber availability is filled via parallel async calls; insertion order can differ).
- **Multiple Fly machines**: each machine has independent in-memory caches.

## Why this matters

- Makes debugging harder (responses differ across environments).
- Produces misleading metadata (`as_of`) when running locally.
- DST will eventually break “correctness” if the system is used through spring/summer/fall.

## Options to solve (no code changes yet)

### Option A — Minimal, consistent `as_of` (keep “fixed EST = UTC-5”)

Goal: Make `as_of` consistent across Fly and local **without introducing dependencies**.

Approach: Stop using `getTimezoneOffset()`; compute from UTC with a fixed \(-5h\) shift and format as `-05:00`.

Pros:
- Very small change.
- Consistent across environments.

Cons:
- Still **not DST-correct** (same limitation as current availability logic).

### Option B — Correct, consistent New York time (DST-aware) using `Intl`

Goal: Make `as_of` correct year-round for `America/New_York`, independent of host timezone.

Approach: Use `Intl.DateTimeFormat` with `timeZone: "America/New_York"` to derive the timestamp (and later reuse the same approach for slot conversions).

Pros:
- DST-correct.
- Host-independent.

Cons:
- Slightly more code than Option A.
- Requires careful construction of an ISO-like string with the correct offset.

### Option C — Use UTC everywhere (and label it honestly)

Goal: Remove local-time complexity.

Approach:
- Set `as_of` to pure `new Date().toISOString()` (UTC `Z`).
- Keep all internal comparisons in UTC.
- Only convert to local timezone at the “presentation” layer (agent/prompt) if needed.

Pros:
- Simplest mental model.
- Fewer DST traps.

Cons:
- Prompt/agent may expect `-05:00` style timestamps; would require prompt updates and/or a presentation conversion step.

### Option D — Environment-level workaround for local dev only

Goal: Make local behave like Fly without code change.

Approach: Run local server with `TZ=UTC` so `getTimezoneOffset()` becomes 0.

Pros:
- Zero code change.
- Makes local `as_of` align with Fly (during standard time).

Cons:
- Dev-only workaround; doesn’t actually fix the bug.
- Still not DST-correct.

## Suggested next step

1. Decide whether we want **consistency now** (Option A) or **DST-correctness** (Option B).
2. If we choose Option B, we should apply the same timezone strategy to **both**:
   - `as_of`
   - slot conversion + booking timestamps (currently hardcoded `-05:00` and `-5h`)

## Quick verification ideas (after any fix)

- Compare `as_of` from Fly vs Cloudflare-tunneled local for the same request:
  - `GET /api/check-slot?date=YYYY-MM-DD`
- Canonicalize and hash responses excluding `as_of`:
  - Sort keys (e.g., `jq -S`) and `del(.as_of)` to compare payload equality.

