# Baseline at 0850cd91b

Remote: `192.168.1.253`, worktree `/var/tmp/libreserv-review`, branch `review/luna-0.0.12`.
Run: `RUSTUP_TOOLCHAIN=1.99.0 ./ci run -p luna-fast`, 2026-12-01.

## Result

- Web lane: **failed** after 853 s.
  - 305 test files passed, 1 failed, 1 skipped.
  - 3,966 tests passed, 1 failed, 45 skipped, 18 todo.
- Rust lane: **passed** when run separately with `cargo test --workspace`.
  - 2,302 lunad tests passed, 4 ignored; all other workspace crates passed;
    doc-tests empty. No Rust failures.

## Failure

`luna/web/src/dev/contract/contract.test.js > fake lunad matches lunad's response shapes > GET /s/:token`

```
$.form.questions[].config.options: `options` missing from some fake answers
$.form.questions[].config.routes: extra key `routes` (lunad never sends it)
$.form.questions[].config.amountMode: extra key `amountMode` (lunad never sends it)
$.form.questions[].config.amount: extra key `amount` (lunad never sends it)
$.form.questions[].config.currency: extra key `currency` (lunad never sends it)
$.form.questions[].config.publishableKey: extra key `publishableKey` (lunad never sends it)
$.form.questions[].v: extra key `v` (lunad never sends it)
$.form.questions[].afterSection: extra key `afterSection` (lunad never sends it)
```

The test prints ready-to-paste `known-gaps.js` entries. Do not paste them blindly:
the real fix is either the fake or the public document shaping, and the drift may
mean the responder is being handed builder-only fields or missing `options`.

## Triage

The contract fixture was last regenerated in `54c1d0a4a` on 2026-11-29, before
the forms parity waves (also 2026-11-29 through 2026-12-01). The fake scenarios
now carry builder fields that the recorded real responses predate, so this is
most likely a stale fixture, not proof of a product bug. The correct fix is a
full `./ci run -p luna` (which rewrites `lunad-responses.json`), committed
separately as `test(luna): ...`; do not paper over it with `known-gaps.js`
entries until that run has been inspected.

Mechanism: `luna/ci.sh` records the contract in `lane_check` via
`LUNA_CONTRACT_RECORD=1 cargo test`, then runs `lane_web_unit` last against the
fresh file. `luna/ci-fast.sh` runs the web tests before the Rust workspace and
never sets `LUNA_CONTRACT_RECORD`, so it cannot validate this test after a
forms-shape change. This is a fast-tier limitation, not necessarily a product
failure.

## Next

- Run the Rust lane separately.
- Compare `public_form_document` in `luna/crates/lunad/src/api/forms.rs` with
  `luna/web/src/dev/fake/` and `luna/web/src/dev/contract/lunad-responses.json`.
- Treat this as a P1 CI/test gap until proven product-only.
