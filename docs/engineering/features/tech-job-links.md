# Feature map: technician job links (`/ops/t`)

State: implemented (draft PR #504, branch `claude/eloquent-gauss-hea28h`; not merged, not deployed). No flag: the behaviour starts when it is deployed.

| Section | Content |
|---|---|
| Entry points | `tech-quick-ops` (`/ops/t`); `tech-assignment` action `reissue_link` (Jobs Board drawer); `admin-quick-ops` action `reissue_tech_link` (`/ops/q`) |
| Dependencies | `tech-quick-ops-token.js`, `quick-ops-assign.js`, `sms-outbox.js`, `tech-dispatch-privacy.js` (unchanged) |
| Data ownership | Stores `cd1-tech-quick-ops-tokens` and `cd1-tech-quick-ops-sessions`. `booking.techQuickOpsTokenHash` is authoritative for which link is current. No new booking field |
| Parameters | Link 48 h from creation; session 12 h from opening; customer details from 12 h before arrival. All unchanged |
| Flags | None |
| Tests | `tests/tech-link-lifecycle.test.js`, `tests/tech-quick-ops.test.js`, `tests/quickops-signed-link-privacy.test.js`; `tests/tech-link-postgres.test.js` (real outbox, needs PostgreSQL) |

## Business rules
- A GET (including a messaging-app preview) never spends the link. Only the "Open job" POST does, once. The browser that opened it can tap the same link again while its session lasts.
- A link or session works only while its link hash equals `booking.techQuickOpsTokenHash`. Unassign, reassign (same technician included), auction award and reissue all end the earlier ones for good.
- The booking commit comes first and the old link is revoked after it. A failed change leaves the current access as it was.
- Reissue is an admin action. It needs the current booking version and an idempotency key, keeps the assignment and pay, requires a saved technician to be active, and sends one text. Nothing is sent automatically.
- "Retry notification" re-sends an unopened, unexpired link only; otherwise it answers `link_inactive`.
- Rescheduling neither ends nor extends a link; customer details relock until 12 h before the new arrival.

## Failure handling
- Session store failure on open: 503 and the link stays unused.
- Text failure after a reissue: the new link stands and the admin can retry it. A queued text for the replaced link is closed as `superseded`; one already being sent can still arrive with a dead link.
- Sessions opened before this change carry no link hash. They are accepted only if opened after the current link was issued, and are all expired 12 h after deploy.

## Known limitations
**Early assignments need a reissue.** The link lasts 48 h and customer details unlock 12 h before arrival, so:

| When | What the technician gets | Office action |
|---|---|---|
| Assigned more than 60 h before arrival | The link expires before the details unlock | Send a new job link within 12 h of arrival |
| Link opened more than 24 h before arrival | The 12 h session ends before the details unlock | Same |
| Link opened 12 to 24 h before arrival | Details appear, but the session ends before arrival | Same, if the technician still needs the page |
| Link opened within 12 h of arrival | Works until 12 h after opening | None |

- **Freelancers have no portal access.** A freelance job (assigned by phone, no roster account) is reachable only through its link. Once that link is used on another device, expires or its session ends, only an admin can restore access, with "Send new job link".
- Saved technicians can always use `/technician.html` with their password. The portal has no self-service password reset, so a forgotten password also needs the office.
- Nothing reminds the admin to reissue, and no text is sent automatically.

## Next steps
1. Owner: approve merge and deploy (`runbooks.md`), only after F2 has concluded satisfactorily.
2. Owner decision, separate work: automatic text when customer details unlock.
3. Draft #394 overlaps this work and still holds unrelated changes; decide whether to close it.
