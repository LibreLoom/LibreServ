# Luna decisions for the next pass

## Decided

- **Device token replacement:** local only. A new token is written on Luna and makes no Connect request. It does not change the device row, offsite identity, backups, or the account's link: the account still lists the Luna until someone unbinds it on the Connect website. It does drop the rolling credential, the saved bound fields (hostname, subdomain, tunnel) and the running tunnel, so the Luna goes offline until it pairs again. The token survives an unbind on the website and a factory reset, and recovery from revoked is started from the account after email step-up. See [connect-auth design](../connect-auth/DESIGN.md).
- **Reader removal:** removing a reader deletes their future envelopes and turns off the Luna's share link, and retained snapshots are not re-encrypted. See [offsite backup model](ARCHIVE_MODEL.md).
- **Legacy signing seeds on drives:** closed. There are no existing users (early development, per AGENTS.md), so no cleanup path is built and Luna keeps ignoring the legacy copies.
- **Conflicting public keys stored in Connect:** closed for the same reason. No repair path is built.
- **Older backups with missing published keys:** closed for the same reason. No recovery flow is built.
- **Unlink, then link again under a different account or device:** a different account or device gets a fresh offsite identity and the old backups stay under their old Luna entry until deleted; the same account and device keeps its identity.
- **Earlier offsite backups after a factory reset or database loss:** Connect lists them under the same Luna in an "Earlier setup" section, still openable with the phrase and still billed to that Luna.
- **Drive backup rediscovery after a reset:** Backups found on a drive with no local record come back paused until the owner or an Admin taps Resume, as SPEC.md says.
- **Unlink flow and billing:** unlinking on the Connect website asks whether to keep paying and keep offsite backups, or cancel billing (the existing "Turn off payment" path, one request with `cancel_billing: true`). See [the Multi-Luna plan](../multi-luna/plan.md).
- **History a newly added reader can open:** Only snapshots made from the next run on; older snapshots are never sealed to them.
- **Billing:** Connect bills exactly the way Backblaze B2 bills us: hourly-sampled average stored bytes per month, in arrears, with egress free up to 3× storage. Bytes in the 7-day delete queue stay billed until they are really deleted. A failed payment stops new uploads at once; the up-to-30-days of storage before deletion is an accepted loss, because avoiding it would mean billing in advance, which B2 doesn't do.
