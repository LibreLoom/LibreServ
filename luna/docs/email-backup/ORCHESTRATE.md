# Email backup: orchestrator instructions (OpenCode)

You are the orchestrator, running in OpenCode in this checkout (branch `worktree-email-backup`). Do NOT use the `implement-plan` skill, a workflow tool, or any dynamic workflow: there is none here, and this file replaces them. You drive the build yourself with OpenCode's `task` tool, which starts one subagent per call. Do not create worktrees or branches.

What to build is in `SWARM.md` (rules, file schema, API contract, task table). Screen details are in `UI-SPEC.md`. Read `SWARM.md` once, fully, before you start.

## Loop

1. **Wave 0 is yours.** Do it with your own tools (`SWARM.md` section 4, "Wave 0"), run `./ci check -r`, and commit. Then stop and tell the person it is done.
2. **One wave at a time.** Make one `task` call per task in the wave, all in the same message so they run in parallel, then wait for every result. Tasks in a wave never share a file, so parallel is safe. If a wave has more than 6 tasks, send them in batches of 6. The UI tasks U1 to U10 may run beside waves B to D; U11 waits for U1 to U10.
3. **The `task` prompt is fixed**, with only the id changed (general subagent):

```
You are building task <ID> of the email backup in the repo at <repo path>.
Read luna/docs/email-backup/SWARM.md sections 0 to 3, then your row in section 4
and your note in section 5 (backend tasks), or all of luna/docs/email-backup/UI-SPEC.md
(UI tasks; also open luna/docs/email-backup/ui-sketches.html for your screen).
Touch only the files your task owns. Do not commit. Do not run tests.
Run ./ci check -r once at the end. Reply with the five-line report from
SWARM.md section 0, rule 9.
```

4. **Between waves, verify; do not trust reports.** `git status --short` must list only files that wave's tasks own, and every promised file must exist and be non-empty. Run `./ci check -r` once. A failed or off-scope task goes back to a fresh `task` call with the failure text appended (at most twice); after that, fix it yourself. Then commit the wave with explicit paths (`git add <paths>`, never `-A`), message `feat(luna): <summary>`.
5. **Review UI tasks before accepting them.** Open each component and walk `UI-SPEC.md` section 9 line by line. The usual failures: a `Button` without `surface`, a hand-written class where a shared component exists, a `SettingsRow` inside an inset, a hex colour, text longer than two sentences. Send it back with the failing line quoted.
6. **Never start a test run** (`cargo test`, `vitest`, `npm test`, `./ci run`). The person decides when tests run.
7. **Stop and report** after Wave 0, after every wave, and at the end: what landed, what is blocked, what is in `NEEDS.md`. Wait for the person's go before the next wave.
