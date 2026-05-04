# Deletion Management — Recycle Bin & Audit Log

Soft-delete + recycle bin + activity log system for the question bank. Covers
**Question**, **QuestionFolder**, and **QuestionBank** uniformly so the same
restore / purge / audit semantics apply everywhere.

---

## TL;DR

- **Delete = soft delete.** Doc gets stamped with `deletedAt`; nothing is
  removed from the database yet.
- **Cascades share a `deletionId`** so restoring a deleted bank brings
  every nested folder and question back together.
- **30-day retention** for questions and folders, then auto-purge.
  Banks are kept indefinitely.
- **Permanent delete is opt-in** from the recycle bin (typed confirm).
- **Every action lands in AuditLog** for an "who deleted what when" trail.

---

## Schema fields

Every soft-deletable model (`Question`, `QuestionFolder`, `QuestionBank`)
has these fields:

| Field             | Type            | Purpose                                                     |
|-------------------|-----------------|-------------------------------------------------------------|
| `deletedAt`       | `Date \| null`  | `null` = active. Non-null = soft-deleted (in recycle bin).  |
| `deletedBy`       | `ObjectId`      | Admin who deleted it.                                       |
| `deletionReason`  | `string \| null`| Optional free-text reason supplied at delete time.          |
| `deletionId`      | `string` (UUID) | Stamped on every doc deleted in one cascade.                |
| `purgeAfter`      | `Date \| null`  | When auto-purge will permanently remove this doc.           |

`deletionId` is the key. **Restore and permanent-delete operate on a deletion
group**, not on individual docs, so a cascade comes back as one unit.

---

## Deletion flow

### 1. Click delete in the UI

| Trigger             | Endpoint                          | Cascade target                                          |
|---------------------|-----------------------------------|---------------------------------------------------------|
| Question trash icon | `DELETE /api/questions/:id`       | Just the question.                                      |
| Folder trash icon   | `DELETE /api/folders/:id`         | Folder + every descendant folder + every question.      |
| Bank trash icon     | `DELETE /api/folders/banks/:id`   | Bank + every folder in it + every question in any of them. |

All three accept an optional `{ "reason": "..." }` body.

### 2. Backend stamps every targeted doc

```ts
{
  deletedAt: new Date(),
  deletedBy: actorId,
  deletionReason: reason ?? null,
  deletionId: <fresh-uuid>,           // SAME for every doc in this cascade
  purgeAfter: now + retention(window) // null for banks
}
```

### 3. Auto-exclude pre-find hooks hide the docs

Each model has Mongoose `pre("find" | "findOne" | "findOneAndUpdate" |
"countDocuments" | "updateMany" | "updateOne")` hooks that auto-inject
`{ deletedAt: null }` into every query. So:

- Browse, search, AI generation, evaluation, the editor — none of them
  see soft-deleted docs.
- The recycle bin queries opt in with `setOptions({ withDeleted: true })`.

There is **no need** to retrofit existing controllers; the auto-exclude
makes the rest of the app correct by default.

### 4. AuditLog row is appended

```jsonc
{
  "tenantId": "default",
  "actor": "<adminObjectId>",
  "action": "delete",
  "entityType": "folder",
  "entityId": "<folderObjectId>",
  "entityName": "Mechanics",
  "bankId": "<bankId>",
  "metadata": {
    "deletionId": "uuid-…",
    "cascade": { "folders": 4, "questions": 28 },
    "reason": "duplicate of physics > mechanics"
  }
}
```

`entityName` is captured as a snapshot so the activity feed remains
useful even after the doc is permanently purged.

---

## Restore flow

`POST /api/trash/:deletionId/restore`

```ts
// Clears trash fields on EVERY doc with this deletionId across all 3 collections
{ deletedAt: null, deletedBy: null, deletionReason: null,
  deletionId: null, purgeAfter: null }
```

The whole cascade comes back together. AuditLog gets a `restore` row with
the per-collection counts.

---

## Permanent delete

`DELETE /api/trash/:deletionId` (typed-confirm "delete forever" required
in the UI)

```ts
deleteMany({ deletionId, deletedAt: { $ne: null } })
```

The `$ne: null` guard means a permanent-delete call **cannot** remove a
still-active doc by accident. Before deletion, the controller snapshots
the removed entity ids + names into the AuditLog metadata so the trail
survives the data.

---

## Auto-purge cron

`runAutoPurge()` runs **every hour** from server boot, plus once
immediately on boot:

```ts
deleteMany({ purgeAfter: { $ne: null, $lt: new Date() } })
// …on Question, QuestionFolder, QuestionBank
```

Single-process safe (`setInterval`). Multi-instance setups should gate
this behind leader election or move to BullMQ.

### Retention windows

| Entity   | Default | Override env var                          |
|----------|---------|-------------------------------------------|
| Question | 30 days | `RECYCLE_RETENTION_QUESTION_DAYS`         |
| Folder   | 30 days | `RECYCLE_RETENTION_FOLDER_DAYS`           |
| Bank     | Never   | `RECYCLE_RETENTION_BANK_DAYS` (0 = never) |

Banks default to never because they're top-level and high-value; when
you really mean to drop a bank, click "Delete forever" yourself.

---

## API surface

### Trash + audit

| Method | Path                                    | Purpose                                       |
|--------|-----------------------------------------|-----------------------------------------------|
| `GET`  | `/api/trash`                            | List trash grouped by `deletionId`. Optional `?bankId=`. |
| `POST` | `/api/trash/:deletionId/restore`        | Restore the deletion group.                   |
| `DELETE` | `/api/trash/:deletionId`              | Permanently delete the deletion group.        |
| `GET`  | `/api/trash/audit-log`                  | Paginated activity feed. Filters: `bankId`, `entityType`, `action`, `actor`, `page`, `limit`. |

### Existing delete endpoints (now soft)

| Method | Path                                | What changed                                    |
|--------|-------------------------------------|------------------------------------------------|
| `DELETE` | `/api/questions/:id`              | Soft-delete + audit. Body: `{ reason? }`.      |
| `DELETE` | `/api/folders/:id`                | Cascade soft-delete + audit. Body: `{ reason? }`. |
| `DELETE` | `/api/folders/banks/:id`          | Cascade soft-delete + audit. Body: `{ reason? }`. |

---

## Trash list response shape

`GET /api/trash` returns groups, not raw docs:

```jsonc
{
  "groups": [
    {
      "deletionId": "uuid-…",
      "deletedAt": "2026-04-26T15:10:58.000Z",
      "deletedBy": { "name": "Shreya Sawarn", "email": "shreya32916@gmail.com" },
      "reason": "duplicate",
      "purgeAfter": "2026-05-26T15:10:58.000Z",
      "headline": { "type": "bank", "id": "…", "name": "Class 10" },
      "counts": { "banks": 1, "folders": 4, "questions": 28 },
      "items": [ /* every doc in the cascade with type+id+name */ ]
    }
  ],
  "totals": { "banks": 1, "folders": 4, "questions": 28 }
}
```

`headline` priority: bank > folder > question. The UI uses it as the
row title; the `items` array drives the expandable detail.

---

## Audit log

Schema (`models/AuditLog.ts`):

| Field         | Notes                                                       |
|---------------|-------------------------------------------------------------|
| `tenantId`    | Indexed for tenant-scoped feeds.                            |
| `actor`       | Admin who acted. Indexed.                                   |
| `actorName`   | Snapshot for display when the admin is later removed.       |
| `action`      | `create | update | delete | restore | permanentDelete | approve | reject | statusChange | purge | bulkDelete | bulkRestore | duplicate | import | aiGenerate | evaluate` |
| `entityType`  | `question | folder | bank | tag | aiJob`                  |
| `entityId`    | `ObjectId` or string (e.g. `deletionId` for cascade actions). |
| `entityName`  | Snapshot label (idNumber, folder name, …).                  |
| `bankId`, `folderId` | Scope, indexed for filtering.                       |
| `metadata`    | Freeform; per-action shape.                                 |

**Append-only.** App code never updates or deletes log rows. A TTL
index (`AUDIT_LOG_TTL_DAYS`, default 180) drops rows past the retention
window.

Indexes: `(entityType, entityId, createdAt)` for entity history,
`(tenantId, createdAt)` for global feed, `(tenantId, action, createdAt)`
for per-action filters.

---

## Configuration (env vars)

| Variable                          | Default | Purpose                                  |
|-----------------------------------|---------|------------------------------------------|
| `RECYCLE_RETENTION_QUESTION_DAYS` | `30`    | Days a soft-deleted question survives.   |
| `RECYCLE_RETENTION_FOLDER_DAYS`   | `30`    | Days a soft-deleted folder survives.     |
| `RECYCLE_RETENTION_BANK_DAYS`     | `0`     | `0` = never auto-purge banks.            |
| `AUDIT_LOG_TTL_DAYS`              | `180`   | Days an audit-log row survives.          |

All optional. Defaults match the design intent (questions/folders short,
banks long, audit medium-long).

---

## What is NOT soft-deleted

| Entity              | Why                                                       |
|---------------------|-----------------------------------------------------------|
| AI generation jobs  | Historical records; low value. Permanent only.            |
| Question versions   | Live and die with the parent question.                    |
| Tags                | Stored as strings on questions; rename/delete updates references. No separate doc. |
| Media uploads       | Base64 lives inside the question payload. Dies with the question. |

---

## Frontend surfaces

- **`Recycle Bin` button** in the Question Bank top-right header.
- **Page** at `/dashboard/question-bank/trash` with two tabs:
  - **Recycle Bin** — grouped trash list, expand cascades, Restore +
    "Delete forever" (typed-confirm) per row.
  - **Activity Log** — color-coded action feed with filter chips,
    expandable metadata pretty-printer, pagination.
- Per-row cards in trash carry: headline name + entity-type badge,
  who-deleted-what-when, retention countdown ("Auto-purge in 27d"),
  optional reason quote, expandable list of every cascaded item.

---

## Edge cases handled

- **Permanent-delete a still-active doc**: blocked by the `deletedAt: { $ne: null }` filter on the cascade query. Physically impossible.
- **Two admins delete the same doc concurrently**: each click gets its
  own `deletionId`. The second one hits the "already deleted" check and
  returns 404. Clean.
- **Audit log fails to write**: swallowed via `logAudit`'s try/catch.
  Logging never fails the underlying action.

## Edge cases left as TODO

- **Restoring an item whose original folder was permanently purged**:
  the question restores with a dangling `folderId`. UI shows it but the
  folder is gone. Future work: snap to bank root on restore in this case.
- **Name collision on restore** (a folder with the same name was created
  in the meantime): currently surfaces a Mongo duplicate-key error.
  Future work: append "(restored)" or similar suffix.
- **Empty Trash bulk action**: not exposed yet; the API supports it
  per-cascade but a "purge everything in trash" button would be one
  loop on the client.

---

## Quick reference — what to do when…

- **I deleted something and want it back** → Recycle Bin → Restore button
- **I want to free up space** → Recycle Bin → Delete forever (typed confirm)
- **I want to see who deleted what** → Activity Log tab → filter by `delete`
- **I want to see who created / edited what** → Activity Log tab (once
  create/update logging is wired — currently only delete-related)
- **I want longer retention** → set `RECYCLE_RETENTION_*_DAYS` env vars
- **I want to disable auto-purge entirely for a type** → set its env
  retention to `0`
