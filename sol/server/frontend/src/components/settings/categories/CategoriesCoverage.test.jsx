// color-scan: ignore-file — test fixtures assert literal theme hex values
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  addToastMock,
  apiMock,
  getConnectUsageMock,
  hapticMock,
  healthState,
  logoutMock,
  navigateMock,
  requestMock,
  setHapticsEnabledMock,
} = vi.hoisted(() => ({
  addToastMock: vi.fn(),
  apiMock: vi.fn(),
  getConnectUsageMock: vi.fn(),
  hapticMock: vi.fn(),
  healthState: { data: null, isLoading: false, error: null },
  logoutMock: vi.fn(),
  navigateMock: vi.fn(),
  requestMock: vi.fn(),
  setHapticsEnabledMock: vi.fn(),
}));

vi.mock("../../../hooks/useAuth.jsx", () => ({
  useAuth: () => ({ request: requestMock, logout: logoutMock }),
}));
vi.mock("@libreloom/ui/context/ToastContext.jsx", () => ({
  useToast: () => ({ addToast: addToastMock }),
}));
vi.mock("../../../hooks/useTimeFormat.jsx", () => ({
  useTimeFormat: () => ({ use12HourTime: false }),
}));
vi.mock("../../../hooks/useSystemHealthCheck.jsx", () => ({
  useSystemHealthCheck: () => healthState,
}));
vi.mock("@libreloom/ui/utils/haptics.js", () => ({
  haptic: hapticMock,
  setHapticsEnabled: setHapticsEnabledMock,
  useHapticsEnabled: () => true,
}));
vi.mock("../../../lib/connect-api.js", async (importOriginal) => {
  const original = /** @type {object} */ (await importOriginal());
  return { ...original, getConnectUsage: getConnectUsageMock };
});
vi.mock("../../../lib/api.js", () => ({ default: apiMock }));
vi.mock("react-router-dom", async (importOriginal) => {
  const original = /** @type {object} */ (await importOriginal());
  return { ...original, useNavigate: () => navigateMock };
});

vi.mock("@libreloom/ui/components/settings/SettingsCard.jsx", () => ({
  default: ({ title, headerActions, children }) => (
    <section>
      <h2>{title}</h2>
      {headerActions}
      {children}
    </section>
  ),
}));
vi.mock("@libreloom/ui/components/settings/SettingsRow.jsx", () => ({
  default: ({ label, description, children }) => (
    <div>
      <span>{label}</span>
      <span>{description}</span>
      {children}
    </div>
  ),
}));
vi.mock("@libreloom/ui/components/common/Toggle.jsx", () => ({
  default: ({ checked, onChange, label }) => (
    <button type="button" aria-pressed={checked} onClick={() => onChange(!checked)}>
      {label}
    </button>
  ),
}));
vi.mock("@libreloom/ui/components/common/SegmentedControl.jsx", () => ({
  default: ({ options, value, onChange }) => (
    <div>
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../common/CheckboxOptionGroup.jsx", () => ({
  default: ({ options, values, onChange }) => (
    <div>
      {options.map((option) => (
        <button
          type="button"
          key={option.key}
          aria-pressed={values[option.key]}
          onClick={() => onChange(option.key)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("../../common/RadioOptionGroup.jsx", () => ({
  default: ({ options, value, onChange }) => (
    <div>
      {options.map((option) => (
        <button
          type="button"
          key={option.value}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  ),
}));
vi.mock("@libreloom/ui/components/common/Dropdown.jsx", () => ({
  default: ({ options, value, onChange }) => (
    <select
      aria-label="Activity range"
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {options.map((option) => (
        <option key={option.value} value={option.value}>
          {option.label}
        </option>
      ))}
    </select>
  ),
}));
vi.mock("@libreloom/ui/components/common/Table.jsx", () => ({
  default: ({ columns, data, rowKey }) => (
    <table>
      <tbody>
        {data.map((row) => (
          <tr key={row[rowKey]}>
            {columns.map((column) => (
              <td key={column.key}>
                {column.render ? column.render(row) : row[column.key]}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  ),
}));
vi.mock("@libreloom/ui/components/ui/Button.jsx", () => ({
  default: ({
    "aria-label": ariaLabel,
    asChild,
    children,
    disabled,
    loading,
    onClick,
    type = /** @type {"button"|"reset"|"submit"} */ ("button"),
  }) =>
    asChild ? (
      children
    ) : (
      <button
        type={type}
        aria-label={ariaLabel}
        disabled={disabled || loading}
        onClick={onClick}
      >
        {children}
      </button>
    ),
}));
vi.mock("../../ui/TypewriterLoader.jsx", () => ({
  default: () => <div>Loading activity</div>,
}));
vi.mock("@libreloom/ui/components/cards/ModalCard.jsx", () => ({
  default: ({ children, onClose, title }) => (
    <div role="dialog" aria-label={title}>
      <button type="button" onClick={onClose}>Close modal</button>
      {typeof children === "function" ? children({ close: onClose }) : children}
    </div>
  ),
}));
vi.mock("@libreloom/ui/components/cards/ConfirmModal.jsx", () => ({
  default: ({
    children,
    confirmLabel = "Confirm",
    disabledConfirm,
    onClose,
    onConfirm,
    open,
    title,
  }) =>
    open ? (
      <div role="dialog" aria-label={title}>
        {children}
        <button type="button" onClick={onClose}>Cancel confirmation</button>
        <button type="button" disabled={disabledConfirm} onClick={onConfirm}>
          {confirmLabel}
        </button>
      </div>
    ) : null,
}));
vi.mock("@libreloom/ui/components/common/CollapsibleSection.jsx", () => ({
  default: ({ children, title }) => (
    <div>
      <span>{title}</span>
      {children}
    </div>
  ),
}));
vi.mock("@libreloom/ui/components/common/Callout.jsx", () => ({
  default: ({ action, children, title }) => (
    <div>
      {title}
      {children}
      {action}
    </div>
  ),
}));
vi.mock("../../common/AppIcon.jsx", () => ({
  default: ({ appId }) => <span>{appId}</span>,
}));
vi.mock("../../backups/ScheduleForm.jsx", () => ({
  default: ({ appName, onClose, onSaved }) => (
    <div role="dialog" aria-label={`${appName} schedule`}>
      <button type="button" onClick={onSaved}>Save schedule</button>
      <button type="button" onClick={onClose}>Close schedule</button>
    </div>
  ),
}));
vi.mock("./SystemUpdatesCard.jsx", () => ({
  default: () => <div>System updates</div>,
}));

function serviceModal(name) {
  return {
    default: ({ open, onClose }) =>
      open ? (
        <div role="dialog" aria-label={`${name} service`}>
          <button type="button" onClick={onClose}>Close {name}</button>
        </div>
      ) : null,
  };
}

vi.mock("../../connect/ConnectStatusCard.jsx", () => ({
  default: ({ onActivate, onDeactivate }) => (
    <div>
      <button type="button" onClick={() => onActivate("connect-key")}>
        Activate Connect
      </button>
      <button type="button" onClick={onDeactivate}>Deactivate Connect</button>
    </div>
  ),
}));
vi.mock("../../connect/EmailServiceModal.jsx", () => serviceModal("email"));
vi.mock("../../connect/DomainServiceModal.jsx", () => serviceModal("domain"));
vi.mock("../../connect/BackupServiceModal.jsx", () => serviceModal("backup"));
vi.mock("../../connect/TunnelServiceModal.jsx", () => serviceModal("tunnel"));
vi.mock("../../connect/AIServiceModal.jsx", () => serviceModal("ai"));

import AboutCategory from "./AboutCategory.jsx";
import AppearanceCategory from "./AppearanceCategory.jsx";
import BackupsCategory from "./BackupsCategory.jsx";
import ExternalServicesCategory from "./ExternalServicesCategory.jsx";
import FactoryResetCard from "./FactoryResetCard.jsx";
import GeneralCategory from "./GeneralCategory.jsx";
import NotificationsCategory from "./NotificationsCategory.jsx";
import RepoStatusCard from "./RepoStatusCard.jsx";
import SecurityCategory from "./SecurityCategory.jsx";

const jsonResponse = (data, ok = true) => ({
  ok,
  json: vi.fn().mockResolvedValue(data),
  blob: vi.fn().mockResolvedValue(new Blob(["backup"])),
});

beforeEach(() => {
  addToastMock.mockReset();
  apiMock.mockReset();
  getConnectUsageMock.mockReset();
  hapticMock.mockReset();
  logoutMock.mockReset();
  navigateMock.mockReset();
  requestMock.mockReset();
  setHapticsEnabledMock.mockReset();
  healthState.data = null;
  healthState.isLoading = false;
  healthState.error = null;
  window.history.replaceState(null, "", "/");
  apiMock.mockResolvedValue(jsonResponse({ csrf_token: "csrf" }));
  getConnectUsageMock.mockResolvedValue({ by_service: {} });
});

describe("settings category coverage", () => {
  it("changes appearance preferences and custom colors", async () => {
    const user = userEvent.setup();
    const props = {
      theme: "system",
      onThemeChange: vi.fn(),
      resolvedTheme: "light",
      colors: {
        primary: "#ffffff",
        secondary: "#000000",
        accent: "#767676",
      },
      setColors: vi.fn(),
      darkColors: {
        primary: "#000000",
        secondary: "#ffffff",
        accent: "#767676",
      },
      setDarkColors: vi.fn(),
      useSeparateDarkColors: true,
      setUseSeparateDarkColors: vi.fn(),
      resetColors: vi.fn(),
      isCustomTheme: true,
    };
    const { rerender } = render(<AppearanceCategory {...props} />);

    await user.click(screen.getByRole("button", { name: "Dark" }));
    expect(props.onThemeChange).toHaveBeenCalledWith("dark");

    await user.click(screen.getByRole("button", { name: "Apply Ocean preset" }));
    expect(hapticMock).toHaveBeenCalledWith("selection");
    expect(props.setColors).toHaveBeenCalledWith(
      expect.objectContaining({ primary: "#cce7f5" }),
    );

    const primaryHex = screen.getByLabelText("Primary hex value");
    await user.clear(primaryHex);
    await user.type(primaryHex, "invalid");
    expect(primaryHex).toHaveClass("border-error");
    await user.clear(primaryHex);
    await user.type(primaryHex, "#123456");
    expect(props.setColors).toHaveBeenCalledWith(
      expect.objectContaining({ primary: "#123456" }),
    );

    fireEvent.change(screen.getByLabelText("Choose Accent color"), {
      target: { value: "#abcdef" },
    });
    expect(props.setColors).toHaveBeenCalledWith(
      expect.objectContaining({ accent: "#abcdef" }),
    );

    fireEvent.change(screen.getByLabelText("Choose Primary (Dark) color"), {
      target: { value: "#101010" },
    });
    expect(props.setDarkColors).toHaveBeenCalledWith(
      expect.objectContaining({ primary: "#101010" }),
    );

    await user.click(
      screen.getByRole("button", { name: "Separate dark mode colors" }),
    );
    expect(props.setUseSeparateDarkColors).toHaveBeenCalledWith(false);
    await user.click(
      screen.getByRole("button", { name: "Vibration feedback" }),
    );
    expect(setHapticsEnabledMock).toHaveBeenCalledWith(false);
    await user.click(
      screen.getByRole("button", { name: "Reset colors to default" }),
    );
    expect(props.resetColors).toHaveBeenCalled();

    rerender(
      <AppearanceCategory
        {...props}
        isCustomTheme={false}
        useSeparateDarkColors={false}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Enable custom colors" }),
    );
  });

  it("renders connected external service limits and opens services", async () => {
    const user = userEvent.setup();
    const onActivateConnect = vi.fn();
    const onDeactivateConnect = vi.fn();
    getConnectUsageMock.mockResolvedValue({
      by_service: {
        smtp: { value: 12 },
        backup: { value: 2048 },
        ai: { value: 5 },
      },
    });
    const connectStatus = {
      connected: true,
      plan: { id: "pro", name: "Pro" },
      services: {
        smtp: { state: "connected", details: { provider: "mail" } },
        domain: {
          state: "connected",
          details: {
            type: "custom",
            domain: "example.test",
            status: "active",
            expires_at: "2027-01-02T00:00:00Z",
            auto_renew: "true",
          },
        },
        backup: { state: "byo" },
        tunnel: { state: "connected" },
        ai: { state: "connected" },
        support: { state: "connected" },
      },
    };
    render(
      <ExternalServicesCategory
        connectStatus={connectStatus}
        connectInfo={{
          plan_limits: {
            pro: {
              max_emails_per_day: 1000,
              domain: "Included",
              backup_gb: 2048,
              ai_credit_cents: 500,
            },
          },
        }}
        settings={{ ai_support: { enabled: true } }}
        repos={[]}
        onActivateConnect={onActivateConnect}
        onDeactivateConnect={onDeactivateConnect}
      
        onRefreshConnectStatus={vi.fn()}
        onOpenPlanPage={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(screen.getAllByText("12 used").length).toBeGreaterThan(0),
    );
    expect(screen.getAllByText("2 TB").length).toBeGreaterThan(0);
    expect(screen.getAllByText("$5.00 credit/mo").length).toBeGreaterThan(0);
    expect(
      screen.getAllByText(/Active · renews Jan 2, 2027/).length,
    ).toBeGreaterThan(0);
    expect(screen.getAllByText("Included").length).toBeGreaterThan(0);

    await user.click(screen.getByRole("button", { name: /Email/ }));
    expect(screen.getByRole("dialog", { name: "email service" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Close email" }));

    const domainCard = screen.getByRole("button", { name: /Domain & DNS/ });
    fireEvent.keyDown(domainCard, { key: "Enter" });
    expect(screen.getByRole("dialog", { name: "domain service" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Close domain" }));

    await user.click(screen.getByRole("button", { name: "Activate Connect" }));
    expect(onActivateConnect).toHaveBeenCalledWith("connect-key");
    await user.click(screen.getByRole("button", { name: "Deactivate Connect" }));
    expect(onDeactivateConnect).toHaveBeenCalled();
  });

  it("opens an external service from the URL hash and handles usage failure", async () => {
    window.history.replaceState(
      null,
      "",
      "/#external_services-backup",
    );
    getConnectUsageMock.mockRejectedValue(new Error("offline"));
    const { unmount } = render(
      <ExternalServicesCategory
        connectStatus={{ connected: true, services: {} }}
        settings={{}}
        repos={[]}
      
        onActivateConnect={vi.fn()}
        onDeactivateConnect={vi.fn()}
        onRefreshConnectStatus={vi.fn()}
        onOpenPlanPage={vi.fn()}
      />,
    );

    expect(
      screen.getByRole("dialog", { name: "backup service" }),
    ).toBeVisible();
    expect(window.location.hash).toBe("#external_services");
    await waitFor(() => expect(getConnectUsageMock).toHaveBeenCalled());
    unmount();
  });

  it("updates notification settings and sends test email", async () => {
    const user = userEvent.setup();
    const onSettingsChange = vi.fn();
    const onSecuritySettingsChange = vi.fn();
    apiMock.mockResolvedValue(jsonResponse({ sent: true }));
    render(
      <NotificationsCategory
        settings={{
          smtp: { configured: true, from: "admin@example.test" },
          notify: { enabled: true },
        }}
        securitySettings={{
          notification_frequency: "normal",
          notify_on_login: true,
        }}
        onSettingsChange={onSettingsChange}
        onSecuritySettingsChange={onSecuritySettingsChange}
      
      />,
    );

    await user.click(screen.getByRole("button", { name: "Send test" }));
    expect(apiMock).toHaveBeenCalledWith(
      "/monitoring/email/test",
      expect.objectContaining({
        body: JSON.stringify({ to: "admin@example.test" }),
      }),
    );
    expect(addToastMock).toHaveBeenCalledWith({
      type: "success",
      message: "Test email sent!",
    });

    await user.click(
      screen.getByRole("button", { name: "Enable notifications" }),
    );
    expect(onSettingsChange).toHaveBeenCalledWith(
      expect.objectContaining({ notify: { enabled: false } }),
    );
    await user.click(screen.getByRole("button", { name: "Instant" }));
    expect(onSecuritySettingsChange).toHaveBeenCalledWith(
      expect.objectContaining({ notification_frequency: "instant" }),
    );
    await user.click(
      screen.getByRole("button", { name: "Successful logins" }),
    );
    expect(onSecuritySettingsChange).toHaveBeenCalledWith(
      expect.objectContaining({ notify_on_login: false }),
    );
  });

  it("reports test email failures", async () => {
    const user = userEvent.setup();
    apiMock.mockRejectedValue("offline");
    render(
      <NotificationsCategory
        settings={{ smtp: { configured: true }, notify: { enabled: false } }}
        securitySettings={{}}
      
        onSecuritySettingsChange={vi.fn()}
        onSettingsChange={vi.fn()}
      />,
    );

    await user.click(screen.getByRole("button", { name: "Send test" }));
    expect(addToastMock).toHaveBeenCalledWith({
      type: "error",
      message: "offline",
    });
  });

  it("loads, renders, filters, and refreshes security events", async () => {
    const user = userEvent.setup();
    apiMock.mockResolvedValue(
      jsonResponse({
        events: [
          {
            id: "one",
            timestamp: new Date().toISOString(),
            event_type: "login_failed",
            actor_username: "<admin>",
            severity: "critical",
          },
          {
            id: "two",
            timestamp: new Date().toISOString(),
            event_type: "login_success",
            actor_username: "",
            severity: "warning",
          },
          {
            id: "three",
            timestamp: new Date().toISOString(),
            event_type: "logout",
            actor_username: "member",
            severity: "info",
          },
        ],
      }),
    );
    render(<SecurityCategory />);

    expect(await screen.findByText("Failed login attempt")).toBeVisible();
    expect(screen.getByText("&lt;admin&gt;")).toBeVisible();
    expect(screen.getByText("System")).toBeVisible();

    await user.selectOptions(screen.getByLabelText("Activity range"), "24h");
    await user.selectOptions(screen.getByLabelText("Activity range"), "30d");
    await user.selectOptions(screen.getByLabelText("Activity range"), "all");
    await user.click(
      screen.getByRole("button", { name: "Refresh activity log" }),
    );
    expect(apiMock.mock.calls.length).toBeGreaterThanOrEqual(5);
  });

  it("shows security loading, empty, and failure states", async () => {
    apiMock.mockImplementation(() => new Promise(() => {}));
    const { unmount } = render(<SecurityCategory />);
    expect(document.querySelector('[data-slot="security-category"]')).toBeTruthy();
    unmount();

    apiMock.mockResolvedValue(jsonResponse([]));
    const empty = render(<SecurityCategory />);
    expect(await screen.findByText("No security events found")).toBeVisible();
    empty.unmount();

    apiMock.mockRejectedValue(new Error("activity unavailable"));
    render(<SecurityCategory />);
    await waitFor(() =>
      expect(addToastMock).toHaveBeenCalledWith({
        type: "error",
        message: "activity unavailable",
      }),
    );
  });

  it("shows repository status and performs pull, add, and remove actions", async () => {
    const user = userEvent.setup();
    requestMock.mockImplementation(async (path) => {
      if (path === "/repos/status") {
        return jsonResponse([
          {
            url: "https://example.test/apps.git",
            branch: "main",
            last_pull: new Date().toISOString(),
          },
          {
            url: "https://bad.example/apps.git",
            branch: "stable",
            last_pull: "0001-01-01T00:00:00Z",
            last_error: "offline",
          },
        ]);
      }
      return jsonResponse({ ok: true });
    });
    render(<RepoStatusCard />);

    expect(await screen.findByText("https://example.test/apps.git")).toBeVisible();
    expect(screen.getByText("Last checked: Just now")).toBeVisible();
    expect(screen.getByText("Last checked: Never")).toBeVisible();

    await user.click(screen.getByRole("button", { name: /Check for new apps/ }));
    expect(requestMock).toHaveBeenCalledWith(
      "/repos/pull",
      expect.objectContaining({ method: "POST" }),
    );

    await user.click(screen.getByRole("button", { name: /Add a source/ }));
    expect(screen.getByRole("dialog", { name: "Add an app source" })).toBeVisible();
    await user.type(
      screen.getByLabelText("Repository URL"),
      " https://new.example/apps.git ",
    );
    await user.clear(screen.getByLabelText("Branch"));
    await user.type(screen.getByLabelText("Branch"), "stable");
    await user.clear(screen.getByLabelText("Priority"));
    await user.type(screen.getByLabelText("Priority"), "2");
    await user.click(screen.getByRole("button", { name: "Add app source" }));
    expect(requestMock).toHaveBeenCalledWith(
      "/repos",
      expect.objectContaining({
        body: JSON.stringify({
          url: "https://new.example/apps.git",
          branch: "stable",
          priority: 2,
        }),
      }),
    );

    await user.click(
      screen.getAllByRole("button", { name: "Remove app source" })[0],
    );
    await user.click(screen.getByRole("button", { name: "Remove source" }));
    expect(requestMock).toHaveBeenCalledWith(
      "/repos/0",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("backs up, restores, deletes, downloads, and uploads backup data", async () => {
    const user = userEvent.setup();
    const now = Date.now();
    requestMock.mockImplementation(async (path) => {
      if (path === "/backups") {
        return jsonResponse({
          backups: [
            {
              id: "backup-1",
              app_id: "installed-1",
              created_at: new Date(now - 60_000).toISOString(),
              size: 2048,
            },
            {
              id: "orphan-1",
              app_id: "removed-app",
              created_at: new Date(now - 9 * 86400_000).toISOString(),
              size: 1024,
            },
          ],
        });
      }
      if (path === "/apps") {
        return jsonResponse({
          apps: [{ id: "installed-1", app_id: "notes", name: "Notes" }],
        });
      }
      if (path === "/backups/schedules") {
        return jsonResponse({
          schedules: [
            {
              app_id: "installed-1",
              enabled: true,
              retention: 5,
              next_run: new Date(now + 86400_000).toISOString(),
            },
          ],
        });
      }
      if (path === "/backups/repos") return jsonResponse({ repositories: [] });
      return jsonResponse({ ok: true });
    });
    window.URL.createObjectURL = vi.fn(() => "blob:backup");
    window.URL.revokeObjectURL = vi.fn();
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
    render(<BackupsCategory />);

    expect(await screen.findByText("2 of 1 apps backed up")).toBeVisible();
    expect(screen.getByText("Off-site backup storage")).toBeVisible();
    expect(screen.getByText("Copies from apps that are no longer installed")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Notes backups" }));
    expect(screen.getByText(/Automatic backups on/)).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Back up" }));
    expect(requestMock).toHaveBeenCalledWith(
      "/backups",
      expect.objectContaining({ method: "POST" }),
    );

    await user.click(
      screen.getByRole("button", { name: "Restore this backup" }),
    );
    await user.click(screen.getByRole("button", { name: "Restore" }));
    expect(requestMock).toHaveBeenCalledWith(
      "/backups/backup-1/restore",
      expect.objectContaining({ method: "POST" }),
    );

    await user.click(
      screen.getAllByRole("button", { name: "Delete this backup" })[0],
    );
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(requestMock).toHaveBeenCalledWith(
      expect.stringMatching(/^\/backups\//),
      expect.objectContaining({ method: "DELETE" }),
    );

    await user.click(
      screen.getByRole("button", { name: "Download a system backup" }),
    );
    expect(window.URL.createObjectURL).toHaveBeenCalled();

    const fileInput = document.querySelector('input[type="file"]');
    fireEvent.change(fileInput, {
      target: { files: [new File(["bad"], "notes.txt")] },
    });
    expect(addToastMock).toHaveBeenCalledWith(
      expect.objectContaining({ message: "That file won't work" }),
    );
    fireEvent.change(fileInput, {
      target: { files: [new File(["db"], "system.db")] },
    });
    await user.click(
      screen.getByRole("button", { name: "Restore everything" }),
    );
    expect(requestMock).toHaveBeenCalledWith(
      "/backups/database/upload-restore",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("asks users to confirm a configured S3 or B2 destination is hosted off-site", async () => {
    requestMock.mockImplementation(async (path) => {
      if (path === "/backups") return jsonResponse({ backups: [] });
      if (path === "/apps") return jsonResponse({ apps: [{ id: "notes", name: "Notes" }] });
      if (path === "/backups/schedules") return jsonResponse({ schedules: [] });
      if (path === "/backups/repos") return jsonResponse({ repositories: [{ id: "dest-1", connect_ownership_known: true, connect_managed: false, repo_type: "s3", repo_path: "s3:bucket" }] });
      return jsonResponse({});
    });
    render(<BackupsCategory />);
    await screen.findByRole("button", { name: /Notes backups/ });
    await waitFor(() => expect(requestMock).toHaveBeenCalledWith("/backups/repos"));
    expect(screen.getByText("Check your backup location")).toBeVisible();
    expect(screen.getByText(/Confirm it is hosted somewhere else/)).toBeVisible();
  });

  it("identifies Connect-managed S3 storage while still asking admins to confirm where it is hosted", async () => {
    requestMock.mockImplementation(async (path) => {
      if (path === "/backups") return jsonResponse({ backups: [] });
      if (path === "/apps") return jsonResponse({ apps: [] });
      if (path === "/backups/schedules") return jsonResponse({ schedules: [] });
      if (path === "/backups/repos") return jsonResponse({ repositories: [{ id: "connect-dest", connect_ownership_known: true, repo_type: "s3", repo_path: "s3:connect-bucket", connect_managed: true }] });
      return jsonResponse({});
    });
    render(<BackupsCategory />);
    expect(await screen.findByText("Connect backup storage")).toBeVisible();
    expect(screen.getByText(/Connect provisions this S3-compatible backup destination/)).toBeVisible();
    expect(screen.getByText(/Confirm with your server admin that its storage provider is hosted somewhere else/)).toBeVisible();
  });

  it("keeps the custom location warning when Connect and custom S3 destinations both exist", async () => {
    requestMock.mockImplementation(async (path) => {
      if (path === "/backups") return jsonResponse({ backups: [] });
      if (path === "/apps") return jsonResponse({ apps: [] });
      if (path === "/backups/schedules") return jsonResponse({ schedules: [] });
      if (path === "/backups/repos") return jsonResponse({ repositories: [
        { id: "connect-dest", connect_ownership_known: true, repo_type: "s3", repo_path: "s3:connect-bucket", connect_managed: true },
        { id: "custom-dest", connect_ownership_known: true, repo_type: "s3", repo_path: "s3:lan-bucket", connect_managed: false },
      ] });
      return jsonResponse({});
    });
    render(<BackupsCategory />);
    expect(await screen.findByText("Check your backup location")).toBeVisible();
    expect(screen.getByText(/a custom S3-compatible server on this network could be lost/)).toBeVisible();
  });

  it("does not describe an unknown owner as a custom or Connect destination", async () => {
    requestMock.mockImplementation(async (path) => {
      if (path === "/backups") return jsonResponse({ backups: [] });
      if (path === "/apps") return jsonResponse({ apps: [] });
      if (path === "/backups/schedules") return jsonResponse({ schedules: [] });
      if (path === "/backups/repos") return jsonResponse({ repositories: [{ id: "legacy-dest", connect_ownership_known: false, repo_type: "s3", repo_path: "s3:legacy-bucket" }] });
      return jsonResponse({});
    });
    render(<BackupsCategory />);
    expect(await screen.findByText("Check your backup location")).toBeVisible();
    expect(screen.getByText(/Sol can't confirm who manages it/)).toBeVisible();
    expect(screen.queryByText(/Connect provisions this S3-compatible backup destination/)).not.toBeInTheDocument();
    expect(screen.queryByText(/custom S3-compatible server on this network/)).not.toBeInTheDocument();
  });

  it("keeps the off-site setup card when the only destination is on this device", async () => {
    requestMock.mockImplementation(async (path) => {
      if (path === "/backups") return jsonResponse({ backups: [] });
      if (path === "/apps") return jsonResponse({ apps: [] });
      if (path === "/backups/schedules") return jsonResponse({ schedules: [] });
      if (path === "/backups/repos") return jsonResponse({ repositories: [{ id: "dest-1", repo_type: "local", repo_path: "/backups" }] });
      return jsonResponse({});
    });
    render(<BackupsCategory />);
    expect(await screen.findByText("Off-site backup storage")).toBeVisible();
  });

  it("keeps the off-site check visible for SFTP because its location may be on this network", async () => {
    requestMock.mockImplementation(async (path) => {
      if (path === "/backups") return jsonResponse({ backups: [] });
      if (path === "/apps") return jsonResponse({ apps: [] });
      if (path === "/backups/schedules") return jsonResponse({ schedules: [] });
      if (path === "/backups/repos") return jsonResponse({ repositories: [{ id: "dest-1", repo_type: "sftp", repo_path: "sftp:backup@server:/backups" }] });
      return jsonResponse({});
    });
    render(<BackupsCategory />);
    expect(await screen.findByText("Off-site backup storage")).toBeVisible();
    expect(screen.getByText(/confirm the SFTP server is somewhere else/)).toBeVisible();
  });

  it("renders general and about settings and saves an update source", async () => {
    const user = userEvent.setup();
    const on12HourTimeChange = vi.fn();
    const onUpdateSourceSave = vi.fn().mockResolvedValue(undefined);
    healthState.data = {
      checks: {
        database: { status: "passed", message: "Ready" },
        runtime: { status: "failed", message: "Stopped" },
      },
      summary: { passed: 1, failed: 1 },
    };
    render(
      <>
        <GeneralCategory
          use12HourTime
          on12HourTimeChange={on12HourTimeChange}
        />
        <AboutCategory
          settings={{
            updates: {
              base_url: "https://old.example/api",
              owner: "old",
              repo: "sol",
            },
          }}
          onUpdateSourceSave={onUpdateSourceSave}
        />
      </>,
    );

    await user.click(screen.getByRole("button", { name: "12-hour Time" }));
    expect(on12HourTimeChange).toHaveBeenCalledWith(false);
    expect(screen.getByText("1 of 2 checks need attention.")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Edit update source" }));
    await user.clear(screen.getByLabelText("API Base URL"));
    await user.type(screen.getByLabelText("API Base URL"), "invalid");
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(
      screen.getByText("The API Base URL must start with http:// or https://"),
    ).toBeVisible();

    await user.clear(screen.getByLabelText("API Base URL"));
    await user.type(
      screen.getByLabelText("API Base URL"),
      " https://new.example/api ",
    );
    await user.click(screen.getByRole("button", { name: "Save changes" }));
    expect(onUpdateSourceSave).toHaveBeenCalledWith({
      base_url: "https://new.example/api",
      owner: "old",
      repo: "sol",
    });
  });

  it("performs a factory reset and reports reset failures", async () => {
    const user = userEvent.setup();
    requestMock.mockResolvedValue(jsonResponse({ ok: true }));
    render(<FactoryResetCard />);

    await user.click(
      screen.getByRole("button", { name: "Factory reset this device" }),
    );
    await user.type(screen.getByPlaceholderText("Type RESET"), "RESET");
    await user.type(screen.getByPlaceholderText("Your password"), "secret");
    await user.click(screen.getByRole("button", { name: "Reset" }));

    expect(requestMock).toHaveBeenCalledWith("/admin/factory-reset", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ confirm: true, password: "secret" }),
    });
    expect(logoutMock).toHaveBeenCalled();
  });
});

describe("AboutCategory database integrity action", () => {
  function renderAbout() {
    healthState.data = {
      checks: { database: { status: "passed", message: "Ready" } },
      summary: { passed: 1, failed: 0 },
    };
    return render(
      <AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />,
    );
  }

  beforeEach(() => {
    apiMock.mockImplementation(async () => ({
      json: async () => ({ status: "ok" }),
    }));
  });

  it("reports corruption, names the next step and updates the header", async () => {
    const user = userEvent.setup();
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "corrupt", corrupt: true, message: "Sol found a problem with the database file. Restore a database backup in Settings -> Backups." }
        : { status: "running" }),
    }));
    renderAbout();
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText(/Restore a database backup in Settings/)).length).toBeGreaterThan(0);
    expect(screen.getByText("The database file needs attention.")).toBeVisible();
    expect(apiMock.mock.calls.some(([path, opts]) => path === "/system/database/integrity" && opts?.method === "POST")).toBe(true);
  });

  it("treats an unavailable file as a problem, not a clean result", async () => {
    const user = userEvent.setup();
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "unavailable", reason: "missing", corrupt: false, message: "The database file is missing. Restore a database backup in Settings -> Backups." }
        : { status: "running" }),
    }));
    renderAbout();
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText(/database file is missing/)).length).toBeGreaterThan(0);
    expect(screen.getByText("The database file needs attention.")).toBeVisible();
  });

  it("aborts an in-flight poll when the card unmounts", async () => {
    const user = userEvent.setup();
    /** @type {AbortSignal | null} */
    let statusSignal = null;
    apiMock.mockImplementation(async (path, options = {}) => {
      if (!path.endsWith("/status")) return { json: async () => ({ status: "running" }) };
      statusSignal = options.signal;
      return new Promise((_, reject) => {
        options.signal.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });
    const view = render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    if (!statusSignal) throw new Error("status poll was not started");
    view.unmount();
    expect(statusSignal.aborted).toBe(true);
  });
});

describe("AboutCategory integrity failure kinds", () => {
  beforeEach(() => {
    healthState.data = {
      checks: { database: { status: "passed", message: "Ready" } },
      summary: { passed: 1, failed: 0 },
    };
  });

  it("keeps the header healthy when the check merely timed out", async () => {
    const user = userEvent.setup();
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "unavailable", reason: "timeout", corrupt: false, message: "The database check took too long. Please try again." }
        : { status: "running" }),
    }));
    render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect(await screen.findByText(/took too long/)).toBeVisible();
    expect(screen.getByText("1 of 1 checks passed — everything looks good.")).toBeVisible();
  });

  it("shows the manual verdict in the database row when corruption is found", async () => {
    const user = userEvent.setup();
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "corrupt", reason: "corrupt", corrupt: true, message: "Sol found a problem with the database file." }
        : { status: "running" }),
    }));
    render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText(/found a problem/)).length).toBeGreaterThan(0);
    expect((await screen.findAllByText("Sol found a problem with the database file.")).length).toBeGreaterThan(0);
    expect(screen.queryByText("Ready")).not.toBeInTheDocument();
  });
});

describe("AboutCategory integrity error result", () => {
  it("keeps a failed check retryable rather than calling the file damaged", async () => {
    const user = userEvent.setup();
    healthState.data = {
      checks: { database: { status: "passed", message: "Ready" } },
      summary: { passed: 1, failed: 0 },
    };
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "unavailable", reason: "error", corrupt: false, message: "Sol couldn't check the database file right now. Please try again." }
        : { status: "running" }),
    }));
    render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText(/couldn't check the database file right now/)).length).toBeGreaterThan(0);
    expect(screen.queryByText("The database file needs attention.")).not.toBeInTheDocument();
  });
});

describe("AboutCategory detected corruption shape", () => {
  it("flags a problem when the handler reports a damaged file with reason corrupt", async () => {
    const user = userEvent.setup();
    healthState.data = {
      checks: { database: { status: "passed", message: "Ready" } },
      summary: { passed: 1, failed: 0 },
    };
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "corrupt", reason: "corrupt", corrupt: true, message: "Sol found a problem with the database file. Restore a database backup in Settings -> Backups." }
        : { status: "running" }),
    }));
    render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText(/Restore a database backup in Settings/)).length).toBeGreaterThan(0);
    expect(screen.getByText("The database file needs attention.")).toBeVisible();
  });
});

describe("AboutCategory integrity gate and successful check", () => {
  beforeEach(() => {
    healthState.data = {
      checks: { database: { status: "passed", message: "Ready" } },
      summary: { passed: 1, failed: 0 },
    };
  });

  it("does not offer the admin action to a member", () => {
    render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Check the database file" })).not.toBeInTheDocument();
  });

  it("shows a successful file check without upgrading the live database row", async () => {
    const user = userEvent.setup();
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "ok", reason: "ok", corrupt: false }
        : { status: "running" }),
    }));
    render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText("The database file is fine.")).length).toBeGreaterThan(0);
    expect(screen.getByText("Ready")).toBeVisible();
  });

  it("keeps the action when the periodic health query failed", () => {
    healthState.data = null;
    const originalError = healthState.error;
    healthState.error = new Error("health query failed");
    try {
      render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
      expect(screen.getByRole("button", { name: "Check the database file" })).toBeVisible();
    } finally {
      healthState.error = originalError;
    }
  });
});

describe("AboutCategory manual check recount", () => {
  it("keeps the live failure visible when a manual file check succeeds", async () => {
    const user = userEvent.setup();
    healthState.data = {
      checks: {
        database: { status: "failed", message: "Could not reach the database" },
        runtime: { status: "passed", message: "Ready" },
      },
      summary: { passed: 1, failed: 1 },
    };
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "ok", reason: "ok", corrupt: false }
        : { status: "running" }),
    }));
    render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText("The database file is fine.")).length).toBeGreaterThan(0);
    expect(screen.getByText("1 of 2 checks need attention.")).toBeVisible();
    expect(screen.getByText("Issues found")).toBeVisible();
  });
});

describe("AboutCategory fresh health snapshot", () => {
  it("drops a manual ok when a newer health poll reports the database failed", async () => {
    const user = userEvent.setup();
    const okSnapshot = {
      checks: { database: { status: "passed", message: "Ready" } },
      summary: { passed: 1, failed: 0 },
    };
    healthState.data = okSnapshot;
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "ok", reason: "ok", corrupt: false }
        : { status: "running" }),
    }));
    const view = render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText("The database file is fine.")).length).toBeGreaterThan(0);

    const failedSnapshot = {
      checks: { database: { status: "failed", message: "Could not reach the database" } },
      summary: { passed: 0, failed: 1 },
    };
    healthState.data = failedSnapshot;
    view.rerender(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    expect(screen.getByText("Could not reach the database")).toBeVisible();
    expect(screen.queryByText("The database file is fine.")).not.toBeInTheDocument();
  });
});

describe("AboutCategory corruption verdict persistence", () => {
  it("keeps a manual corrupt verdict when unrelated health fields change", async () => {
    const user = userEvent.setup();
    const first = {
      checks: { database: { status: "passed", message: "Ready" }, disk: { status: "passed", message: "40% used" } },
      summary: { passed: 2, failed: 0 },
    };
    healthState.data = first;
    apiMock.mockImplementation(async (path) => ({
      json: async () => (path.endsWith("/status")
        ? { status: "corrupt", reason: "corrupt", corrupt: true, message: "Sol found a problem with the database file. Restore a database backup in Settings -> Backups." }
        : { status: "running" }),
    }));
    const view = render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText(/Restore a database backup in Settings/)).length).toBeGreaterThan(0);

    healthState.data = {
      checks: { database: { status: "passed", message: "Ready" }, disk: { status: "passed", message: "90% used" } },
      summary: { passed: 2, failed: 0 },
    };
    view.rerender(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    expect(screen.getByText("The database file needs attention.")).toBeVisible();
    expect((await screen.findAllByText(/Restore a database backup in Settings/)).length).toBeGreaterThan(0);
  });
});

describe("AboutCategory manual OK lifetime", () => {
  it("drops a manual OK when a new health snapshot arrives", async () => {
    const user = userEvent.setup();
    healthState.data = {
      checks: { database: { status: "failed", message: "Could not reach the database" } },
      summary: { passed: 0, failed: 1 },
    };
    apiMock.mockImplementation(async (path) => {
      if (path === "/system/database/integrity") return { json: async () => ({ status: "running" }) };
      if (path.endsWith("/status")) return { json: async () => ({ status: "ok", reason: "ok" }) };
      return { json: async () => ({}) };
    });
    const view = render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect((await screen.findAllByText(/The database file is fine/)).length).toBeGreaterThan(0);

    healthState.data = {
      checks: { database: { status: "failed", message: "Could not reach the database" } },
      summary: { passed: 0, failed: 1 },
      timestamp: Date.now(),
    };
    view.rerender(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    expect(screen.getByText("Could not reach the database")).toBeVisible();
    expect(screen.queryByText("The database file is fine.")).not.toBeInTheDocument();
  });
});

describe("AboutCategory mount fetch and idle retry", () => {
  beforeEach(() => {
    healthState.data = {
      checks: { database: { status: "passed", message: "Ready" } },
      summary: { passed: 1, failed: 0 },
    };
  });

  it("ignores a slow mount verdict that resolves after a manual check", async () => {
    const user = userEvent.setup();
    /** @type {Array<(value: any) => void>} */
    const statusResolvers = [];
    apiMock.mockImplementation(async (path) => {
      if (path === "/system/database/integrity") return { json: async () => ({ status: "running" }) };
      if (path.endsWith("/status")) {
        return { json: () => new Promise((resolve) => statusResolvers.push(resolve)) };
      }
      return { json: async () => ({}) };
    });
    render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    if (statusResolvers.length < 2) throw new Error("mount and poll status requests were not both started");

    const corrupt = { status: "corrupt", reason: "corrupt", corrupt: true, message: "Sol found a problem with the database file." };
    statusResolvers[1](corrupt);
    expect(await screen.findByText("The database file needs attention.")).toBeVisible();
    statusResolvers[0]({ status: "ok", reason: "ok" });
    expect(screen.getByText("The database file needs attention.")).toBeVisible();
    expect(screen.queryByText("The database file is fine.")).not.toBeInTheDocument();
  });

  it("restarts once on idle then says the check never started", async () => {
    const user = userEvent.setup();
    let posts = 0;
    apiMock.mockImplementation(async (path) => {
      if (path === "/system/database/integrity") {
        posts++;
        return { json: async () => ({ status: "running" }) };
      }
      if (path.endsWith("/status")) return { json: async () => ({ status: "idle" }) };
      return { json: async () => ({}) };
    });
    render(<AboutCategory settings={{ updates: {} }} onUpdateSourceSave={vi.fn()} isAdmin />);
    await user.click(screen.getByRole("button", { name: "Check the database file" }));
    expect(await screen.findByText(/hasn't started yet/)).toBeVisible();
    expect(posts).toBe(2);
  });
});
