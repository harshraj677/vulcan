# Marks scoring system

How marks are modelled, validated, and surfaced across the Vulcan Jignasa
question bank.

## TL;DR

- Every question has a **`defaultMark`** (multiple of 0.5).
- A case study's sub-questions can each carry **`marks`** + an optional **`bonus`** flag.
- **Σ non-bonus sub-Q marks ≤ parent.defaultMark** is enforced both client-side (live tally + save block) and server-side (createQuestion + updateQuestion).
- Bonus sub-questions earn extra credit on top of the parent's marks total and don't count against the cap.
- Negative marking is a separate per-question `penalty` (0–1, fraction of marks lost on wrong answer).

## Schema

### Top-level question
```ts
{
  defaultMark: number;   // ≥ 0, multiple of 0.5, default 1
  penalty: number;       // 0–1, fraction lost on wrong answer (default 0)
  // ... rest unchanged
}
```

### Case-study sub-question
```ts
{
  type: SubQType;
  content: string;
  payload: any;
  marks?: number;        // ≥ 0, multiple of 0.5, default 1
  bonus?: boolean;       // default false — excluded from cap
  defaultMark?: number;  // legacy field, still read for back-compat
  explanation?: string;
}
```

The `marks` field is canonical. Older case studies persisted with
`defaultMark` are still read correctly — the editor and student preview
fall back to `defaultMark` when `marks` is absent.

## Validation rules

| Rule | Where | Severity |
|---|---|---|
| `defaultMark` is a non-negative multiple of 0.5 | zod schema (frontend) | hard fail |
| Sub-Q `marks` is a non-negative multiple of 0.5 | zod schema (frontend) + question.service.ts (backend) | hard fail |
| Sub-Q `bonus` is a boolean | question.service.ts (backend) | hard fail |
| Σ non-bonus sub-Q marks ≤ parent.defaultMark | live tally bar (CaseStudyBuilder), save path (CreateTab.onSubmit), validateCaseStudyMarksCap (backend) | hard fail at save, soft red highlight while editing |
| Rubric weights sum to 100 | RubricBuilder | soft warn (with one-click "Normalise to 100") |

The cap message is sourced from `marksUtils.validateMarksCap` so the
exact wording is identical across the live tally bar, the save-time
toast, the validation-issues panel, and the server's 400 response.

## Author UX surfaces

### Default Mark (Basics section)
- Standard 0.5-step number input.
- Adjacent "Use N" suggestion based on difficulty
  (`marksUtils.suggestFromDifficulty`):
  - d1 / d2 → 1 mark
  - d3 → 2 marks
  - d4 → 3 marks
  - d5 → 4 marks
- Suggestion is hidden when it equals the current value.

### Negative Mark (Basics section)
- 0–1 input with three preset chips:
  - **None** (0) — school boards (CBSE, ICSE)
  - **¼** (0.25) — NEET, JEE Main
  - **½** (0.5) — JEE Advanced
- Selected preset is highlighted; custom values stay valid.

### Case study marks tally bar
- Sticky above the sub-question list.
- Shows `Σ used / parent` with a status colour:
  - **Blue** — under-allocated (room remaining)
  - **Green** — exact match (perfectly allocated)
  - **Red** — over budget (save will block, message shown inline)
- Bonus sub-Q sum surfaces in a separate amber `+N bonus` pill.
- "Distribute evenly" button splits parent marks across non-bonus sub-Qs in 0.5 steps.

### Per-sub-Q editor row
- `MarksInput` component: clamps to non-negative, rounds to 0.5 on blur, shows an "OVER" pill when the row contributes to a cap breach (non-bonus rows only; bonus rows stay clean).
- `Bonus` checkbox pill toggles whether the row counts against the cap.
- Add Sub-Question button auto-fills the new row's marks with the remaining budget (clamped to [0.5, 5]) so a 10-mark question with no sub-Qs starts at 5, not 10.

### Rubric weights
- Live `total weight N` pill (green at 100, amber otherwise).
- "Normalise to 100" button scales and rounds weights to sum to 100 in one click.

### Student preview (case study)
- Per-sub-question header shows marks prominently with a `BONUS` pill where applicable.
- Progress dots in the right-pane header indicate which sub-Qs have answers.
- After **Finish & Grade**:
  - Per-sub-Q result card with score / max.
  - Overall result card: `cap_earned / cap_max (pct%)` with separate `+N bonus` pill, plus a per-sub-Q breakdown list.

## Helper module

[`vulcans-admin-v2/lib/marksUtils.ts`](../vulcans-admin-v2/lib/marksUtils.ts)
holds the shared math:
- `clampMark(v)` — round to 0.5, non-negative.
- `effectiveMark(row)` — `row.marks ?? 1`.
- `sumSubMarks(rows)` — Σ marks of non-bonus rows.
- `sumBonusMarks(rows)` — Σ marks of bonus rows.
- `validateMarksCap(parent, rows)` — null on OK, error string otherwise.
- `distributeEvenly(total, count)` — splits in 0.5 steps, biases extra half toward earlier rows.
- `suggestFromDifficulty(d)` — heuristic.
- `remainingBudget(parent, rows, bonus)` — Infinity when bonus or no cap; cap-minus-used otherwise.

## Bulk import

The CSV importer accepts an optional `marks` column (multiple of 0.5).
Rows with bad marks (negative, NaN, or finer than 0.5) are flagged
inline in the preview pane before the bulk-import endpoint sees them.

## Files touched in the marks rollout

```
vulcan-server-v2/
  src/services/question.service.ts      validateCaseStudy + validateCaseStudyMarksCap
  src/controllers/questionController.ts wire cap check into create + update
  docs/MARKS_SYSTEM.md                  this file

vulcans-admin-v2/
  lib/marksUtils.ts                     shared math
  lib/schemas/question.ts               zod: bonus + 0.5-step
  components/dashboard/questions/
    MarksTallyBar.tsx                   live used/cap/remaining bar
    MarksInput.tsx                      clamp-on-blur input
    CaseStudyBuilder.tsx                tally bar + MarksInput + bonus + distribute + smart default
    RubricBuilder.tsx                   weight tally + Normalise to 100
    StudentPreviewModal.tsx             per-sub-Q marks header + overall summary
    QuickAddDialog.tsx                  CSV marks column
  app/dashboard/question-bank/page.tsx  save-time block + validation-issues entry + difficulty heuristic + negative-mark presets
```
