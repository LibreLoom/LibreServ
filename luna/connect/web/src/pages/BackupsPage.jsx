import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { HardDrive, Lock, LockOpen } from "lucide-react";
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
import { ShareLinkButton } from "../components/cloud/ShareLinkButton.jsx";
import { ShareLinksCard } from "../components/cloud/ShareLinksCard.jsx";
import { useAuth } from "../context/AuthContext.jsx";
import { api } from "../api.js";
import { LINK_MANAGE_URL, useCheckoutReturn } from "../billing/checkout.js";
import { accountSource, deleteLunaBackups, listLunas } from "../lib/cloudSource.js";
import { unlockBackups } from "../lib/cloudUnlock.js";
import { userRecordPart } from "@libreloom/ui/lib/cloud/cloudKeys.js";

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
function MonthlyCostHighlight({ amount, creditCents = 0 }) {
  const formatted = Number(amount || 0).toFixed(2);
  const credit = Number(creditCents || 0);
  return (
    <section
      className="rounded-large-element border-2 border-accent bg-accent/10 text-foreground px-5 py-4"
      aria-labelledby="backup-cost-heading"
      data-testid="backup-monthly-cost"
    >
      <p id="backup-cost-heading" className="font-mono text-xs">
        This month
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

function EmptyStorageState({ paired }) {
  return (
    <div
      className="rounded-large-element border border-dashed border-border px-6 py-8 text-center space-y-2"
      data-testid="backup-empty-state"
    >
      <HardDrive className="mx-auto size-8 text-muted-foreground" aria-hidden="true" />
      <p className="font-mono text-sm">Nothing stored yet</p>
      <p className="text-sm leading-relaxed max-w-md mx-auto">
        {paired
          ? "On Luna, choose folders or a whole drive to back up."
          : "Link a Luna first, then on Luna choose folders or a whole drive to back up."}
      </p>
    </div>
  );
}

function CancelPaymentSection({ confirmCancel, setConfirmCancel, busy, onCancel, storedBytes, estimatedMonth }) {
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
      data-testid="backup-cancel-confirm"
      aria-labelledby="backup-cancel-heading"
    >
      <h4 id="backup-cancel-heading" className="font-mono text-sm">
        {stored ? "Turn off payment and delete your cloud copies?" : "Turn off payment?"}
      </h4>
      {stored ? (
        <>
          <p className="text-sm leading-relaxed">
            Your cloud copies can only stay while a card pays for them. Download anything you need first.
          </p>
          <ul className="text-sm leading-relaxed list-disc pl-5 space-y-1">
            <li>We charge this month so far to your card within about an hour: about ${owed.toFixed(2)} plus tax.</li>
            <li>We delete every cloud copy right away. This can't be undone.</li>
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

function BackupFilesCard({ me, paying, lunas, paired, focusLunaId, reloadLunas }) {
  const [chosenId, setChosenId] = useState("");
  // Decrypted backups for one Luna. Only shown while that Luna is still the chosen one.
  const [unlocked, setUnlocked] = useState(null);
  // Bumped after a link is created so the links list reloads.
  const [linkRefresh, setLinkRefresh] = useState(0);
  const bump = () => setLinkRefresh((n) => n + 1);
  // Calm, inline confirmation of a completed delete. The total is left alone on
  // purpose: it is a month-to-date average, and only a later sample starts to lower it.
  const [notice, setNotice] = useState("");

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
    setChosenId(id);
  }

  async function unlock(words) {
    const result = await unlockBackups(source, words);
    setUnlocked({ lunaId, backups: result.backups });
  }

  async function removeIdentity(id, password) {
    // A delete that fails later must not leave the last success notice standing.
    setNotice("");
    try {
      await deleteLunaBackups(id, password);
    } catch (err) {
      // A lost answer can hide a delete that already happened: 404 means they are gone.
      if (err?.status !== 404) throw err;
    }
    setNotice("These backups are deleted.");
    // A decrypted list in memory belongs to the identity just deleted.
    setUnlocked((current) => (current?.lunaId === id ? null : current));
    setChosenId((current) => (current === id ? "" : current));
    // The account total stays as it is on purpose: it is a month-to-date average,
    // so a later sample begins to lower it.
    await reloadLunas();
  }

  let body = null;

  if (lunas && lunas.length === 0) {
    body = <EmptyStorageState paired={paired} />;
  } else if (lunas) {
    const shownFiles = backups ? (
      <div className="space-y-4">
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
        <CloudBrowser
          source={source}
          backups={backups}
          showPrivateArea
          groupActions={(g) =>
            g.startedBy ? (
              <ShareLinkButton
                lunaId={lunaId}
                scope={{ kind: "user", value: userRecordPart(g.startedBy) }}
                label={g.name}
                onCreated={bump}
              />
            ) : null
          }
          backupActions={(b) => (
            <ShareLinkButton
              lunaId={lunaId}
              scope={{ kind: "backup", value: b.protectionId }}
              label={b.name}
              onCreated={bump}
            />
          )}
        />
        <ShareLinksCard lunaId={lunaId} backups={backups} refreshKey={linkRefresh} />
      </div>
    ) : (
      <UnlockCard
        description="Luna encrypts your backups, so names and files stay hidden until you type your recovery phrase. One phrase opens every backup you can open on this Luna."
        onUnlock={unlock}
      />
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
        {notice ? (
          <p className="text-sm" role="status" data-testid="backup-delete-notice">
            {notice}
          </p>
        ) : null}
        {body}
      </CardContent>
    </Card>
  );
}

export function BackupsTab({ me, lunas, paired, onRefresh, reloadLunas, setError, error, focusLunaId = "" }) {
  const [busy, setBusy] = useState(false);
  const [confirmCancel, setConfirmCancel] = useState(false);
  const purgeAfter = Number(me?.backup_purge_after || 0);
  const daysLeft = daysUntil(purgeAfter);
  const purging = purgeAfter > 0;
  // The "Payment on" state: a card pays and no deletion countdown is running.
  const paying = Boolean(me.has_card) && !purging && me.billing_status !== "canceling";

  async function cancelPayment() {
    setError("");
    setBusy(true);
    try {
      await api("/api/v1/billing/cancel", { method: "POST", body: "{}" });
      setConfirmCancel(false);
      await onRefresh();
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  }

  const paymentFailed = ["past_due", "unpaid", "incomplete"].includes(me?.billing_status);

  const addCard = (
    <div className="space-y-2">
      <CheckoutButton
        kind="backup"
        returnTo="backups"
        className=""
        onDone={onRefresh}
        onError={(err) => setError(err.message)}
      >
        Add a payment card
      </CheckoutButton>
      <p className="text-sm leading-relaxed">
        You add the card on Stripe&apos;s payment page. Your card statement shows the charge as LINK.COM.
      </p>
    </div>
  );

  const billURL = me?.payment_fix_url && me.payment_fix_url !== LINK_MANAGE_URL ? me.payment_fix_url : "";
  const updateCard = (
    <div className="space-y-2">
      <Button asChild size="lg">
        <a href={billURL || LINK_MANAGE_URL} target="_blank" rel="noreferrer" data-testid="backup-update-card">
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

  const filesCard = <BackupFilesCard me={me} paying={paying} lunas={lunas} paired={paired} focusLunaId={focusLunaId} reloadLunas={reloadLunas} />;

  let billingCard;

  if (me.billing_status === "canceling") {
    billingCard = (
      <Card className="animate-fade-in-up" data-testid="backups-canceling">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Payment is being turned off</CardTitle>
            <Badge variant="warning">Final bill pending</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            Stripe charges this month so far to your card within about an hour. You can turn payment back on in about 10 minutes.
          </p>
          {error && <p className="text-sm text-error">{error}</p>}
        </CardContent>
      </Card>
    );
  } else if (purging) {
    billingCard = (
      <Card className="animate-fade-in-up" data-testid="backups-purging">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>{paymentFailed ? "Payment didn't go through" : "Payment is off"}</CardTitle>
            <Badge variant="warning">{daysLeft === 0 ? "Deleting" : "Deleting soon"}</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            {daysLeft === 0
              ? "We're deleting your cloud copies now."
              : `We still have your cloud copies for ${daysLeft === 1 ? "1 more day" : `${daysLeft} more days`}. ${paymentFailed ? "Pay the bill to keep them" : "Add a card to keep them"}, or download anything you need before they are gone.`}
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
          {error && <p className="text-sm text-error">{error}</p>}
        </CardContent>
      </Card>
    );
  } else if (!me.has_card) {
    billingCard = (
      <Card className="animate-fade-in-up" data-testid="backups-gated">
        <CardHeader>
          <CardTitle>Add a payment card</CardTitle>
        </CardHeader>
        <CardContent className="space-y-5">
          <p className="text-sm leading-relaxed">
            Add a payment card so we can store a cloud backup of your files off-site.
          </p>
          <BackupPricingTable />
          <Separator />
          {addCard}
          {error && <p className="text-sm text-error">{error}</p>}
        </CardContent>
      </Card>
    );
  } else {
    billingCard = (
      <Card className="animate-fade-in-up" data-testid="backups-open">
        <CardHeader>
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Cloud backup</CardTitle>
            <Badge variant="success">Payment on</Badge>
          </div>
        </CardHeader>
        <CardContent className="space-y-5">
          <BackupPricingTable />
          <Separator />
          <CancelPaymentSection
            confirmCancel={confirmCancel}
            setConfirmCancel={setConfirmCancel}
            busy={busy}
            onCancel={cancelPayment}
            storedBytes={me.stored_bytes}
            estimatedMonth={me.estimated_month}
          />
          {error && <p className="text-sm text-error">{error}</p>}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-6">
      {filesCard}
      {billingCard}
    </div>
  );
}

export default function BackupsPage() {
  const { me, refresh } = useAuth();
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
      <BackupsTab me={me} lunas={lunas} paired={paired} onRefresh={refresh} reloadLunas={reloadLunas} setError={setError} error={error} focusLunaId={focusLunaId} />
    </Layout>
  );
}
