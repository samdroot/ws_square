#!/usr/bin/env node
/**
 * Randomly populate schedule for next 5 days
 * Usage: SQUARE_TOKEN=$SQUARE_TOKEN node scripts/populate-schedule.js [--utilization=0.5] [--dry-run]
 */

const SQUARE_TOKEN = process.env.SQUARE_TOKEN || "";
const SQUARE_VERSION = "2026-01-22";
const SQUARE_BASE = "https://connect.squareup.com";

const LOCATION_ID = "LPMN0EJTYY6ZG";
const SERVICE_VARIATION_ID = "5E2UGCJSA5HPYMVIQK4PMLT4";
const SERVICE_VARIATION_VERSION = 1770508501287;

const TEAM_MEMBERS = [
  { name: "Jared", id: "TMne1LwGoHglPJxE" },
  { name: "Chris", id: "TMBpHZolwKd-HJou" },
];

const CUSTOMERS = [
  { name: "Alex Smith", id: "WS1MAYG196CPGPZ04A8V9ZVG7G" },
  { name: "Daniel", id: "RZ2TX09A5G3Q03QXDQRP8SSN38" },
  { name: "Dara Xu", id: "DPH6VD37ZTGG8NWN70Q4M3N2H0" },
  { name: "Habib", id: "N4Z2EMMYBY03RH23V7F04CTRAG" },
  { name: "Joseph Jo", id: "WXJWJW4WQAAH0Z29KPBFHXBQ8R" },
  { name: "Lucas FIN", id: "J9KZD6GN2FHGDT4MNE7J3Q6EJW" },
  { name: "Martin Lu", id: "68M5AKGDVBPAB5KAGKYMY5SPSR" },
  { name: "Robert", id: "B18AV0ZWN1524D0GGQRB78KFEW" },
  { name: "Sam Aram", id: "M09SYNYHJSWR44MJ739Z9GB87R" },
  { name: "Tom", id: "A1VQ7YWD63F8MZWTMBPNCZPRK8" },
];

// Parse args
const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const utilizationArg = args.find((a) => a.startsWith("--utilization="));
const UTILIZATION = utilizationArg ? parseFloat(utilizationArg.split("=")[1]) : 0.5;

function getNextDays(count) {
  const days = [];
  const now = new Date();
  const estOffset = -5 * 60;
  const estNow = new Date(now.getTime() + (estOffset - now.getTimezoneOffset()) * 60000);

  for (let i = 0; i < count; i++) {
    const d = new Date(estNow);
    d.setDate(d.getDate() + i);
    days.push(d.toISOString().split("T")[0]);
  }
  return days;
}

async function getAvailability(date, teamMemberId) {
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
          start_at_range: {
            start_at: `${date}T00:00:00-05:00`,
            end_at: `${date}T23:59:59-05:00`,
          },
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
  if (!response.ok) return [];

  return (data.availabilities || []).map((a) => ({
    startAt: a.start_at,
    teamMemberId: a.appointment_segments[0].team_member_id,
  }));
}

async function createBooking(customerId, startAt, teamMemberId) {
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
        customer_id: customerId,
        appointment_segments: [
          {
            team_member_id: teamMemberId,
            service_variation_id: SERVICE_VARIATION_ID,
            service_variation_version: SERVICE_VARIATION_VERSION,
          },
        ],
      },
    }),
  });

  const data = await response.json();
  return response.ok;
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function main() {
  if (!SQUARE_TOKEN) {
    console.error("Error: SQUARE_TOKEN not set");
    process.exit(1);
  }

  console.log(DRY_RUN ? "=== DRY RUN ===" : "=== POPULATING SCHEDULE ===");
  console.log(`Utilization: ${(UTILIZATION * 100).toFixed(0)}%`);
  console.log(`Days: 5\n`);

  const days = getNextDays(5);
  let totalBooked = 0;
  let totalSlots = 0;
  let errors = 0;

  for (const date of days) {
    console.log(`\n--- ${date} ---`);

    // Get all available slots for both barbers
    const allSlots = [];
    for (const barber of TEAM_MEMBERS) {
      const slots = await getAvailability(date, barber.id);
      for (const slot of slots) {
        allSlots.push({ ...slot, barberName: barber.name });
      }
    }

    totalSlots += allSlots.length;

    if (allSlots.length === 0) {
      console.log("  No available slots");
      continue;
    }

    // Shuffle and pick based on utilization
    const shuffled = shuffle([...allSlots]);
    const toBook = Math.floor(shuffled.length * UTILIZATION);

    console.log(`  Available: ${allSlots.length}, Booking: ${toBook}`);

    for (let i = 0; i < toBook; i++) {
      const slot = shuffled[i];
      const customer = CUSTOMERS[Math.floor(Math.random() * CUSTOMERS.length)];

      const time = new Date(slot.startAt).toLocaleTimeString("en-US", {
        hour: "numeric",
        minute: "2-digit",
        timeZone: "America/New_York",
      });

      if (DRY_RUN) {
        console.log(`  Would book: ${time} with ${slot.barberName} for ${customer.name}`);
        totalBooked++;
      } else {
        const ok = await createBooking(customer.id, slot.startAt, slot.teamMemberId);
        if (ok) {
          console.log(`  Booked: ${time} with ${slot.barberName} for ${customer.name}`);
          totalBooked++;
        } else {
          console.log(`  Failed: ${time} with ${slot.barberName}`);
          errors++;
        }
      }
    }
  }

  console.log(`\n=== SUMMARY ===`);
  console.log(`Total available slots: ${totalSlots}`);
  console.log(`Booked: ${totalBooked}`);
  console.log(`Errors: ${errors}`);
}

main().catch(console.error);
