# Bulk import system

How teachers get questions into Vulcan Jignasa in bulk, and how the
ingestion pipeline is structured.

## Why this exists

Teachers don't have JSON / Moodle XML / GIFT files lying around. They
have Word documents, Google Docs, Excel sheets, and PDFs. The bulk
import system meets them where they are and parses what they actually
have, instead of forcing them to learn an LMS-specific export format.

## The four ingestion paths

| Path | When to use | Built on |
|---|---|---|
| **Excel** (primary) | Teachers maintaining a structured question bank | xlsx (SheetJS) + `lib/excelTemplate.ts` + `lib/questionImporters.ts` |
| **Paste** | Ad-hoc questions copied from Word / Docs / chat | regex parser in `parsePasteText` |
| **PDF / Image** | Legacy paper material, past papers | existing AI Generate pipeline (`/api/questions/ai-generate`) |
| **Advanced** (JSON / CSV / Moodle XML) | Migration from another LMS | `parseFile` (legacy) + `importMoodleXml` |

The first three are exposed as the primary tabs of the Bulk Import
page and the Quick Add modal. The Advanced tab is collapsed behind a
disclosure so it doesn't distract teachers who don't need it.

## Excel format (canonical)

Headers in row 1 (case-insensitive matching). Required: **Type**,
**Question**, **Correct**.

| Column | Required | Notes |
|---|---|---|
| Type | yes | `MCQ` / `TRUE_FALSE` / `FILL_BLANK` / `NUMERICAL` (case-insensitive, dashes / `TF` / `FILL` accepted) |
| Question | yes | Plain text — the parser HTML-escapes and wraps in `<p>` |
| Option A / B / C / D | MCQ only | Up to 4 |
| Correct | yes | MCQ: `A` / `B` / `C` / `D` · TRUE_FALSE: `TRUE` / `FALSE` (or T/F/1/0/YES/NO) · FILL_BLANK: text (use `;` for alternates) · NUMERICAL: a number |
| Explanation | no | Shown to students after they answer |
| Difficulty | no | 1–5; default 3 |
| Marks | no | Multiple of 0.5; default 1 |
| Subject | no | Inherits the destination folder's subject if blank |
| Topic | no | Inherits the destination folder's topic if blank |
| Tags | no | Semicolon-separated (e.g. `jee;mechanics`) |

A second sheet named **Format guide** is shipped in the downloadable
template with one row per column carrying the same hint text.

## Paste format

Each question is a stem line followed by A/B/C/D options separated
from other questions by a blank line. The correct option is marked
with `*`, `✓`, `[x]`, or an `Answer: B` line. Q-prefix
(`Q1.` / `1)`) is stripped if present.

```
Which planet is closest to the Sun?
A) Mercury *
B) Venus
C) Earth
D) Mars
Explanation: Mercury is the innermost planet.

What is 12 × 12?
A) 120
B) 124
C) 144 ✓
D) 154
```

When the regex fails, the UI nudges the teacher toward the AI fallback
(PDF/Image tab) which calls into `/api/questions/ai-generate` with the
raw text.

## Validation pipeline

1. **Per-source parser** (`parseExcelFile` / `parsePasteText` / AI fallback)
   produces `ParsedQuestion[]` plus row-level `errors[]`.
2. **`applyCrossSourceValidation`** runs unified pre-flight checks
   (subject/topic blank, difficulty out of range, marks not a half-step)
   and removes failing rows from the ready list.
3. **Server-side bulk-import** at `POST /api/questions/bulk-import`
   re-validates and writes to Mongo. Same row-level error message wording
   as the client preview so a server-side rejection reads identically.

The dry-run flag (`dryRun: true`) on the server returns validation
results without writing — used by the Advanced tab's "Validate first"
checkbox.

## Backend contract

```
POST /api/questions/bulk-import
{
  tenantId:  string                 — multi-tenant key (default "default")
  bankId:    string                 — destination bank
  folderId?: string                 — destination folder (else bank root)
  status?:   "draft" | "ready"      — default "draft"
  dryRun?:   boolean                — only validate, don't insert
  questions: Array<{
    type:         string
    content:      string             — HTML stem
    payload:      object             — type-specific
    difficulty:   1..5
    defaultMark?: number             — multiple of 0.5, default 1
    subject:      string
    topic:        string
    subtopic?:    string
    instructions?: string            — student-facing prompt above the stem
    explanation?: string
    tags?:        string[] | string  — array OR ;/,-separated string
    bloomLevel?:  string
    source?:      string             — provenance label
  }>
}
```

Response includes `total`, `valid`, `invalid`, per-row `errors[]`, and
`created[]` (or just validation results when `dryRun=true`).

## Files involved

```
vulcans-admin-v2/
  lib/excelTemplate.ts              .xlsx generator + column defs
  lib/questionImporters.ts          parseExcelFile + parsePasteText + validation
  components/dashboard/questions/
    QuickAddDialog.tsx              modal entry — paste + CSV
  app/dashboard/question-bank/page.tsx
                                    ImportTab — Excel / Paste / PDF / Advanced

vulcan-server-v2/
  src/controllers/questionController.ts   bulkImportQuestions (POST endpoint)
  src/services/moodleXml.service.ts       Moodle XML adapter (Advanced tab)
  docs/BULK_IMPORT.md                     this file
```

## Future work

- Per-row `bonus: true` flag for Excel imports that map to case-study
  sub-questions.
- OCR pipeline for image uploads on the PDF/Image tab so a photo of a
  printed question paper can land directly without an intermediate AI
  prompt.
- Bilingual question support (Hindi second-language column on the
  Excel template).
