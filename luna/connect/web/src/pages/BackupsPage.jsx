import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Lock, LockOpen } from "lucide-react";
import { Layout } from "../components/Layout.jsx";
import { BackupIdentityGroup } from "../components/BackupIdentityGroup.jsx";
import { Button } from "../components/ui/button.jsx";
import { Badge } from "../components/ui/badge.jsx";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card.jsx";
import { Separator } from "../components/ui/separator.jsx";
import { BackupPricingTable } from "../components/BackupPricingTable.jsx";
import { InfoHint } from "../components/ui/Tooltip.jsx";
import { CheckoutButton } from "../components/CheckoutButton.jsx";
import { UnlockCard } from "../components/cloud/UnlockCard.jsx";
import { CloudBrowser } from "../components/cloud/CloudBrowser.jsx";
import { ShareLinksCard } from "../components/cloud/ShareLinksCard.jsx";
import { StepUpCard } from "../components/cloud/StepUpCard.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { api } from "../api.js";
import { LINK_MANAGE_URL, useCheckoutReturn } from "../billing/checkout.js";
import { accountSource, deleteLunaBackups, listLunas } from "../lib/cloudSource.js";
import { unlockBackups } from "../lib/cloudUnlock.js";
import { useStepUp } from "../hooks/useStepUp.js";

function daysUntil(unixSeconds) {
  if (!unixSeconds) return null;
  return Math.max(0, Math.ceil((unixSeconds * 1000 - Date.now()) / 86400000));
}

/** Current identities first, then before a reset, then unlinked. Order inside each stays as served. */
function identityRank(luna) {
  if (luna.before_reset) return 1;
  if (!luna.linked) return 2;
  return 0;
}

function orderedLunas(lunas) {
  return [...lunas].sort((a, b) => identityRank(a) - identityRank(b));
}

/** Von Restorff — current cost stands out from pricing details. */
function MonthlyCostHighlight({ amount, creditCents = 0, lunaLabel = "" }) {
  const formatted = Number(amount || 0).toFixed(2);
  const credit = Number(creditCents || 0);
  return (
    <section
      className="rounded-large-element border-2 border-accent bg-accent/10 text-foreground px-5 py-4"
      aria-labelledby="backup-cost-heading"
      data-testid="backup-monthly-cost"
    >
      <p id="backup-cost-heading" className="font-mono text-xs">
        This month{lunaLabel ? ` for ${lunaLabel}` : ""}
      </p>
      <p className="font-mono text-3xl mt-1">${formatted}</p>
      <p className="text-sm mt-2">Estimated from your average storage so far, before tax.</p>
      {credit > 0 && (
        <p className="text-sm mt-2" data-testid="backup-credit">
          You have ${(credit / 100).toFixed(2)} in credit. It comes off your next bill.
        </p>
      )}
    </section>
  );
}

function CancelPaymentSection({ confirmCancel, setConfirmCancel, busy, onCancel, storedBytes, estimatedMonth, perLuna = false, testIdSuffix = "" }) {
  // The card only goes with the cloud copies, so turning payment off deletes them.
  const stored = Number(storedBytes || 0) > 0;
  const owed = Number(estimatedMonth || 0);
  if (!confirmCancel) {
    return (
      <section className="space-y-2" aria-labelledby="backup-actions-heading">
        <h4 id="backup-actions-heading" className="font-mono text-xs">Payment</h4>
        <Button variant="destructive" size="lg" onClick={() => setConfirmCancel(true)}>
          Turn off payment
        </Button>
      </section>
    );
  }

  return (
    <section
      className="rounded-large-element border border-error/30 bg-error/10 text-foreground px-4 py-4 space-y-3"
      data-testid={`backup-cancel-confirm${testIdSuffix}`}
      aria-labelledby="backup-cancel-heading"
    >
      <h4 id="backup-cancel-heading" className="font-mono text-sm">
        {stored
          ? perLuna
            ? "Turn off payment and delete this Luna's cloud copies?"
            : "Turn off payment and delete your cloud copies?"
          : "Turn off payment?"}
      </h4>
      {stored ? (
        <>
          <p className="text-sm leading-relaxed">
            {perLuna
              ? "This Luna's cloud copies can only stay while a card pays for them. Download anything you need first."
              : "Your cloud copies can only stay while a card pays for them. Download anything you need first."}
          </p>
          <ul className="text-sm leading-relaxed list-disc pl-5 space-y-1">
            <li>We charge this month so far to your card within about an hour: about ${owed.toFixed(2)} plus tax.</li>
            <li>{perLuna ? "We delete this Luna's cloud copies right away. This can't be undone." : "We delete every cloud copy right away. This can't be undone."}</li>
            <li>Your files on Luna stay as they are.</li>
          </ul>
        </>
      ) : (
        <p className="text-sm leading-relaxed">
          {owed > 0
            ? `Nothing is stored. We charge this month so far to your card within about an hour: about $${owed.toFixed(2)} plus tax.`
            : "Nothing is stored, so nothing is charged or deleted."}
        </p>
      )}
      <div className="flex flex-col sm:flex-row gap-2">
        <Button variant="destructive" size="lg" loading={busy} onClick={onCancel}>
          {stored ? "Charge and delete copies" : "Turn off payment"}
        </Button>
        <Button variant="outline" size="lg" onClick={() => setConfirmCancel(false)}>
          Keep payment on
        </Button>
      </div>
    </section>
  );
}

function BackupFilesCard({ me, paying, lunas, focusLunaId, reloadLunas, onNotice, chosenId, onChoose }) {
  // Decrypted backups for one Luna. Only shown while that Luna is still the chosen one.
  const [unlocked, setUnlocked] = useState(null);

  // The identity named by a "Past Lunas" link opens first.
  const focused = focusLunaId ? lunas?.find((luna) => luna.luna_id === focusLunaId) : null;
  // Otherwise a live Luna, which is still sending backups, comes before an
  // unlinked identity that only keeps them.
  const chosen = lunas?.find((luna) => luna.luna_id === chosenId) ||
    focused ||
    lunas?.find((luna) => luna.linked && !luna.before_reset) ||
    lunas?.find((luna) => !luna.before_reset) ||
    lunas?.[0] ||
    null;
  const lunaId = chosen?.luna_id || "";
  const source = useMemo(() => (lunaId ? accountSource(lunaId) : null), [lunaId]);
  const backups = unlocked && unlocked.lunaId === lunaId ? unlocked.backups : null;
  const groups = useMemo(() => orderedLunas(lunas || []), [lunas]);

  function choose(id) {
    setUnlocked(null);
    onChoose(id);
  }

  async function unlock(words) {
    const result = await unlockBackups(source, words);
    setUnlocked({ lunaId, backups: result.backups });
  }

  async function removeIdentity(id, password) {
    // A delete that fails later must not leave the last success notice standing.
    onNotice("");
    try {
      await deleteLunaBackups(id, password);
    } catch (err) {
      // A lost answer can hide a delete that already happened: 404 means they are gone.
      if (err?.status !== 404) throw err;
    }
    onNotice(`Backups for ${(lunas || []).find((luna) => luna.luna_id === id)?.name || "this Luna"} are deleted.`);
    // A decrypted list in memory belongs to the identity just deleted.
    setUnlocked((current) => (current?.lunaId === id ? null : current));
    onChoose((current) => (current === id ? "" : current));
    // The account total stays as it is on purpose: it is a month-to-date average,
    // so a later sample begins to lower it.
    await reloadLunas();
  }

  let body = null;

  if (lunas) {
    const shareCard = lunaId ? <ShareLinksCard key={lunaId} lunaId={lunaId} purgeAfter={Number(me?.backup_purge_after || 0)} /> : null;
    const shownFiles = backups ? (
      <div className="space-y-4">
        {shareCard}
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-large-element bg-secondary px-4 py-2">
          <span className="inline-flex items-center gap-2 text-sm">
            <LockOpen className="size-4" aria-hidden="true" />
            Unlocked in this browser
          </span>
          <Button variant="outline" size="sm" onClick={() => setUnlocked(null)}>
            <Lock className="size-4" aria-hidden="true" />
            Lock
          </Button>
        </div>
        <CloudBrowser source={source} backups={backups} showPrivateArea />
      </div>
    ) : (
      <div className="space-y-4">
        {shareCard}
        <UnlockCard
          description="Type your recovery phrase. It opens the backups you have access to, and your own private backups."
          onUnlock={unlock}
        />
      </div>
    );

    body = (
      <>
        {paying ? (
          <p className="text-sm leading-relaxed">
            We keep these backups and bill for storing them while payment is on. Delete a past Luna's backups to stop storing them.
          </p>
        ) : null}
        <div className="space-y-3">
          {groups.map((luna) => (
            <BackupIdentityGroup
              key={luna.luna_id}
              luna={luna}
              forceOpen={luna.luna_id === focusLunaId}
              onDelete={(password) => removeIdentity(luna.luna_id, password)}
            >
              {luna.luna_id === lunaId ? (
                shownFiles
              ) : (
                <Button variant="outline" size="sm" onClick={() => choose(luna.luna_id)}>
                  Show files
                </Button>
              )}
            </BackupIdentityGroup>
          ))}
        </div>
      </>
    );
  }

  return (
    <Card className="animate-fade-in-up" data-testid="backups-files">
      <CardHeader>
        <CardTitle>
          Your backups
          <InfoHint
            surface="secondary"
            delayMs={0}
            label="About your cloud copies"
            content="Luna encrypts your files before they leave the house. On this site, only a recovery phrase opens them."
          />
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {paying ? (
          <MonthlyCostHighlight amount={me.estimated_month} creditCents={me.credit_balance_cents} />
        ) : null}
        {body}
      </CardContent>
    </Card>
  );
}


function billingPurging(source) {
  return Number(source?.backup_purge_after || 0) > 0;
}

function billingPaying(source) {
  return Boolean(source?.has_card) && !billingPurging(source) && source?.billing_status !== "canceling";
}

/** One Luna's billing card. With no entry it is the legacy account card. */
function EntryBillingCard({ source, entryId = "", perLuna = false, lunaLabel = "this Luna", paired, hasBackups, onRefresh, error = "", onExternalError }) {
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const [localError, setLocalError] = useState("");
  const suffix = entryId ? `-${entryId}` : "";
  const reportError = (message) => {
    setLocalError(message || "");
    if (onExternalError) onExternalError(message || "");
  };
  const shownError = localError || error;
  const possessive = lunaLabel === "this Luna" ? "this Luna's" : `${lunaLabel}'s`;
  const nothingStored = Number(source?.stored_bytes || 0) === 0 && !hasBackups;
  const purgeAfter = Number(source?.backup_purge_after || 0);
  const daysLeft = daysUntil(purgeAfter);
  const purging = purgeAfter > 0;
  const paymentFailed = ["past_due", "unpaid", "incomplete"].includes(source?.billing_status);

  async function cancelPayment() {
    reportError("");
    setBusy(true);
    try {
      await api("/api/v1/billing/cancel", {
        method: "POST",
        body: entryId ? JSON.stringify({ entry_id: entryId }) : "{}",
      });
      setConfirmCancel(false);
      await onRefresh?.();
      reportError("");
    } catch (err) {
      reportError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const addCard = (
    <div className="space-y-2">
      <CheckoutButton
        kind="backup"
        returnTo="backups"
        entryId={entryId || undefined}
        className=""
        onDone={async (...args) => {
          reportError("");
          await onRefresh?.(...args);
        }}
        onError={(err) => reportError(err.message)}
      >
        Add a payment card
      </CheckoutButton>
      <p className="text-sm leading-relaxed">
        You add the card on Stripe&apos;s payment page. Your card statement shows the charge as LINK.COM.
      </p>
    </div>
  );

  const billURL = source?.payment_fix_url && source.payment_fix_url !== LINK_MANAGE_URL ? source.payment_fix_url : "";
  const updateCard = (
    <div className="space-y-2">
      <Button asChild size="lg">
        <a href={billURL || LINK_MANAGE_URL} target="_blank" rel="noreferrer" data-testid={`backup-update-card${suffix}`}>
          {billURL ? "Pay the bill" : "Update your card at link.com"}
        </a>
      </Button>
      <p className="text-sm leading-relaxed">
        {billURL
          ? "On Stripe's page you can confirm the payment with your bank or use a different card."
          : "Stripe sells cloud backup through Link, so your card is kept and changed there."}
      </p>
    </div>
  );

  if (source?.billing_status === "canceling") {
    return (
      <Card className="animate-fade-in-up" data-testid={`backups-canceling${suffix}`}>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Payment is being turned off</CardTitle>
            <Badge variant="warning">Final bill pending</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            Stripe charges this month so far to your card within about an hour. Copies for {lunaLabel} are being deleted now, and you can turn payment back on in about 10 minutes.
          </p>
          {shownError && <p className="text-sm text-error" role="alert">{shownError}</p>}
        </CardContent>
      </Card>
    );
  }

  if (purging) {
    return (
      <Card className="animate-fade-in-up" data-testid={`backups-purging${suffix}`}>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{paymentFailed ? "Payment didn't go through" : "Payment is off"}</CardTitle>
            <Badge variant="warning">{daysLeft === 0 ? "Deleting" : "Deleting soon"}</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            {nothingStored
              ? `No cloud backups are stored for ${lunaLabel}, so nothing needs downloading.`
              : daysLeft === 0
                ? `We're deleting ${possessive} cloud copies now.`
                : `We still have the cloud copies for ${lunaLabel} for ${daysLeft === 1 ? "1 more day" : `${daysLeft} more days`}. ${paymentFailed ? "Pay the bill to keep them" : `Add a card for ${lunaLabel} to keep them`}, or download anything you need before they are gone.`}
          </p>
          <Separator />
          <section className="space-y-3" aria-labelledby="backup-reactivate-heading">
            <h4 id="backup-reactivate-heading" className="font-mono text-xs">
              {paymentFailed ? "Fix the payment" : "Turn payment back on"}
            </h4>
            {paymentFailed ? (
              updateCard
            ) : (
              <>
                <BackupPricingTable />
                {addCard}
              </>
            )}
          </section>
          {shownError && <p className="text-sm text-error" role="alert">{shownError}</p>}
        </CardContent>
      </Card>
    );
  }

  if (paymentFailed && !purging) {
    return (
      <Card className="animate-fade-in-up" data-testid={`backups-pastdue${suffix}`}>
        <CardHeader>
          <CardTitle>Payment didn&apos;t go through</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            The last cloud backup payment for {lunaLabel} didn&apos;t go through.
          </p>
          {updateCard}
          {shownError && <p className="text-sm text-error" role="alert">{shownError}</p>}
        </CardContent>
      </Card>
    );
  }

  if (!source?.has_card) {
    return (
      <Card className="animate-fade-in-up" data-testid={`backups-gated${suffix}`}>
        <CardHeader>
          <CardTitle>Add a payment card</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            Add a payment card for {lunaLabel} so we can store a cloud backup of your files off-site.
          </p>
          <BackupPricingTable />
          <Separator />
          {addCard}
          {shownError && <p className="text-sm text-error" role="alert">{shownError}</p>}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="animate-fade-in-up" data-testid={`backups-open${suffix}`}>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>Cloud backup</CardTitle>
          <Badge variant="success">Payment on</Badge>
        </div>
      </CardHeader>
      <CardContent className="space-y-5">
        {hasBackups ? null : (
          <p className="text-sm leading-relaxed">
            {paired
              ? "On Luna, choose folders or a whole drive to back up."
              : "Link a Luna first, then on Luna choose folders or a whole drive to back up."}
          </p>
        )}
        <BackupPricingTable />
        <Separator />
        <CancelPaymentSection
          confirmCancel={confirmCancel}
          setConfirmCancel={setConfirmCancel}
          busy={busy}
          onCancel={cancelPayment}
          storedBytes={source.stored_bytes}
          estimatedMonth={source.estimated_month}
          perLuna={perLuna}
          testIdSuffix={suffix}
        />
        {shownError && <p className="text-sm text-error" role="alert">{shownError}</p>}
      </CardContent>
    </Card>
  );
}

function entryBillingSource(entry) {
  return {
    billing_status: entry.billing_status,
    has_card: entry.has_card,
    backup_purge_after: entry.backup_purge_after,
    estimated_month: entry.estimated_month,
    credit_balance_cents: entry.credit_balance_cents,
    stored_bytes: entry.stored_bytes,
    payment_fix_url: entry.payment_fix_url,
  };
}

/** Cloud identities grouped under each Luna entry, plus a final entry-less group. */
function entryGroupsFor(me, lunas) {
  const entries = (Array.isArray(me?.lunas) ? me.lunas : []).filter(Boolean);
  if (!entries.length) return null;
  const groups = entries.map((entry, index) => ({
    key: entry.entry_id || entry.device_id || `entry-${index}`,
    entry,
    identities: entry.entry_id
      ? (lunas || []).filter((luna) => luna.entry_id === entry.entry_id)
      : [],
  }));
  const known = new Set(entries.map((entry) => entry.entry_id).filter(Boolean));
  const entryless = (lunas || []).filter((luna) => !luna.entry_id || !known.has(luna.entry_id));
  // One section per entry-less identity: lumping past Lunas under the first
  // identity name would attribute one Luna backups to another.
  for (const luna of entryless) {
    groups.push({ key: `identity-${luna.luna_id}`, entry: null, identities: [luna] });
  }
  return groups;
}

function entryGroupTitle(group, index = 0) {
  const { entry, identities } = group;
  if (!entry) return identities[0]?.name || `Luna ${index + 1}`;
  if (entry.name) return entry.name;
  if (entry.hostname) return entry.hostname.split(".")[0] || entry.hostname;
  return identities[0]?.name || `Luna ${index + 1}`;
}

/** Short label naming one Luna entry in billing copy. */
function entryLabel(entry) {
  if (!entry) return "this Luna";
  if (entry.name) return entry.name;
  if (entry.hostname) return entry.hostname.split(".")[0] || entry.hostname;
  return "this Luna";
}

/**
 * Per-Luna groups with one shared unlock: choosing another Luna's files locks
 * the Luna that was open, exactly as identities did in the single files card.
 */
function GroupedBackups({ groups, focusLunaId, reloadLunas, onNotice, paired, onRefresh, showFiles = true }) {
  const [unlocked, setUnlocked] = useState(null);
  const [chosenId, setChosenId] = useState("");
  const allIdentities = groups.flatMap((group) => group.identities);
  const focused = focusLunaId ? allIdentities.find((luna) => luna.luna_id === focusLunaId) : null;
  const chosen = allIdentities.find((luna) => luna.luna_id === chosenId)
    || focused
    || allIdentities.find((luna) => luna.linked && !luna.before_reset)
    || allIdentities.find((luna) => !luna.before_reset)
    || allIdentities[0]
    || null;
  const lunaId = chosen?.luna_id || "";
  const chosenGroup = groups.find((group) => group.identities.some((luna) => luna.luna_id === lunaId));
  const source = lunaId ? accountSource(lunaId) : null;
  const backups = unlocked && unlocked.lunaId === lunaId ? unlocked.backups : null;

  function choose(id) {
    setUnlocked(null);
    setChosenId(id);
  }

  async function unlock(words) {
    const result = await unlockBackups(source, words);
    setUnlocked({ lunaId, backups: result.backups });
  }

  async function removeIdentity(id, password) {
    onNotice("");
    try {
      await deleteLunaBackups(id, password);
    } catch (err) {
      if (err?.status !== 404) throw err;
    }
    onNotice(`Backups for ${allIdentities.find((luna) => luna.luna_id === id)?.name || "this Luna"} are deleted.`);
    setUnlocked((current) => (current?.lunaId === id ? null : current));
    setChosenId((current) => (current === id ? "" : current));
    await reloadLunas();
  }

  const shareCard = lunaId ? (
    <ShareLinksCard key={lunaId} lunaId={lunaId} purgeAfter={Number(chosenGroup?.entry?.backup_purge_after || 0)} />
  ) : null;
  const shownFiles = backups ? (
    <div className="space-y-4">
      {shareCard}
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-large-element bg-secondary px-4 py-2">
        <span className="inline-flex items-center gap-2 text-sm">
          <LockOpen className="size-4" aria-hidden="true" />
          Unlocked in this browser
        </span>
        <Button variant="outline" size="sm" onClick={() => setUnlocked(null)}>
          <Lock className="size-4" aria-hidden="true" />
          Lock
        </Button>
      </div>
      <CloudBrowser source={source} backups={backups} showPrivateArea />
    </div>
  ) : (
    <div className="space-y-4">
      {shareCard}
      <UnlockCard
        description="Type your recovery phrase. It opens the backups you have access to, and your own private backups."
        onUnlock={unlock}
      />
    </div>
  );

  return (
    <div className="space-y-6">
      {groups.map((group, groupIndex) => {
        const { entry, identities } = group;
        const sourceForEntry = entry ? entryBillingSource(entry) : null;
        const paying = entry ? billingPaying(sourceForEntry) : false;
        const groupHasBackups = identities.some(
          (luna) => Number(luna.last_backup_at || 0) > 0 || Number(luna.size || 0) > 0,
        );
        return (
          <section key={group.key} data-testid={`backup-entry-group-${group.key}`} className="space-y-4">
            <div>
              <h2 className="font-mono text-xl">{entryGroupTitle(group, groupIndex)}</h2>
              {entry?.hostname ? (
                <p className="font-mono text-sm text-muted-foreground break-all">{entry.hostname}</p>
              ) : null}
            </div>
            {entry ? (
              <EntryBillingCard
                source={sourceForEntry}
                entryId={entry.entry_id || ""}
                perLuna
                lunaLabel={entryLabel(entry)}
                paired={paired || Boolean(entry.device_id)}
                hasBackups={groupHasBackups}
                onRefresh={onRefresh}
                error=""
                onExternalError={() => {}}
              />
            ) : null}
            {groupHasBackups && showFiles ? (
              <Card className="animate-fade-in-up" data-testid={`backups-files-${group.key}`}>
                <CardContent className="space-y-4 pt-6">
                  {paying ? (
                    <MonthlyCostHighlight amount={sourceForEntry.estimated_month} creditCents={sourceForEntry.credit_balance_cents} lunaLabel={entryLabel(entry)} />
                  ) : null}
                  {paying ? (
                    <p className="text-sm leading-relaxed">
                      We keep these backups and bill for storing them while payment is on. Delete a past Luna's backups to stop storing them.
                    </p>
                  ) : null}
                  <div className="space-y-3">
                    {orderedLunas(identities).map((luna) => (
                      <BackupIdentityGroup
                        key={luna.luna_id}
                        luna={luna}
                        forceOpen={luna.luna_id === focusLunaId}
                        onDelete={(password) => removeIdentity(luna.luna_id, password)}
                      >
                        {luna.luna_id === lunaId ? (
                          shownFiles
                        ) : (
                          <Button variant="outline" size="sm" onClick={() => choose(luna.luna_id)}>
                            Show files
                          </Button>
                        )}
                      </BackupIdentityGroup>
                    ))}
                  </div>
                </CardContent>
              </Card>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

export function BackupsTab({ me, lunas, paired, onRefresh, reloadLunas, setError, error, focusLunaId = "", stepUp }) {
  const gate = stepUp || { ready: false, steppedUp: false, refresh: async () => {} };
  const [chosenId, setChosenId] = useState("");
  // Calm, inline confirmation of a completed delete. The total is left alone on
  // purpose: it is a month-to-date average, and only a later sample starts to lower it.
  const [notice, setNotice] = useState("");
  const paying = billingPaying(me);
  // A Luna row exists as soon as it links. Only a stored snapshot means there is
  // something to open, so the backup list stays out of the way until then.
  const hasBackups = (lunas || []).some((luna) => Number(luna.last_backup_at || 0) > 0);

  const groups = entryGroupsFor(me, lunas);

  if (groups) {
    const stepUpCard = hasBackups && gate.ready && !gate.steppedUp ? <StepUpCard stepUp={gate} /> : null;
    return (
      <div className="space-y-6">
        {error ? (
          <p className="text-sm text-error" role="alert">
            {error}
          </p>
        ) : null}
        {lunas === null ? (
          <p className="text-sm text-muted-foreground" role="status">
            Loading your backups…
          </p>
        ) : null}
        {notice ? (
          <p className="text-sm" role="status" data-testid="backup-delete-notice">
            {notice}
          </p>
        ) : null}
        {stepUpCard}
        <GroupedBackups
          groups={groups}
          focusLunaId={focusLunaId}
          reloadLunas={reloadLunas}
          onNotice={setNotice}
          paired={paired}
          onRefresh={onRefresh}
          showFiles={gate.steppedUp}
        />
      </div>
    );
  }

  const filesCard = hasBackups ? (
    gate.steppedUp ? (
      <BackupFilesCard
        me={me}
        paying={paying}
        lunas={lunas}
        focusLunaId={focusLunaId}
        reloadLunas={reloadLunas}
        onNotice={setNotice}
        chosenId={chosenId}
        onChoose={setChosenId}
      />
    ) : gate.ready ? (
      <StepUpCard stepUp={gate} />
    ) : null
  ) : null;

  const billingCard = (
    <EntryBillingCard
      source={me}
      paired={paired}
      hasBackups={hasBackups}
      onRefresh={onRefresh}
      error={error}
      onExternalError={setError}
    />
  );

  return (
    <div className="space-y-6">
      {notice ? (
        <p className="text-sm" role="status" data-testid="backup-delete-notice">
          {notice}
        </p>
      ) : null}
      {filesCard}
      {billingCard}
    </div>
  );
}

export default function BackupsPage() {
  const { me, refresh } = useAuth();
  const stepUp = useStepUp();
  const [searchParams] = useSearchParams();
  // "View backups" on the dashboard names the identity to open.
  const focusLunaId = searchParams.get("luna") || "";
  const [lunas, setLunas] = useState(null);
  const [paired, setPaired] = useState(true);
  const [error, setError] = useState("");
  const checkout = useCheckoutReturn(refresh);

  // Reloading after a delete leaves the account total alone on purpose: it is a
  // month-to-date average, so a later sample begins to lower it.
  const reloadLunas = useCallback(
    () =>
      listLunas()
        .then((list) => setLunas(list || []))
        .catch((err) => setError(err.message)),
    [],
  );

  useEffect(() => {
    if (!me) return;
    reloadLunas();
    api("/api/v1/account/devices")
      .then((d) => setPaired((d.devices || []).length > 0))
      .catch(() => {});
  }, [me?.id, me?.has_card, me?.backup_purge_after, reloadLunas]);

  return (
    <Layout>
      <h1 className="font-mono text-3xl mb-2">Cloud backups</h1>
      <p className="text-muted-foreground mb-8">A second place for your files if a drive fails or the house is gone.</p>
      {checkout.status === "checking" && (
        <p className="text-sm mb-6" role="status" data-testid="checkout-checking">
          Checking your payment with Stripe…
        </p>
      )}
      {checkout.status === "error" && (
        <p className="text-sm text-error mb-6" role="alert">
          {checkout.error}
        </p>
      )}
      <BackupsTab me={me} lunas={lunas} paired={paired} onRefresh={refresh} reloadLunas={reloadLunas} setError={setError} error={error} focusLunaId={focusLunaId} stepUp={stepUp} />
    </Layout>
  );
}
