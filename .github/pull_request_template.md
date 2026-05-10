## Summary
<!-- 1-3 bullets: what changed and why -->

## Companion PR
<!-- If this requires a frontend change, link the matching PR in vulcan-jignasa-admin-v2 -->
- [ ] No admin changes needed
- [ ] Linked: vulcanscodebase/vulcan-jignasa-admin-v2#???

## API changes
<!-- New/changed/removed endpoints, request/response shape changes, breaking changes -->

## Test plan
- [ ] `npm run dev` boots cleanly on port 5001
- [ ] MongoDB connects, super admin initialized
- [ ] `curl` test for affected endpoints (paste command + response)
- [ ] No regressions on `/api/admin/login`, `/api/folders/banks`, `/api/questions`

## Checklist
- [ ] Branch is rebased on latest `main`
- [ ] No `.env` or secrets committed
- [ ] No new mongo schema changes without a migration note
- [ ] Build passes (`npm run build`)
