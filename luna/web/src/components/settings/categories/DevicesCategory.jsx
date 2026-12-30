import { Suspense, useEffect, useState } from "react";
import PropTypes from "prop-types";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, History, Laptop, LogOut, Plus, RefreshCw, Trash2, TriangleAlert, X } from "lucide-react";
import Button from "@libreloom/ui/components/ui/Button.jsx";
import Pill from "@libreloom/ui/components/common/Pill.jsx";
import SettingsCard from "@libreloom/ui/components/settings/SettingsCard.jsx";
import SettingsRow from "@libreloom/ui/components/settings/SettingsRow.jsx";
import ConfirmModal from "@libreloom/ui/components/cards/ConfirmModal.jsx";
import PageNotice from "@libreloom/ui/components/common/PageNotice.jsx";
import { ActionTooltipGroup } from "@libreloom/ui/components/ui/Tooltip.jsx";
import { useToast } from "@libreloom/ui/context/ToastContext.jsx";
import { ICON_SIZE } from "@libreloom/ui/lib/ui-tokens.js";
import { useSpringExpand } from "@libreloom/ui/hooks/useSpringExpand.js";
import { apiErrorMessage, deleteJson, getJson, postJson } from "../../../lib/api.js";
import { DESKTOP_APP_DOWNLOAD_URL, MOBILE_APP_DOWNLOAD_URL } from "../../../lib/appDownloads.js";
import { forgetDeviceCode, forgetDeviceCodesExcept, readDeviceCode } from "../../../lib/deviceCodes.js";
import { formatTimeOfDay } from "../../../lib/timeFormat.js";
import { useTimeFormat } from "../../../hooks/useTimeFormat.jsx";
import useNavigationIntent from "../../../hooks/useNavigationIntent.js";
import useLunaAddress from "../../../hooks/useLunaAddress.js";
import lazyWithPreload from "../../../lib/lazyWithPreload.js";
import DeviceCodePanel from "../DeviceCodePanel.jsx";

const DevicesAddModal = lazyWithPreload(() => import("./DevicesAddModal.jsx"));

export { DESKTOP_APP_DOWNLOAD_URL, MOBILE_APP_DOWNLOAD_URL };

const DEVICE_ACTIVITY_CATEGORIES = [
  "Backed up photos",
  "Backed up files",
  "Opened files",
  "Set up another app",
];

const ALLOWED_ACTIVITY = new Set(DEVICE_ACTIVITY_CATEGORIES);

function startOfLocalDay(ms) {
  const date = new Date(ms);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/** @param {number} seconds @param {number} nowMs */
function dayLabel(seconds, nowMs) {
  const ms = seconds * 1000;
  const days = Math.round((startOfLocalDay(nowMs) - startOfLocalDay(ms)) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  const date = new Date(ms);
  const options = /** @type {Intl.DateTimeFormatOptions} */ ({
    month: "short",
    day: "numeric",
  });
  if (date.getFullYear() !== new Date(nowMs).getFullYear()) options.year = "numeric";
  return date.toLocaleDateString(undefined, options);
}

/** @param {any} device @param {boolean} use12Hour @param {number} nowMs */
function formatLastUsed(device, use12Hour, nowMs) {
  if (!device.last_used_at) return "Never used";
  const time = formatTimeOfDay(device.last_used_at * 1000, use12Hour);
  const day = dayLabel(device.last_used_at, nowMs);
  const when = day === "Today" || day === "Yesterday"
    ? `${day.toLowerCase()} at ${time}`
    : `on ${day} at ${time}`;
  const where = device.last_location || "an unknown location";
  return `Last used ${when} from ${where}`;
}

/** @param {{ category: string, location?: string, used_at: number }} entry @param {boolean} use12Hour @param {number} nowMs */
function formatActivityLine(entry, use12Hour, nowMs) {
  const day = dayLabel(entry.used_at, nowMs);
  const time = formatTimeOfDay(entry.used_at * 1000, use12Hour);
  const where = entry.location ? `, from ${entry.location}` : "";
  return `${day} at ${time}: ${entry.category}${where}`;
}

/** @param {{ entries: any[] | undefined, pending: boolean, failed: boolean, nowMs: number }} props */
function ActivityPanel({ entries, pending, failed, nowMs }) {
  const { use12HourTime } = useTimeFormat();
  const rows = (Array.isArray(entries) ? entries : [])
    .filter((entry) => entry && ALLOWED_ACTIVITY.has(entry.category))
    .slice()
    .sort((a, b) => Number(b.used_at || 0) - Number(a.used_at || 0))
    .slice(0, 5);

  return (
    <div className="rounded-large-element surface-primary px-3 py-2.5 text-xs text-secondary space-y-2">
      {pending ? (
        <p>Checking recent activity...</p>
      ) : failed ? (
        <p>Couldn&apos;t load recent activity. Try again.</p>
      ) : rows.length === 0 ? (
        <p>No recent activity yet.</p>
      ) : (
        <ul className="space-y-1">
          {rows.map((entry, index) => (
            <li key={`${entry.used_at}-${entry.category}-${index}`}>
              {formatActivityLine(entry, use12HourTime, nowMs)}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

ActivityPanel.propTypes = {
  entries: PropTypes.arrayOf(PropTypes.object),
  pending: PropTypes.bool,
  failed: PropTypes.bool,
  nowMs: PropTypes.number.isRequired,
};

function DeviceRow({
  device,
  code,
  address,
  addressPending,
  nowMs,
  cancelPending,
  onReconnect,
  onDisconnect,
  onCancelPending,
}) {
  const [activityOpen, setActivityOpen] = useState(false);
  const { use12HourTime } = useTimeFormat();
  const { outerRef, innerRef } = useSpringExpand(activityOpen, { trackContent: true });
  const tzOffset = new Date().getTimezoneOffset();
  const usage = useQuery({
    queryKey: ["device-token-usage", device.id, tzOffset],
    queryFn: () => getJson(`/api/v1/device-tokens/${device.id}/usage?tz_offset_minutes=${tzOffset}`),
    enabled: activityOpen,
  });
  const connecting = Boolean(device.connecting);
  const broken = Boolean(device.needs_reconnect);
  const name = device.name || "Device";

  return (
    <li className="px-4 py-3">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="font-mono text-sm truncate">{name}</p>
            {connecting ? (
              <Pill variant="info">Connecting...</Pill>
            ) : broken ? (
              <Pill variant="warning">Needs sign in</Pill>
            ) : (
              <Pill variant="success">Connected</Pill>
            )}
          </div>
          <p className="text-xs">{formatLastUsed(device, use12HourTime, nowMs)}</p>
          {broken ? (
            <p className="text-sm">This app needs to sign in again.</p>
          ) : null}
        </div>

        {!connecting ? (
          <div className="flex items-center gap-1 shrink-0">
            {broken ? (
              <Button variant="outline" size="sm" onClick={() => onReconnect(device)}>
                <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                Reconnect
              </Button>
            ) : null}
            <ActionTooltipGroup className="flex items-center gap-1">
              <Button
                variant="ghost"
                size="iconSm"
                className={activityOpen ? "bg-primary/10" : ""}
                tooltip="Activity"
                aria-label={`${activityOpen ? "Hide" : "Show"} activity for ${name}`}
                aria-expanded={activityOpen}
                onClick={() => setActivityOpen((open) => !open)}
              >
                <History size={ICON_SIZE.md} aria-hidden="true" />
              </Button>
              <Button
                variant="ghost"
                size="iconSm"
                tooltip="Disconnect"
                aria-label={`Disconnect ${name}`}
                onClick={() => onDisconnect(device)}
              >
                <Trash2 size={ICON_SIZE.md} aria-hidden="true" />
              </Button>
            </ActionTooltipGroup>
          </div>
        ) : null}
      </div>

      {!connecting ? (
        <div
          ref={outerRef}
          aria-hidden={!activityOpen}
          inert={!activityOpen}
          className="overflow-clip"
        >
          <div ref={innerRef} className="min-h-0 overflow-clip">
            <div className="mt-2">
              <ActivityPanel
                entries={usage.data}
                pending={activityOpen && usage.isPending}
                failed={activityOpen && usage.isError}
                nowMs={nowMs}
              />
            </div>
          </div>
        </div>
      ) : null}

      {connecting && code ? (
        <div className="mt-3 space-y-2">
          <DeviceCodePanel
            code={code}
            address={address}
            pendingAddress={addressPending}
            showQr
          />
          <div className="flex justify-end">
            <Button
              variant="outline"
              size="sm"
              loading={cancelPending}
              onClick={() => onCancelPending(device)}
            >
              <X size={ICON_SIZE.sm} aria-hidden="true" />
              Cancel
            </Button>
          </div>
        </div>
      ) : null}

      {connecting && !code ? (
        <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
          <p className="text-secondary text-xs">
            If it didn&apos;t connect, cancel and add it again.
          </p>
          <Button
            variant="outline"
            size="sm"
            loading={cancelPending}
            onClick={() => onCancelPending(device)}
          >
            <X size={ICON_SIZE.sm} aria-hidden="true" />
            Cancel
          </Button>
        </div>
      ) : null}
    </li>
  );
}

DeviceRow.propTypes = {
  device: PropTypes.shape({
    id: PropTypes.string.isRequired,
    name: PropTypes.string,
    last_used_at: PropTypes.number,
    last_location: PropTypes.string,
    connecting: PropTypes.bool,
    needs_reconnect: PropTypes.bool,
  }).isRequired,
  code: PropTypes.string,
  address: PropTypes.string,
  addressPending: PropTypes.bool,
  nowMs: PropTypes.number.isRequired,
  cancelPending: PropTypes.bool,
  onReconnect: PropTypes.func.isRequired,
  onDisconnect: PropTypes.func.isRequired,
  onCancelPending: PropTypes.func.isRequired,
};

export default function DevicesCategory() {
  const { addToast } = useToast();
  const queryClient = useQueryClient();
  const [codes, setCodes] = useState(/** @type {Record<string, string>} */ ({}));
  const [addOpen, setAddOpen] = useState(false);
  const [addMounted, setAddMounted] = useState(false);
  const [addKey, setAddKey] = useState(0);
  const [reconnectDevice, setReconnectDevice] = useState(/** @type {any} */ (null));
  const [disconnectTarget, setDisconnectTarget] = useState(/** @type {any} */ (null));
  const [disconnectError, setDisconnectError] = useState(/** @type {string | null} */ (null));
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const interval = setInterval(() => setNowMs(Date.now()), 60000);
    return () => clearInterval(interval);
  }, []);

  const { pending: openAddDevice, consume: consumeOpenAddDevice } = useNavigationIntent("openAddDevice");
  useEffect(() => {
    if (!openAddDevice) return;
    consumeOpenAddDevice();
    // eslint-disable-next-line react-hooks/set-state-in-effect -- opens the flow the dashboard asked for
    setReconnectDevice(null);
    setAddKey((key) => key + 1);
    setAddMounted(true);
    setAddOpen(true);
  }, [openAddDevice, consumeOpenAddDevice]);

  const devices = useQuery({
    queryKey: ["device-tokens"],
    queryFn: () => getJson("/api/v1/device-tokens"),
    refetchInterval: (query) => {
      const list = query.state.data;
      return Array.isArray(list) && list.some((device) => device?.connecting) ? 3000 : false;
    },
  });

  const disconnect = useMutation({
    mutationFn: (/** @type {{ id: string, pending: boolean }} */ { id }) =>
      deleteJson(`/api/v1/device-tokens/${id}`),
    onSuccess: (_, { id, pending }) => {
      forgetDeviceCode(id);
      setCodes((current) => {
        if (!(id in current)) return current;
        const next = { ...current };
        delete next[id];
        return next;
      });
      queryClient.invalidateQueries({ queryKey: ["device-tokens"] });
      addToast({
        type: "success",
        message: pending ? "Code canceled." : "Device disconnected.",
      });
      setDisconnectTarget(null);
      setDisconnectError(null);
    },
    onError: (err, { pending }) => {
      const message = apiErrorMessage(
        err,
        pending ? "Couldn't cancel this code. Try again." : "Couldn't disconnect this device. Try again.",
      );
      if (pending) {
        addToast({ type: "error", message });
      } else {
        setDisconnectError(message);
      }
    },
  });

  const signOutApps = useMutation({
    mutationFn: () => postJson("/api/v1/auth/revoke-devices", {}),
    onSuccess: () => {
      forgetDeviceCodesExcept(new Set());
      setCodes({});
      queryClient.invalidateQueries({ queryKey: ["device-tokens"] });
      addToast({ type: "success", message: "Signed out of every app and device." });
    },
    onError: (err) => {
      addToast({
        type: "error",
        message: apiErrorMessage(err, "Couldn't sign out of every app and device. Try again."),
      });
    },
  });

  const list = Array.isArray(devices.data) ? devices.data : [];
  const devicesLoaded = devices.isSuccess && Array.isArray(devices.data);
  // The address is only shown while a device is waiting to connect; do not
  // poll the address endpoint for the whole time this category is open.
  const hasConnecting = list.some((device) => device?.connecting);
  const { address, pending: addressPending } = useLunaAddress({ enabled: hasConnecting });
  const pendingDisconnectId = disconnect.isPending ? disconnect.variables?.id : "";
  const pendingDisconnectIsPending = Boolean(disconnect.isPending && disconnect.variables?.pending);

  useEffect(() => {
    if (!devicesLoaded) return;
    const live = new Set(
      devices.data
        .filter((device) => device?.connecting && device?.id)
        .map((device) => device.id),
    );
    // Drop saved codes whose device is no longer waiting in the settled list.
    // eslint-disable-next-line react-hooks/set-state-in-effect -- prune codes from the server's settled device list
    setCodes((current) => {
      const next = {};
      for (const id of live) {
        if (Object.prototype.hasOwnProperty.call(current, id)) next[id] = current[id];
      }
      return Object.keys(next).length === Object.keys(current).length ? current : next;
    });
    forgetDeviceCodesExcept(live);
  }, [devicesLoaded, devices.data]);

  function openAdd(device = null) {
    setReconnectDevice(device);
    setAddKey((key) => key + 1);
    setAddMounted(true);
    setAddOpen(true);
  }

  function closeAdd() {
    setAddOpen(false);
    setNowMs(Date.now());
  }

  function handleIssued(device) {
    const id = device?.id;
    const code = device?.token;
    if (!id || !code) return;
    setCodes((current) => ({ ...current, [id]: code }));
  }

  function handleDiscarded(id) {
    setCodes((current) => {
      if (!(id in current)) return current;
      const next = { ...current };
      delete next[id];
      return next;
    });
  }

  return (
    <div className="space-y-4" data-slot="devices-category">
      <SettingsCard icon={Laptop} title="Your devices" index={0} noHeightAnim={false} keywords={["device", "phone", "mobile", "android", "computer", "desktop", "app", "add device", "download", "backup", "sync", "connect"]}>
        <p className="text-primary text-sm">
          Back up photos and contacts from your phone, and backup &amp; sync files with your computer.
        </p>

        <div className="mt-4 flex flex-wrap gap-2">
          <Button variant="primary" disabled={!devicesLoaded} onClick={() => openAdd(null)}>
            <Plus size={ICON_SIZE.sm} aria-hidden="true" />
            Add a device
          </Button>
          <Button asChild variant="outline">
            <a href={MOBILE_APP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
              <Download size={ICON_SIZE.sm} aria-hidden="true" />
              Download the Luna app for Android
            </a>
          </Button>
          <Button asChild variant="outline">
            <a href={DESKTOP_APP_DOWNLOAD_URL} target="_blank" rel="noopener noreferrer">
              <Download size={ICON_SIZE.sm} aria-hidden="true" />
              Download Luna Desktop
            </a>
          </Button>
        </div>

        <div className="mt-5 overflow-hidden rounded-large-element border border-primary/10">
          {devices.isPending ? (
            <p className="px-4 py-3 text-sm" role="status">Loading devices...</p>
          ) : devices.isError ? (
            <div className="px-4 py-3">
              <PageNotice variant="error">
                <p>{apiErrorMessage(devices.error, "Luna couldn't load your devices. Try again.")}</p>
                <Button
                  variant="outline"
                  surface="primary"
                  size="sm"
                  onClick={() => devices.refetch()}
                >
                  <RefreshCw size={ICON_SIZE.sm} aria-hidden="true" />
                  Try again
                </Button>
              </PageNotice>
            </div>
          ) : list.length === 0 ? (
            <p className="px-4 py-3 text-sm">No devices yet.</p>
          ) : (
            <ul className="m-late divide-y divide-primary/10">
              {list.map((device) => {
                const code = device.connecting ? (codes[device.id] || readDeviceCode(device.id)) : "";
                return (
                  <DeviceRow
                    key={device.id}
                    device={device}
                    code={code}
                    address={address}
                    addressPending={addressPending}
                    nowMs={nowMs}
                    cancelPending={pendingDisconnectIsPending && pendingDisconnectId === device.id}
                    onReconnect={(target) => openAdd(target)}
                    onDisconnect={(target) => {
                      setDisconnectError(null);
                      setDisconnectTarget(target);
                    }}
                    onCancelPending={(target) => disconnect.mutate({ id: target.id, pending: true })}
                  />
                );
              })}
            </ul>
          )}
        </div>

        <p className="mt-3 text-primary text-sm">
          It stays active until you disconnect it, or until 90 days pass without it being used.
        </p>
      </SettingsCard>

      <SettingsCard icon={LogOut} title="Apps and devices" padding={false} index={1} noHeightAnim={false} keywords={["apps", "devices", "sign out", "logout", "sessions", "codes", "disconnect", "tokens"]}>
        <SettingsRow
          label="Sign out all apps and devices"
          description="Stops every app and device from working. Each one then needs a new code."
          hideDivider
          stack
          keywords={["logout", "log out", "revoke", "sign out everywhere", "apps", "devices", "sessions"]}
        >
          <Button
            variant="accent"
            loading={signOutApps.isPending}
            onClick={() => signOutApps.mutate()}
          >
            <LogOut size={ICON_SIZE.sm} aria-hidden="true" />
            Sign out all apps and devices
          </Button>
        </SettingsRow>
      </SettingsCard>

      <ConfirmModal
        open={disconnectTarget != null}
        variant="danger"
        icon={TriangleAlert}
        title={`Disconnect ${disconnectTarget?.name || "this device"}?`}
        message="It won't be able to access Luna until you add it again."
        confirmLabel="Disconnect"
        confirmIcon={Trash2}
        loading={Boolean(disconnect.isPending && !disconnect.variables?.pending)}
        error={disconnectError}
        onClose={() => {
          if (disconnect.isPending) return;
          setDisconnectTarget(null);
          setDisconnectError(null);
        }}
        onConfirm={() => {
          if (disconnectTarget && !disconnect.isPending) {
            disconnect.mutate({ id: disconnectTarget.id, pending: false });
          }
        }}
      />

      {addMounted ? (
        <Suspense fallback={null}>
          <DevicesAddModal
            key={addKey}
            open={addOpen}
            onClose={closeAdd}
            reconnectName={reconnectDevice?.name || ""}
            devices={list}
            devicesLoaded={devicesLoaded}
            onIssued={handleIssued}
            onDiscarded={handleDiscarded}
          />
        </Suspense>
      ) : null}
    </div>
  );
}
