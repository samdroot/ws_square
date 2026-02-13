# 11labs_prompt_square.md Analysis

I've read through the entire 502-line prompt. Here's my comprehensive analysis of the redundancies, structural issues, and opportunities for improvement.

---

## Summary

The prompt is well-organized but contains significant redundancy. The same rules are stated 3-6 times across different sections. When everything is marked "important" or "strict," nothing stands out, which can confuse the LLM about what truly matters.

---

## Major Redundancies Identified

### 1. "This step is important" — appears 12+ times

Lines 119, 122, 124, 126, 128, 132, 155, 173, 185, 215, 231, 362

When every step is marked important, the emphasis becomes meaningless. The LLM has no way to prioritize.

### 2. Customer lookup/confirmation rules — stated 6 different ways

| Location | What it says |
|----------|--------------|
| Line 119 | "Always ask for the phone number before making the first `searchCustomer` call" |
| Lines 124 | "Customer confirmation gating" in Tool Contract |
| Lines 169-173 | "Customer search guardrail (STRICT)" |
| Lines 177-185 | "Customer confirmed guardrail (STRICT)" |
| Lines 374-408 | Full "Customer lookup strategy" section (35 lines) |
| Lines 285-287, 317-319, 343-345 | Repeated in each conversation flow |

### 3. "Don't ask if they're new" — stated 4 times

- Line 39: "Do NOT ask 'are you new or existing?' at the start"
- Line 138: "do NOT ask 'are you a new customer?'"  
- Line 267: "Do NOT ask 'would you like me to register you?'"
- Line 403: "Do NOT ask 'are you new or existing?'"

### 4. Explicit confirmation before booking/cancel/reschedule — stated 6 times

- Line 122, 126, 129, 151, 332-333, 367-368

### 5. `checkSlot` requirement — stated 4 times

- Line 132 (Tool Contract)
- Line 157 (Availability guardrail)
- Line 300-303 (Scheduling flow)
- Line 362 (Reschedule flow)

### 6. Date resolution with `getCurrentDate()` — stated 5 times

- Line 50-51 (Tool description)
- Line 131 (Tool Contract)
- Lines 213-222 (Date resolution section)
- Lines 289-292 (Scheduling flow)
- Lines 322-323, 347-348 (Cancel/Reschedule flows)

### 7. "Offer 2-3 alternatives" — stated 4 times

- Line 141, 159, 302, 363

### 8. Reschedule barber constraint — stated 3 times

- Line 130 (Tool Contract)
- Line 146 (Repair Policy)
- Line 360 (Reschedule flow)

---

## Structural Issues

### 1. Information scattered across sections

The same concept (e.g., customer confirmation) is spread across:
- Tool Contract
- Guardrails  
- Conversation Flows
- Customer Lookup Strategy

This forces the LLM to reconcile multiple phrasings of the same rule, which can cause inconsistent behavior.

### 2. Guardrails vs Tool Contract overlap

These two sections (lines 118-132 and 148-185) cover the same ground with different wording. They could be merged.

### 3. Examples largely duplicate the flows

The Examples section (93 lines, ~18% of the document) mirrors the conversation flows step-by-step. While examples are useful, these add length without adding new information. A few edge-case examples would suffice.

### 4. Structured tool results may be unnecessary

Lines 81-116 document every possible return value. LLMs typically handle JSON responses well from tool definitions alone. This section adds 36 lines that may not improve performance.

---

## Recommendations for Shortening

### Priority 1: Consolidate duplicated rules

| Concept | Current locations | Recommendation |
|---------|-------------------|----------------|
| Customer lookup | 6 places | One canonical "Customer Lookup" section; flows reference it |
| Confirmation before action | 6 places | One rule: "NEVER call booking/cancel/reschedule tools without explicit caller confirmation" |
| `checkSlot` requirement | 4 places | State once in Tool Contract |
| Date resolution | 5 places | State once, reference from flows |

### Priority 2: Merge overlapping sections

- **Tool Contract + Guardrails → Single "Rules" section**
- **Tone + Personality → Single "Identity" section**
- **Character normalization → Move into Tools section** (it's about tool input formatting)

### Priority 3: Reduce examples

Keep 2-3 examples that cover:
1. Happy path (existing customer books)
2. Not found → register → book
3. One cancel/reschedule example

Remove examples that simply restate the flows (Examples A, D are redundant with their respective flows).

### Priority 4: Remove redundant emphasis markers

Replace "This step is important" with a tiered system:
- **MUST** — absolute requirements (booking confirmation, customer confirmation)
- **SHOULD** — best practices
- State rules once with appropriate tier

### Priority 5: Simplify conversation flows

Instead of repeating "Follow the Customer lookup strategy" in each flow, have a shared preamble:

```markdown
## All appointment workflows
1. Identify the caller using Customer Lookup
2. Call `getCurrentDate()` to resolve relative dates
3. Then follow the specific flow below
```

---

## Estimated Reduction

| Section | Current lines | Estimated after consolidation |
|---------|---------------|-------------------------------|
| Personality + Tone + Environment | ~20 | ~12 |
| Tool Contract + Guardrails | ~65 | ~30 |
| Conversation Flows | ~125 | ~80 (remove repeated lookup steps) |
| Customer Lookup Strategy | ~35 | ~20 (merge with guardrails) |
| Examples | ~93 | ~40 (keep 2-3 key examples) |
| Structured tool results | ~36 | ~0 (remove or drastically shorten) |
| **Total** | **502** | **~280-320** |

This would be a **35-45% reduction** while preserving all functional requirements.

---

## Specific Lines That Could Be Removed

If you want, I can identify the specific lines to cut or consolidate. For example:

- **Lines 169-185** (Customer search + confirmed guardrails) — redundant with lines 374-408
- **Lines 213-246** (Date resolution + formatting) — partially redundant with line 50-51 and flows
- **Lines 410-463** (Examples A, B, B2, C) — Examples B2 and C are nearly identical; A is a happy path that mirrors the scheduling flow
