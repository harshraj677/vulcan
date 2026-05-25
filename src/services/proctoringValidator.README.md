# Proctoring audit + heartbeat — client contract

## What the server expects from Quizing

The server runs an audit on every submit via `auditProctoring()`. It
cross-checks the client-reported violations against the test's
`proctoringConfig` and against the attempt's heartbeat history. None
of the checks reject the submit — grading still happens — but they
annotate `TestAttempt.suspiciousFlags`, which the admin surfaces on
the attempt detail page.

This document is the contract Quizing needs to fulfil so genuine
attempts don't get false-flagged.

## Heartbeat

```
POST /api/test-attempts/attempt/:attemptId/heartbeat
Authorization: Bearer <jwt>
```

No body required. Idempotent. Returns `{ ok: true }` on success.

### Cadence

- Send every **30 seconds** during the active attempt phase.
- Tolerance window: server flags a "heartbeat-gap" when the interval
  exceeds **120 seconds** (4× cadence). A single 60-second blip is
  fine — anything beyond 2 minutes counts.

### Lifecycle

- Start the timer in `useTestSession` when the test enters `ACTIVE`.
- Clear it when status moves out of `ACTIVE` (review, submitted,
  errored).
- Skip when the tab is hidden — once visibility returns and a save
  succeeds, the heartbeat resumes.
- If a heartbeat fails (network error), retry once. Don't queue:
  missing one heartbeat is a recordable signal we WANT.

### Why it's not strictly enforced

A determined cheater can fake heartbeats. The point isn't to catch
that — kiosk-mode browsers are the only real defence. The point is
to make tampering visible: a student who deletes the proctoring
listeners and submits with `violations: []` will get caught by
either `no-heartbeat` (if they also disabled the heartbeat timer)
OR `zero-violations-strict` (if they kept the timer running but
killed the rest).

## Violations

The existing `submitAttempt` body already accepts `violations: []`.
No client change needed for the audit to start working — the
server cross-checks the kinds it receives.

The server flags these kinds AS suspicious:

| Reported violation kind   | Suspicious when                                      |
|---------------------------|------------------------------------------------------|
| `fullscreen-exit`         | test config has `fullscreen: false`                  |
| `tab-blur` / `visibility-change` | config has `monitorTabSwitch: false`         |
| `copy` / `paste` / `cut`  | config has `blockCopyPaste: false`                   |
| `right-click`             | config has `blockRightClick: false`                  |

If your client ever sends a kind that the config doesn't enforce,
it's a code bug (or tampering). Audit it.

## What the admin sees

Each flag appears on `/dashboard/test-management/:testId/attempts/:attemptId`
under a red "Server-side proctoring audit flagged this attempt"
banner with a plain-English explanation. None of these flags are
sticky — clearing the underlying condition (e.g. the next attempt
has heartbeats) leaves the previous attempt's flags as a record.

## Adding a new violation kind

1. Define the kind in `constants/testEnums.ts` so submit validation
   accepts it.
2. Add the kind → required-flag mapping in
   `services/proctoringValidator.service.ts`
   `VIOLATION_KIND_TO_FLAG`.
3. Update this README + the Quizing `useProctoring` hook.
4. Add an integration test in `__tests__/proctoringAudit.integration.test.ts`.
