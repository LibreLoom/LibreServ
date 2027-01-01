import { useCallback, useEffect, useId, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { Lock, LockOpen } from "lucide-react";
import { Layout } from "../components/Layout.jsx";
import { BackupIdentityGroup } from "../components/BackupIdentityGroup.jsx";
import { Button } from "../components/ui/button.jsx";
import { Badge } from "../components/ui/badge.jsx";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card.jsx";
import { Separator } from "../components/ui/separator.jsx";
import { InlineError } from "../components/ui/inline-error.jsx";
import { InlineNotice } from "../components/ui/inline-notice.jsx";
import { PageHeader } from "../components/ui/page-header.jsx";
import { ProgressBar } from "../components/ui/progress.jsx";
import { BackupPricingTable } from "../components/BackupPricingTable.jsx";
import { CheckoutButton } from "../components/CheckoutButton.jsx";
import { UnlockCard } from "../components/offsite/UnlockCard.jsx";
import { OffsiteBrowser } from "../components/offsite/OffsiteBrowser.jsx";
import { ShareLinksCard } from "../components/offsite/ShareLinksCard.jsx";
import { StepUpCard } from "../components/offsite/StepUpCard.jsx";
import EmailConfirmAction from "../components/EmailConfirmAction.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { api } from "../api.js";
import { LINK_MANAGE_URL, useCheckoutReturn } from "../billing/checkout.js";
import { accountSource, deleteLunaBackups, listLunas } from "../lib/offsiteSource.js";
import { unlockBackups } from "../lib/offsiteUnlock.js";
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
  const headingId = useId();
  const formatted = Number(amount || 0).toFixed(2);
  const credit = Number(creditCents || 0);
  return (
    <section
      className="rounded-large-element border border-border bg-muted text-foreground px-5 py-4"
      aria-labelledby={headingId}
      data-testid="backup-monthly-cost"
    >
      <p id={headingId} className="font-mono text-xs">
        This month{lunaLabel ? ` for ${lunaLabel}` : ""}
      </p>
      <p className="font-mono text-3xl mt-1">${formatted}</p>
      <p className="text-sm mt-2">Average storage so far, before tax.</p>
      {credit > 0 && (
        <p className="text-sm mt-2" data-testid="backup-credit">
          You have ${(credit / 100).toFixed(2)} in credit, which comes off your next bill.
        </p>
      )}
    </section>
  );
}

function CancelPaymentSection({ confirmCancel, setConfirmCancel, busy, onCancel, storedBytes, estimatedMonth, perLuna = false, testIdSuffix = "", stepUp }) {
  const actionsHeadingId = useId();
  const cancelHeadingId = useId();
  // The card only goes with offsite copies, so turning payment off deletes them.
  const stored = Number(storedBytes || 0) > 0;
  const owed = Number(estimatedMonth || 0);
  if (!confirmCancel) {
    return (
      <section className="space-y-2" aria-labelledby={actionsHeadingId}>
        <h4 id={actionsHeadingId} className="font-mono text-xs">Payment</h4>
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
      aria-labelledby={cancelHeadingId}
    >
      <h4 id={cancelHeadingId} className="font-mono text-sm">
        {stored
          ? perLuna
            ? "Turn off payment and delete this Luna's offsite copies?"
            : "Turn off payment and delete your offsite copies?"
          : "Turn off payment?"}
      </h4>
      {stored ? (
        <>
          <p className="text-sm leading-relaxed">
            {perLuna
              ? "This Luna's offsite copies can only stay while a card pays for them. Download anything you need first."
              : "Your offsite copies can only stay while a card pays for them. Download anything you need first."}
          </p>
          <ul className="text-sm leading-relaxed list-disc pl-5 space-y-1">
            <li>We charge this month so far to your card within about an hour: about ${owed.toFixed(2)} plus tax.</li>
            <li>{perLuna ? "We delete this Luna's offsite copies right away. This can't be undone." : "We delete every offsite copy right away. This can't be undone."}</li>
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
      <EmailConfirmAction
        stepUp={stepUp}
        prompt="We'll email a link to confirm this browser before turning off payment."
        actionLabel={stored ? "Charge and delete copies" : "Turn off payment"}
        variant="destructive"
        onAction={onCancel}
        onCancel={() => setConfirmCancel(false)}
        cancelLabel="Keep payment on"
        disabled={busy}
      />
    </section>
  );
}

function billingPurging(source) {
  return Number(source?.backup_purge_after || 0) > 0;
}

function billingPaying(source) {
  return Boolean(source?.has_card) && !billingPurging(source) && source?.billing_status !== "canceling";
}

/** One Luna's billing card. */
function EntryBillingCard({ source, entryId = "", perLuna = false, lunaLabel = "this Luna", paired, hasBackups, onRefresh, error = "", onExternalError, stepUp }) {
  const reactivateHeadingId = useId();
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
          : "Stripe sells offsite backup through Link, so your card is kept and changed there."}
      </p>
    </div>
  );

  if (source?.billing_status === "canceling") {
    return (
      <Card data-testid={`backups-canceling${suffix}`}>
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
          {shownError && <InlineError>{shownError}</InlineError>}
        </CardContent>
      </Card>
    );
  }

  if (purging) {
    return (
      <Card data-testid={`backups-purging${suffix}`}>
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{paymentFailed ? "Payment didn't go through" : "Payment is off"}</CardTitle>
            <Badge variant="warning">{daysLeft === 0 ? "Deleting" : "Deleting soon"}</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            {nothingStored
              ? `No offsite backups are stored for ${lunaLabel}, so nothing needs downloading.`
              : daysLeft === 0
                ? `We're deleting ${possessive} offsite copies now.`
                : `We still have offsite copies for ${lunaLabel} for ${daysLeft === 1 ? "1 more day" : `${daysLeft} more days`}. ${paymentFailed ? "Pay the bill to keep them" : `Add a card for ${lunaLabel} to keep them`}, or download anything you need before they are gone.`}
          </p>
          <Separator />
          <section className="space-y-3" aria-labelledby={reactivateHeadingId}>
            <h4 id={reactivateHeadingId} className="font-mono text-xs">
              {paymentFailed ? "Fix the payment" : "Turn payment back on"}
            </h4>
            {paymentFailed ? updateCard : addCard}
          </section>
          {shownError && <InlineError>{shownError}</InlineError>}
        </CardContent>
      </Card>
    );
  }

  if (paymentFailed && !purging) {
    return (
      <Card data-testid={`backups-pastdue${suffix}`}>
        <CardHeader>
          <CardTitle>Payment didn&apos;t go through</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            The last offsite backup payment for {lunaLabel} didn&apos;t go through.
          </p>
          {updateCard}
          {shownError && <InlineError>{shownError}</InlineError>}
        </CardContent>
      </Card>
    );
  }

  if (!source?.has_card) {
    return (
      <Card data-testid={`backups-gated${suffix}`}>
        <CardHeader>
          <CardTitle>Add a payment card</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            Add a payment card for {lunaLabel} so we can store an offsite backup of your files.
          </p>
          {addCard}
          {shownError && <InlineError>{shownError}</InlineError>}
        </CardContent>
      </Card>
    );
  }

  return (
    <Card data-testid={`backups-open${suffix}`}>
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>Offsite backups</CardTitle>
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
          stepUp={stepUp}
        />
        {shownError && <InlineError>{shownError}</InlineError>}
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

/** Offsite identities grouped under each Luna entry, plus one group per entry-less identity. */
function entryGroupsFor(me, lunas) {
  const entries = (Array.isArray(me?.lunas) ? me.lunas : []).filter(Boolean);
  const identities = (Array.isArray(lunas) ? lunas : []).filter(Boolean);
  const groups = entries.map((entry, index) => ({
    key: entry.entry_id || entry.device_id || `entry-${index}`,
    entry,
    identities: entry.entry_id ? identities.filter((luna) => luna.entry_id === entry.entry_id) : [],
  }));
  const known = new Set(entries.map((entry) => entry.entry_id).filter(Boolean));
  // One section per entry-less identity: lumping past Lunas under the first
  // identity name would attribute one Luna backups to another.
  for (const luna of identities) {
    if (luna.entry_id && known.has(luna.entry_id)) continue;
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
function GroupedBackups({ groups, focusLunaId, reloadLunas, onNotice, paired, onRefresh, showFiles = true, stepUp }) {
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

  async function removeIdentity(id) {
    onNotice("");
    try {
      await deleteLunaBackups(id);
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
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-large-element bg-secondary px-4 py-2 text-secondary-foreground">
        <span className="inline-flex items-center gap-2 text-sm">
          <LockOpen className="size-4" aria-hidden="true" />
          Unlocked in this browser
        </span>
        <Button variant="outline" size="sm" onClick={() => setUnlocked(null)}>
          <Lock className="size-4" aria-hidden="true" />
          Lock
        </Button>
      </div>
      <OffsiteBrowser source={source} backups={backups} showPrivateArea />
    </div>
  ) : (
    <div className="space-y-4">
      {shareCard}
      <UnlockCard
        description="Your recovery phrase opens the backups you have access to, and your own private backups."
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
            <div className="space-y-1 border-b border-border pb-3">
              <h2 className="font-mono text-xl">{entryGroupTitle(group, groupIndex)}</h2>
              {entry?.hostname ? (
                <p className="break-all font-mono text-sm text-muted-foreground">{entry.hostname}</p>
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
                stepUp={stepUp}
              />
            ) : null}
            {groupHasBackups && showFiles ? (
              <Card data-testid={`backups-files-${group.key}`}>
                <CardContent className="space-y-4">
                  {paying ? (
                    <MonthlyCostHighlight amount={sourceForEntry.estimated_month} creditCents={sourceForEntry.credit_balance_cents} lunaLabel={entryLabel(entry)} />
                  ) : null}
                  {paying ? (
                    <p className="text-sm leading-relaxed">
                      Payment keeps these copies. Delete a past Luna&apos;s backups to stop storing them.
                    </p>
                  ) : null}
                  <div className="space-y-3">
                    {orderedLunas(identities).map((luna) => (
                      <BackupIdentityGroup
                        key={luna.luna_id}
                        luna={luna}
                        forceOpen={luna.luna_id === focusLunaId}
                        onDelete={() => removeIdentity(luna.luna_id)}
                        stepUp={stepUp}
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

export function BackupsTab({ me, lunas, paired, onRefresh, reloadLunas, error, focusLunaId = "", stepUp }) {
  const gate = stepUp || { ready: false, steppedUp: false, refresh: async () => {} };
  // Calm, inline confirmation of a completed delete. The total is left alone on
  // purpose: it is a month-to-date average, and only a later sample starts to lower it.
  const [notice, setNotice] = useState("");
  // A Luna row exists as soon as it links. Only a stored snapshot means there is
  // something to open, so the backup list stays out of the way until then.
  const hasBackups = (lunas || []).some((luna) => Number(luna.last_backup_at || 0) > 0);
  const groups = entryGroupsFor(me, lunas);
  const stepUpCard = hasBackups && gate.ready && !gate.steppedUp ? <StepUpCard stepUp={gate} /> : null;

  return (
    <div className="space-y-6">
      {error ? (
        <InlineError>{error}</InlineError>
      ) : null}
      {lunas === null ? (
        <Card data-testid="backups-loading">
          <div className="space-y-3">
            <p className="text-sm text-muted-foreground" role="status">
              Loading your backups…
            </p>
            <ProgressBar label="Loading your backups" />
          </div>
        </Card>
      ) : null}
      {notice ? (
        <InlineNotice tone="success" data-testid="backup-delete-notice">
          {notice}
        </InlineNotice>
      ) : null}
      <Card data-testid="backups-pricing">
        <CardHeader>
          <CardTitle>Pricing</CardTitle>
        </CardHeader>
        <CardContent>
          <BackupPricingTable />
        </CardContent>
      </Card>
      {stepUpCard}
      <GroupedBackups
        groups={groups}
        focusLunaId={focusLunaId}
        reloadLunas={reloadLunas}
        onNotice={setNotice}
        paired={paired}
        onRefresh={onRefresh}
        showFiles={gate.steppedUp}
        stepUp={gate}
      />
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
      <PageHeader
        title="Offsite backups"
        description="A second place for your files if a drive fails or the house is gone."
      />
      {checkout.status === "checking" && (
        <div className="mb-6 space-y-2 rounded-large-element border border-border bg-muted px-4 py-3" role="status" data-testid="checkout-checking">
          <p className="text-sm">Checking your payment with Stripe…</p>
          <ProgressBar label="Checking your payment with Stripe" />
        </div>
      )}
      {checkout.status === "error" && (
        <InlineError className="mb-6">
          {checkout.error}
        </InlineError>
      )}
      <BackupsTab me={me} lunas={lunas} paired={paired} onRefresh={refresh} reloadLunas={reloadLunas} error={error} focusLunaId={focusLunaId} stepUp={stepUp} />
    </Layout>
  );
}
