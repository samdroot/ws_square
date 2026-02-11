# Agent Issues Log

## Issue 1: Booking inquiry asks "which one is your next visit?" with multiple bookings

**Date:** 2026-02-10
**Status:** Open

**Symptom:** When caller asks "when is my next visit?", agent retrieves two upcoming bookings and asks "which one is your next visit?" instead of simply reporting the earliest one.

**Conversation:**
```
User: hi
Agent: Hi! Welcome to District Barbers. Are you looking to book an appointment...

User: i wanted to recall when is my next visit?
Agent: Sure thing — I can check that for you. What's the best phone number on your account?

User: 3846
Agent: One moment, let me check that.
Agent: I found Test Patient — is that you?

User: yes
Agent: Got it. I see two upcoming appointments for you: Thursday, February 12th at 9:00 AM
        and Thursday, February 12th at 10:00 AM. Which one is your next visit?
```

**Root cause:**
- "Booking inquiry" was added as a one-liner in the workflow router with no detailed flow.
- LLM borrowed behavior from cancel/reschedule flows which ask "which one?" because those need the caller to choose a booking to act on.
- Booking inquiry is read-only — there's nothing to choose. The agent should just report the information.

**Fix (planned):**
- Add a dedicated **Booking inquiry flow** section with clear instructions:
  - "Next appointment" → report the earliest upcoming booking.
  - "All upcoming" → list them briefly.
  - "Past visits" → retrieve with `end_date` = today, summarize.
  - Do NOT ask "which one?" — this is informational, not an action.

---

## Issue 2: Cancel/reschedule forgets upfront time preference when multiple bookings exist

**Date:** 2026-02-10
**Status:** Open

### What’s happening (why the agent still asks “which one?”)

Your cancel/reschedule flows *do* contain this rule now:

- If **multiple bookings** and the caller already specified which one (date/time) → **match it** and **don’t re-ask**.

Yet in the “tomorrow at 12” example, the model still fell back to the generic “I see two appointments… which one?” behavior. That points to a few weak spots in the prompt that make this rule easy for the model to miss or misapply.

### Example A (problem)

```
something came up and i cant make it to my appointment tomorrow at 12
No problem — we can take care of that. What’s the best phone number on your account? If it’s easier, the last four digits are fine.

3846
One moment while I check that.

I found Test Patient — is that you?

yes
Thanks — I see you have two appointments tomorrow: one at 12:00 PM and one at 12:30 PM. Which one would you like to cancel?
```

### Example B (works better)

```
i cant make it my appointment on this friday. need to chage it
Sure — we can reschedule that for you. What’s the best phone number on your account? If it’s easier, the last four digits are fine.

3846
One moment, let me check. I found Test Patient — is that you?

yes
Got it. I see you have an appointment on Friday the 13th at 12:15 PM. Is that the one you’d like to reschedule?
```

### Pitfalls in the prompt that allow this to happen

#### Pitfall 1: The prompt never tells the agent to *retain* “target appointment constraints” across tool calls

In real use, callers “information dump” *before* identity lookup:

- intent = cancel
- target date = tomorrow
- target time = 12

But your flows don’t explicitly instruct:

- **Extract and store** `target_date_phrase` / `target_time_phrase` immediately
- **Carry them forward** through customer lookup + tool calls
- **Use them to match** returned bookings

Without explicit “remember these fields and use them later,” the model often treats early info as conversational context and then re-derives the needed details from tool results, defaulting to “ask which one.”

#### Pitfall 2: Relative dates (“tomorrow”) are not explicitly part of booking identification

You *do* have date-resolution guidance in the “Character normalization / Date resolution” section, but the cancel flow step “Identify the booking to cancel” doesn’t explicitly say:

- resolve “tomorrow/next Thursday” into `YYYY-MM-DD` **for matching**, not only for scheduling
- use the resolved date to filter bookings and then match time

So the model sees: two bookings “tomorrow” → asks “which one?” rather than “you said 12; I’ll match 12:00.”

This also explains why it “works when date is specified”: absolute dates are easier for the model to use as a matching key without doing extra reasoning.

#### Pitfall 3: Partial/ambiguous times aren’t defined as matchable keys

User says “tomorrow at 12”. The returned bookings are “12:00” and “12:30”.

Your prompt doesn’t define a **matching algorithm** for time expressions:

- “12” should normalize to “12:00” (if unambiguous)
- “around 12” could match nearest
- “12ish” could require a clarifying question
- if multiple bookings match the same hour, confirm the exact minute

Without a stated rule, the model often plays it safe by asking “which one,” even when there *is* a best match.

#### Pitfall 4: The “multiple bookings” branch is phrased as a default action, not a last resort

In both cancel and reschedule flows, you have:

- If multiple bookings and caller specified… match
- If multiple bookings and caller didn’t specify… ask which

But the *language* in the flow still emphasizes listing and asking as the typical multi-booking behavior. LLMs are pattern followers—when they see “multiple bookings → ask which,” they’ll do that unless the “match” path is extremely explicit, procedural, and repeated in a higher-authority section.

#### Pitfall 5: The key rule is located only inside the flow body, not in the highest-authority constraints

You put the new behavior inside step 3 of the cancel/reschedule flows. That helps, but the strongest enforcement locations are:

- **Tool Contract**
- **Booking identification gating** rule (since it governs cancel/reschedule safety)

Right now, “Booking identification gating” says: retrieve bookings and confirm which booking—good—but it doesn’t add the crucial nuance:

- **If caller already specified date/time, do not ask “which one”; match and confirm.**

When this nuance is missing at the top, the model can comply with the gating rule while still asking “which one” unnecessarily.

#### Pitfall 6: “Booking inquiry” vs “Cancel/Reschedule” behavior bleeds together

You’re seeing the model reuse the same “disambiguation pattern” (ask which booking) across read-only inquiries and action flows. This is because the prompt doesn’t separate:

- **read-only**: “next appointment” → pick earliest, report
- **action**: cancel/reschedule → identify exact booking id, confirm

The model’s general heuristic becomes: “multiple bookings → ask which,” even when user already specified.

### What to change (conceptually, no code yet)

To make this robust, the prompt needs an explicit, repeated “target appointment matching” rule that applies to cancel/reschedule:

- **Before lookup**: capture `target_date`/`target_time` if provided
- **After bookings retrieval**: attempt deterministic match in this order:
  - exact date+time match
  - exact date match + closest time match (if user time is approximate)
  - if still ambiguous: ask a **targeted** clarification (“You said 12:00 — do you mean 12:00 or 12:30?”) rather than generic “which one?”
- **Only ask “which one?”** when user gave no target date/time at all

And it should be stated in two places:

- **Tool Contract / Booking identification gating** (global rule)
- The cancel/reschedule flows (procedural steps)
