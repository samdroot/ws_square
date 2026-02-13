# CheckSlot Test Runbook

This runbook validates deterministic availability checks introduced via:
- `GET /api/agent/check-slot`

All commands are copy-paste ready and do not use shell variables.

## Prerequisite

Ensure your backend is running on:
- `http://localhost:3007`

Optional health check:

```bash
curl -s "http://localhost:3007/health" | python3 -m json.tool
```

Expected:
- `{ "ok": true }`

## 1) Preferred barber, available

```bash
curl -s "http://localhost:3007/api/agent/check-slot?date=2026-02-12&time=13:00&barber=Chris%20Mills" | python3 -m json.tool
```

Expected:
- `ok: true`
- `available: true`
- `barber: "Chris Mills"`

## 2) Preferred barber, unavailable (with suggestions)

```bash
curl -s "http://localhost:3007/api/agent/check-slot?date=2026-02-12&time=12:00&barber=Chris%20Mills" | python3 -m json.tool
```

Expected:
- `ok: true`
- `available: false`
- `barber: "Chris Mills"`
- `suggested_times` exists with up to 3 values

## 3) No preferred barber, available

```bash
curl -s "http://localhost:3007/api/agent/check-slot?date=2026-02-12&time=13:00" | python3 -m json.tool
```

Expected:
- `ok: true`
- `available: true`
- `barber` exists (server-chosen deterministic barber)

## 4) No preferred barber, unavailable (with suggestions)

```bash
curl -s "http://localhost:3007/api/agent/check-slot?date=2026-02-12&time=07:00" | python3 -m json.tool
```

Expected:
- `ok: true`
- `available: false`
- `suggested_times` exists with up to 3 values (or empty if truly no slots that day)

## 5) Unknown barber validation

```bash
curl -s "http://localhost:3007/api/agent/check-slot?date=2026-02-12&time=13:00&barber=Not%20A%20Barber" | python3 -m json.tool
```

Expected:
- `ok: false`
- `reason: "unknown_barber"`

## 6) Invalid date validation

```bash
curl -s "http://localhost:3007/api/agent/check-slot?date=2026/02/12&time=13:00&barber=Chris%20Mills" | python3 -m json.tool
```

Expected:
- `ok: false`
- `reason: "invalid_date"`

## 7) Invalid time validation

```bash
curl -s "http://localhost:3007/api/agent/check-slot?date=2026-02-12&time=1pm&barber=Chris%20Mills" | python3 -m json.tool
```

Expected:
- `ok: false`
- `reason: "invalid_time"`

## 8) Compare with full-day availability (diagnostic)

```bash
curl -s "http://localhost:3007/api/agent/get-day-slots?date=2026-02-12" | python3 -m json.tool
```

Use this only for diagnostics. The LLM flow should rely on `check-slot` for final availability decisions.

## 9) Booking flow sanity (manual)

After `check-slot` returns `available: true`, booking should succeed with the same date/time/barber:

```bash
curl -s "http://localhost:3007/api/agent/book-appointment" \
  -H "Content-Type: application/json" \
  -d "{\"customer_id\":\"PASTE_REAL_CUSTOMER_ID_HERE\",\"date\":\"2026-02-12\",\"time\":\"13:00\",\"barber\":\"Chris Mills\"}" | python3 -m json.tool
```

Expected:
- `ok: true`
- `appointment.id` exists

Cancel test booking:

```bash
curl -s "http://localhost:3007/api/agent/cancel-booking" \
  -H "Content-Type: application/json" \
  -d "{\"booking_id\":\"PASTE_BOOKING_ID_HERE\"}" | python3 -m json.tool
```

Expected:
- `ok: true`

