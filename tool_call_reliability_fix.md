## Evaluation of the Discussion

The discussion is generally well-reasoned and correctly identifies the core problem: **LLMs are probabilistic pattern matchers, not rule followers**. When a user says "do you have availability Friday?" and a tool called `checkSlot` exists, the model's instinct is to reach for it, regardless of what the prompt says. The discussion correctly converges on two tractable axes given ElevenLabs constraints: (2) make the tool unattractive, and (5) make the data trivially easy to use.

However, I want to be upfront about one thing the discussion dances around: **100% reliability is not achievable with prompt-only and data-shaping techniques against a probabilistic model when you have no ability to intercept tool calls**. You can get to 95-99%, but the last percentage points require architectural control. That said, you can make the failure rate negligible with the right combination of changes.

Here's my evaluation of each idea, ranked by expected impact on your specific setup:

---

### HIGH IMPACT -- Do These

**1. Add explicit `window_start` and `window_end` to the availability JSON**

This is the single highest-value change you haven't made yet. Right now your `{{availability}}` has `days` with date keys, but the model has to *enumerate* those keys and reason about whether a requested date falls within them. That's a multi-step inference that fails intermittently.

Adding two top-level ISO date strings makes the boundary check trivial for the model. Instead of "scan all keys, determine if this date is among them," it becomes "is date between X and Y?"

Server-side, this is a small change in `buildAvailabilityFromMaster`:

```javascript
{
  "tz": "America/New_York",
  "slot_minutes": 30,
  "as_of": "2026-02-21T...",
  "today": "2026-02-21",
  "window_start": "2026-02-21",
  "window_end": "2026-02-25",
  "days": { ... }
}
```

The `today` field is also important -- it anchors relative date resolution ("tomorrow", "this Friday") so the model doesn't have to parse `{{system__time}}` and then compare against key strings.

**2. Rename the tool**

`checkSlot` is a dangerously generic name. The word "check" + "slot" is exactly what the model pattern-matches to when someone asks about availability. Every time a caller says "can I get an appointment Friday?", the model sees `checkSlot` in its tool list and thinks "that's the right tool for this."

Rename it to something that encodes the precondition in the name itself:

- `fetchDateOutsideWindow`
- `checkSlot_outside_availability_window`
- `lookupUncachedDate`

The discussion suggests `checkslot_outside_prefetch_window_only` -- this is fine, though a bit long. The key is the name should make the model feel *wrong* about using it for in-window dates, without needing to read the description.

**3. Rewrite the tool description to be a hard gate, not guidance**

Your current description:

```
"FALLBACK ONLY. Call ONLY if the resolved date key is NOT present in availability.days..."
```

This is good but uses soft language relative to what the model needs. The discussion suggests something like:

> "Use only when the requested date is outside window_start and window_end in {{availability}}. If date is inside the window, answer using {{availability}}.days and do not call tools."

The improvement here is that it references `window_start`/`window_end` (a trivial comparison) instead of "date key NOT present in availability.days" (requires key enumeration). This synergizes with change #1.

**4. Add `day_index` with pre-merged, time-sorted slots per day**

This directly addresses *why* the model sometimes reaches for the tool even when data exists: uncertainty. Your current format nests slots under barber names. To answer "do you have 2 PM on Friday?", the model must:

1. Find the Friday key
2. Iterate each barber
3. Scan each barber's array for "14:00"
4. Decide if it found a match

When the model is uncertain about step 2-4 (especially under voice latency pressure), it defaults to tool use as the "safe" option. A `day_index` with a flat, sorted list of `{time, barber}` objects makes the lookup a single scan:

```javascript
"day_index": {
  "2026-02-21": {
    "total_slots": 7,
    "slots": [
      { "time": "09:00", "barber": "Chris" },
      { "time": "09:30", "barber": "Jared" },
      { "time": "10:00", "barber": "Chris" },
      ...
    ]
  }
}
```

This also makes the "offer alternatives" flow trivial -- the model can just read the next/previous entries in the sorted list rather than cross-referencing barber arrays.

---

### MODERATE IMPACT -- Worth Doing

**5. Add `next_slots` (top N soonest slots across all days)**

This handles the extremely common "what's your next available?" question without requiring the model to scan anything:

```javascript
"next_slots": [
  { "date": "2026-02-21", "time": "09:00", "barber": "Chris" },
  { "date": "2026-02-21", "time": "09:30", "barber": "Jared" },
  { "date": "2026-02-21", "time": "10:00", "barber": "Chris" },
  { "date": "2026-02-21", "time": "10:30", "barber": "Jared" },
  { "date": "2026-02-21", "time": "11:00", "barber": "Chris" }
]
```

For voice agents, "what's your earliest?" is probably 30-40% of availability queries, so having this pre-computed matters.

**6. Restructure the prompt to front-load the availability rule**

Your prompt currently has the availability rule buried in the "Tool" section, after personality, environment, and customer info. Models weight earlier instructions more heavily. Move the core decision rule to appear *immediately* before the tool definitions, and make it a short, mechanical check:

```
## Availability decision (ALWAYS do this before any tool)
1. Resolve the caller's date to YYYY-MM-DD.
2. Is this date between {{availability}}.window_start and {{availability}}.window_end?
   - YES → answer from {{availability}}.day_index[date].slots. Do NOT call any tool.
   - NO → call checkSlot_outside_availability_window({ date }).
```

This is more effective than your current step-by-step procedure because it's shorter and binary. The model doesn't have to parse a 6-step procedure -- it's one comparison.

**7. `prefetch_is_authoritative: true` flag**

The discussion suggests this as a boolean the model can treat as authoritative. I think it has marginal value on top of the other changes, but it's zero-cost to add. It gives the model one more signal that the data in context is trustworthy and doesn't need "refreshing" via a tool call.

---

### LOW IMPACT / ALREADY COVERED

**8. Self-check instruction** -- Your prompt already has this extensively. Further prompt additions have diminishing returns once you've covered the core rule from multiple angles. The structural changes (data shape + tool naming) will do more than additional prompt text at this point.

**9. Deterministic parsing outside the model** -- The discussion's idea of parsing "tomorrow at 2" in your server and feeding the model ready answers is architecturally clean but not feasible with ElevenLabs' hosted agent model. You don't control the conversation loop.

**10. Tool interception / router layer** -- Correctly identified as impossible with ElevenLabs. Skip.

---

### What the Discussion Missed

There's one issue I don't see addressed: **the `checkSlot` assignment mechanism may be encouraging tool calls**. Your tool config has:

```json
"assignments": [{ "dynamic_variable": "availability", "value_path": "." }]
```

This means calling `checkSlot` *replaces* `{{availability}}` with the response. The model may have learned (from training data or from in-context examples) that tool calls "refresh" data. If it has any doubt about whether the availability is "current," the safest move is to call the tool to get fresh data. Adding `as_of` with a recent timestamp helps, but the `window_start`/`window_end` boundaries are more definitive.

Another thing not discussed: **context window size pressure**. If your availability JSON is large (5 days x 2 barbers x many slots), it takes up tokens. If you add `day_index` AND `next_slots` AND keep the original `days` structure, you're tripling the data. Consider whether you need all three, or whether `day_index` alone (which already contains barber info per slot) is sufficient and you can drop the nested barber-keyed `days` format entirely. Less data in context = model processes it faster and more reliably.

---

### Summary: Recommended Changes in Priority Order

| Priority | Change | Where | Effort |
|----------|--------|-------|--------|
| 1 | Add `window_start`, `window_end`, `today` fields | `server_dyn.js` (`buildAvailabilityFromMaster`) | Small |
| 2 | Rename tool from `checkSlot` to `fetchDateOutsideWindow` | ElevenLabs tool config + prompt | Small |
| 3 | Rewrite tool description to reference `window_start`/`window_end` | ElevenLabs tool config | Small |
| 4 | Add `day_index` with flat sorted slot lists per day | `server_dyn.js` (`buildAvailabilityFromMaster`) | Medium |
| 5 | Add `next_slots` top-N list | `server_dyn.js` | Medium |
| 6 | Restructure prompt to front-load the binary decision rule | `11labs_prompt_dyn.md` | Small |
| 7 | Add `prefetch_is_authoritative: true` | `server_dyn.js` | Trivial |

Changes 1-3 are the highest-leverage and should be done together. They attack the root cause: the model can't easily determine "is this date in my window?" and the tool name invites usage. Changes 4-5 reduce the secondary cause: uncertainty about whether it can confidently answer from context. Change 6 repositions the rule for better model attention. Change 7 is a cheap hedge.

The honest answer is: with all of these, you'll get to ~98-99% reliability. The remaining 1-2% is inherent to probabilistic models, and the only way to close that gap completely is tool interception at the platform level. But since your server already returns from cache, that remaining 1-2% costs you only the round-trip deliberation latency, not a Square API call.
