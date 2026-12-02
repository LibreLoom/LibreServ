# Review context: Luna 0.0.12 to HEAD

Scope: `luna/v0.0.12` (5e8119744, 2026-11-29) through `0850cd91b` (2026-12-01).
145 commits, 488 files, +77,812 / -3,871. Branch `review/luna-0.0.12`.

This is a review of a rushed pile: email backup, forms parity, mail search/index,
Luna Connect share links and Nightmail, secrets-store changes, Mermaid rendering,
recents/drives fixes, mobile/desktop changes, and OS build perf. Treat the design
docs as claims to verify, not ground truth.

## Rules for review agents

- Read and grep only. Do **not** run `cargo`, `npm`, `go`, `./ci`, tests, builds,
  or any CPU-heavy command. The main agent runs those on a remote box.
- Do not edit product source. Write only the one report file assigned to you.
- Do not commit, push, rebase, or change branches.
- Use `git diff luna/v0.0.12..HEAD -- <path>` and `git log` to see what changed.
- Read `AGENTS.md`, `luna/AGENTS.md`, and the relevant design docs first.
- Prefer concrete evidence: `file:line`, commit hash, exact function name.
  Mark uncertainty instead of guessing. No generic advice.
- Plain language rules apply to product copy, not to this report; write full prose.

## Finding format (deep-review waves)

```
### R-<area>-<n>: <title>
Severity: P0 | P1 | P2 | P3
Confidence: high | medium | low
Where: path:line (commit that introduced it)
What: one paragraph.
Why it matters: impact and who can trigger it.
Evidence: code excerpt, call path, or test result.
Repro / test gap: exact steps or the missing test.
Fix sketch: smallest safe change.
```

P0 = credential leak, auth bypass, payment bypass, data loss, remote code execution.
P1 = broken core flow, corruption, serious DoS, cross-user data exposure.
P2 = edge-case bug, race, bad error, contract drift, meaningful perf issue.
P3 = architecture, copy, design, test-quality, maintainability.

## Useful docs

- `luna/docs/email-backup/DESIGN.md`
- `luna/docs/forms-parity/plan.md`
- `luna/docs/security-audit.md` (October 2026 baseline)
- `luna/docs/THIRD_PARTY_MAIL_PARSER.md`
- `luna/AGENTS.md` (forms answers follow Read, email backup invariants, Connect auth)
- `shared/ui` design rules in the root `AGENTS.md`

## Reporting

Each recon agent writes one file under `luna/docs/review/luna-0.0.12/`.
Deep-review agents will add one file per unit. The main agent dedupes into a
single ranked report and a fix queue.
