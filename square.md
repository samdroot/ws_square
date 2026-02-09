# square-setup-for-api.md

# Square Setup for API Calls (What We Did)

This document summarizes **all the steps taken to make a brand-new Square account ready for API calls**, specifically for creating appointments via the Bookings API.

This is intentionally **prototype-level**, not production-grade.

---

## 1. Created a Square Account
- Signed up for a new Square account
- Logged into the Square Dashboard at:
  https://squareup.com/dashboard

---

## 2. Added a Location
Square requires **at least one location**.

Steps:
1. Go to **Settings → Business → Locations**
2. Click **Add location**
3. Filled minimal required fields:
   - Name
   - Address (any valid address)
   - Timezone
4. Saved the location

Result:
- Location created (used later via API)

---

## 3. Enabled Square Appointments (Bookings)
Bookings must be explicitly activated.

Steps:
1. Go to **Appointments**
2. Click **Set up appointments** (or similar)
3. Accepted defaults

Result:
- Booking system enabled
- Empty calendar became visible

---

## 4. Reactivated Booking Site
Square disables bookings by default.

Steps:
1. Navigate to:
   `/dashboard/appointments/business/settings`
2. Click **Reactivate booking site**

Important:
- This is required even for API-only usage
- Does NOT make the business public
- Enables both UI and API booking functionality

---

## 5. Created a Service (Required)
Square bookings **cannot exist without a service**.

Steps:
1. Go to **Appointments → Services**
2. Click **Create service**
3. Minimal configuration:
   - Name (e.g. “Test Barber Shop”)
   - Duration (30 minutes)
   - Price ($0)
   - Assign to location
   - Assign staff member
4. Save

Result:
- Service stored internally as a Catalog ITEM + ITEM_VARIATION

---

## 6. Created / Confirmed a Staff Member
Bookings require a bookable staff member.

Steps:
1. Go to **Appointments → Staff**
2. Created or used default staff
3. Assigned staff to the service
4. Set working hours (Mon–Fri, 9–5)

Result:
- Staff has a `team_member_id`
- `is_bookable = true`

---

## 7. Accessed Square Developer Console
API access requires a Developer Application.

Steps:
1. Visited:
   https://developer.squareup.com/apps
2. Signed in with the same Square account
3. Created a new application:
   - Name: `test barber shop`

---

## 8. Obtained API Credentials
From the Developer Application:

Steps:
1. Opened **Credentials**
2. Copied **Production Access Token**
   (Sandbox was available but Production was used to see real calendar results)

Result:
- Access token used for all API calls

---

## Square Is Now Ready for API Calls
At this point:
- Location exists
- Appointments enabled
- Booking site active
- Service exists
- Staff exists
- Developer app created
- Access token available

The Square account is now fully ready to create bookings via API.


++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++++       

# square-create-booking-via-api.md

# Creating a Booking via Square API (Exact Steps & Commands)

This document summarizes **all environment variables, API calls, and commands** used to successfully create a booking on the Square calendar.

---

1. Environment Variables
export BASE="https://connect.squareup.com"
export VER="2026-01-22"
export SQUARE_TOKEN="YOUR_PRODUCTION_ACCESS_TOKEN"

2. Get Location ID
curl -s "$BASE/v2/locations" \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER"

LOCATION_ID = LPMN0EJTYY6ZG
export LOCATION_ID="LPMN0EJTYY6ZG"

3. Get Team Member (Staff) ID
curl -s "$BASE/v2/bookings/team-member-booking-profiles?bookable_only=true" \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER"

TEAM_MEMBER_ID = TMEQTO3a4Q6cG_nz
export TEAM_MEMBER_ID="TMEQTO3a4Q6cG_nz"

4. Get Service Variation ID & Version
curl -s "$BASE/v2/catalog/list?types=ITEM" \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER"

SERVICE_VARIATION_ID = 5E2UGCJSA5HPYMVIQK4PMLT4
SERVICE_VARIATION_VERSION = 1770508501287
export SERVICE_VARIATION_ID="5E2UGCJSA5HPYMVIQK4PMLT4"
export SERVICE_VARIATION_VERSION=1770508501287

5. Create a Customer
curl -s "$BASE/v2/customers" \
  -X POST \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER" \
  -H "Content-Type: application/json" \
  -d '{
    "given_name": "Test",
    "family_name": "Patient",
    "phone_number": "+13105551234"
  }'

curl -s https://connect.squareup.com/v2/customers \
  -X POST \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: 2026-01-22" \
  -H "Content-Type: application/json" \
  -d '{
    "given_name": "Alex",
    "family_name": "Smith",
    "email_address": "alex@example.com",
    "phone_number": "+14155550123",
    "birthday": "1990-04-15",
    "address": {
      "address_line_1": "123 Main St",
      "locality": "Boston",
      "administrative_district_level_1": "MA",
      "postal_code": "02110",
      "country": "US"
    },
    "note": "VIP customer"
  }'


CUSTOMER_ID = X24GEXBRFNGGM0R14DRCV65YF0
export CUSTOMER_ID="X24GEXBRFNGGM0R14DRCV65YF0"

6. Search Availability
curl -s "$BASE/v2/bookings/availability/search" \
  -X POST \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER" \
  -H "Content-Type: application/json" \
  -d "{
    \"query\": {
      \"filter\": {
        \"location_id\": \"$LOCATION_ID\",
        \"start_at_range\": {
          \"start_at\": \"2026-02-09T09:00:00-05:00\",
          \"end_at\":   \"2026-02-09T17:00:00-05:00\"
        },
        \"segment_filters\": [
          {
            \"service_variation_id\": \"$SERVICE_VARIATION_ID\",
            \"team_member_id_filter\": { \"any\": [\"$TEAM_MEMBER_ID\"] }
          }
        ]
      }
    }
  }"

START_AT = 2026-02-09T14:00:00Z
export START_AT="2026-02-09T14:00:00Z"

7. Create the Booking
curl -s "$BASE/v2/bookings" \
  -X POST \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER" \
  -H "Content-Type: application/json" \
  -d "{
    \"booking\": {
      \"location_id\": \"$LOCATION_ID\",
      \"start_at\": \"$START_AT\",
      \"customer_id\": \"$CUSTOMER_ID\",
      \"appointment_segments\": [{
        \"team_member_id\": \"$TEAM_MEMBER_ID\",
        \"service_variation_id\": \"$SERVICE_VARIATION_ID\",
        \"service_variation_version\": $SERVICE_VARIATION_VERSION
      }]
    }
  }"

{
  "booking": {
    "id": "o1mucplzabj5kr",
    "status": "ACCEPTED",
    "source": "API",
    "start_at": "2026-02-09T14:00:00Z"
  }
}


Next steps

A) List bookings for the day (API verification)

curl -s "$BASE/v2/bookings?start_at_min=2026-02-09T00:00:00Z&start_at_max=2026-02-10T00:00:00Z" \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER"

B) Cancel (useful for your receptionist)

- without reason
curl -s "$BASE/v2/bookings/$BOOKING_ID/cancel" \
  -X POST \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER"




C) Reschedule

curl -s "$BASE/v2/bookings/$BOOKING_ID" \
  -X PUT \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER" \
  -H "Content-Type: application/json" \
  -d "{
    \"booking\": {
      \"id\": \"$BOOKING_ID\",
      \"location_id\": \"$LOCATION_ID\",
      \"start_at\": \"NEW_START_AT_IN_Z\",
      \"customer_id\": \"$CUSTOMER_ID\",
      \"appointment_segments\": [{
        \"team_member_id\": \"$TEAM_MEMBER_ID\",
        \"service_variation_id\": \"$SERVICE_VARIATION_ID\",
        \"service_variation_version\": $SERVICE_VARIATION_VERSION
      }]
    }
  }"


### Turn this into a “voice receptionist” minimal backend (clean + reliable)

For an MVP, hardcode the static IDs you just discovered (or store them once):

LOCATION_ID

SERVICE_VARIATION_ID, SERVICE_VARIATION_VERSION

default TEAM_MEMBER_ID

Then per call you do:

Find/create customer (by phone)

Search availability for the requested day

Choose slot (exact match or nearest)

Create booking

Read back confirmation in local time

If you want, I’ll sketch the smallest Node/Python function that takes:
{phone, name, date, preferred_time} → returns {confirmed_time, booking_id}




## List customers
curl -s "$BASE/v2/customers?limit=50" \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER"

## search by phone
curl -s "$BASE/v2/customers/search" \
  -X POST \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER" \
  -H "Content-Type: application/json" \
  -d '{
    "query": {
      "filter": {
        "phone_number": { "exact": "+13105551234" }
      }
    },
    "limit": 10
  }'

curl -s "$BASE/v2/customers/search" \
  -X POST \
  -H "Authorization: Bearer $SQUARE_TOKEN" \
  -H "Square-Version: $VER" \
  -H "Content-Type: application/json" \
  -d '{
    "query": {
      "filter": {
        "phone_number": { "fuzzy": "3846" }
      }
    },
    "limit": 10
  }'

