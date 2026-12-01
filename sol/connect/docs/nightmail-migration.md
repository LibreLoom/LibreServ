# Nightmail migration for Sol Connect (deferred)

Status: not started. Sol Connect still sends device mail through Resend.
Luna Connect moved its own site mail to Nightmail on 2026-11-30; this note
keeps the plan and the reasons Sol did not move with it.

## Why Sol is different

Luna sends only our own mail: verification links and billing notices.
Sol Connect's SMTP relay carries mail written by each device's owner and the
apps they run, so the content is not ours.

Nightmail's hosted shared pool screens every message with a classifier before
it reaches SES. It can return `422 CONTENT_REJECTED_SPAM`, it charges rejected
sends, and rejections feed a workspace-wide sender score. Their acceptable use
policy also lists "sending on behalf of third parties as a reseller or agency"
as a restricted category that needs written approval.

That is why the move waits until the relay can carry customer content safely.

## What the Luna migration established

- `luna/connect/internal/mail` is the Nightmail client: `POST
  {base_url}/v1/emails/send`, `kind: "transactional"`, a typed `APIError`
  with code and retryable, and a configurable `mail.base_url` so self-hosting
  is a config change.
- One sender resolves the key and From from the enabled `smtp` provider row
  first, then `mail.*` in yaml/env, and serves both verification and billing
  mail.
- `mail.libreloom.org` is verified in the Nightmail workspace. Keys are
  restricted to that domain; the Luna key is `luna-connect`, send and read.

## Plan when we pick it up

1. Domain: reuse `mail.libreloom.org`. Devices send as
   `username-u@mail.libreloom.org`. Create a `sol-connect` key restricted to
   that domain in the same workspace.
2. Client: `sol/connect/internal/providers/nightmail.go` with the same request
   shape and typed errors as Luna's client; delete `resend.go`.
3. Relay (`sol/connect/internal/smtp/server.go`):
   - config-driven sending domain (`smtp.sending_domain`);
   - one request per recipient, with a per-SMTP-transaction
     `Idempotency-Key`;
   - `550` for `CONTENT_REJECTED_SPAM`, `CONTENT_TOO_LARGE_TO_SCREEN`,
     `RECIPIENT_INELIGIBLE` and other permanent errors, with the code logged;
   - `451` for `429`, `5xx` and network errors;
   - our own caps below Nightmail's: 64 KiB of text and 120 link hosts;
   - rejected mail is never retried and never rerouted, which their policy
     forbids;
   - record rejections per account and pause that account after 3 in 24 hours
     (24-hour pause) or 6 (7 days), checked when the relay authenticates.
4. Portal verification mail through the same client, from
   `Sol Connect <noreply@mail.libreloom.org>`.
5. Admin provider copy and the customer pages that name the sending domain.
6. Quota check in the relay before send. The relay records usage but never
   calls `billing.CheckQuota` today; that gap is unrelated to Nightmail but
   protects the shared workspace.
7. Cutover: disable (do not delete) the Resend provider row, deploy, add the
   Nightmail row, smoke test with `success@simulator.amazonses.com`, then one
   real send. Keep the Resend row for rollback.
8. Warm-up on the shared pool: the first 500 recipients are graded and capped
   at 50 a minute until their results are in. Use our own addresses before
   customer traffic, and include one verification-style email.

## Before hosted use

Email `support@nightmail.dev` for written approval of the relay model (the
reseller/agency clause), a review path for rejected messages, and whether
`mail.libreloom.org` can be on the trusted tier. Draft:

> Hi, I'm Max Luecke from LibreLoom. We are building Sol Connect and Luna
> Connect, which are companions for home servers. We're still in development
> (nothing public yet).
>
> One of the features is that devices will send transactional emails (password
> resets, alerts, app notifications, etc.) through our relay service. The emails
> are written by the device owner and sent from mail.libreloom.org. We cap the
> volume of emails a customer can send per month.
>
> I think this might count as "sending email on behalf of third parties (for
> example as a reseller or an agency)" in your AUP (we are not a reseller). If
> so, can we get written approval?
>
> More info: https://github.com/LibreLoom/LibreServ

## Triggers to revisit

- Device email volume makes the price difference real (roughly $0.90 per 1,000
  on Resend versus $0.20 per 1,000 on hosted Nightmail).
- Resend changes pricing or terms.
- We want receiving or reply threads. Nightmail has inboxes; Resend, in our
  current setup, does not.
- Resend's bounce and complaint thresholds become a problem.

## Prerequisite on the Resend side

These are worth doing first and port to any provider:

- bounce and complaint webhooks with automatic per-account pause;
- `451` instead of `550` for transient upstream errors;
- plan quota enforcement on send;
- delete the unused per-device `CreateAPIKey` path in `resend.go`.
