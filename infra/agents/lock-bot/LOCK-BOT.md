# lock-bot

Scheduled supply-chain locker for LibreServ. Not a mention bot.
No pull-request reviews. No webhook. Not the deleted infra/agents/nightly harness.

Live path: clone at `/data/LibreServ` (no `/opt` bind). Container name: `lock-bot`.
Every cook force-pulls `origin/main` inside that clone, then runs
`/data/LibreServ/infra/agents/lock-bot/cook.sh`. Secrets stay in the env_file only.
Schedule: once per calendar day at 03:00 America/Los_Angeles (after the 2am Grok Bot audit).
Weekends included; supply-chain does not wait.

## What it does

1. Makes every LibreServ dependency hash-locked (lockfiles, go.sum, Cargo.lock, image digests).
2. Forensically reviews the supply chain before allowing any hash change.
3. Keeps deps up to date: patch/minor after a clean review; majors flagged, never silent.

## Secrets

Env file on the host: `/stack/compose/.secrets/lock-bot.env`

Required:
- `LOCK_BOT_TOKEN` — Forgejo token for the lock-bot user.

Optional:
- `LOCK_GITHUB_TOKEN` — if set, the wrapper exports it as `GITHUB_TOKEN` and may add a GitHub remote.
- `LOCK_WEBHOOK` — not needed. This agent is scheduled-only. No mention intake.

Do not commit the env file. Do not put tokens in the repo.

## Forgejo user

Create user `lock-bot` on the Bots team with WRITE.
Org: LibreLoom. Repo: LibreServ. Identity: lock-bot / lock-bot@plainskill.net.

## How to kick

Default is the 03:00 PT loop (`loop.sh` from the git clone). To run once now:

- `LOCK_RUN_NOW=1` on container start, then it enters the daily loop
- or `docker exec lock-bot /data/LibreServ/infra/agents/lock-bot/cook.sh`

If cook.sh fails, the loop logs and continues. It does not crash the container.

## Image and compose

Use the shared local toolchain image `localhost/atlas-bot:latest` (it already has dsh, node, go, rust, plus `fj`); keep it available while docs-bot and lock-bot run.
lock-bot does not use `fj` — `common/forgejo.sh` (shared) does REST over curl. Keep it that way.
Inspect it with: `docker image inspect localhost/atlas-bot:latest`.

Compose: `compose.yml` in this directory.
Volumes: own `lock-bot-data` at `/data` only. Never share docs-bot `/data`. No `/opt` bind.
env_file: `.secrets/lock-bot.env`. restart unless-stopped.
Do not publish 8787. Do not include docs-bot in this compose file.

## Hard no

Never privileged. Never mount the host container socket.
Never mount `/stack` except the secrets env_file.
Never take other services or ai-gateway down. Do not merge PRs. Do not start this container
from the agent box; deploy is a host operator job.
