import { describe, expect, it, vi, beforeEach } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router-dom";
import SetupPage from "./SetupPage";
import { AuthProvider } from "../context/AuthContext";
import { ToastProvider } from "@libreloom/ui/context/ToastContext.jsx";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

function healthyPreflight() {
  return {
    healthy: true,
    checks: {
      database: { status: "passed", category: "system" },
      data_path_writable: { status: "passed", category: "storage" },
      logs_path_writable: { status: "passed", category: "storage" },
      disk_space: {
        status: "passed",
        category: "system",
        details: { free_bytes: 8_000_000_000, free_human: "8.0 GB" },
      },
      clock: { status: "passed", category: "system" },
    },
  };
}

function stubFetch({
  network = {},
  setup = { name: "Luna", setup_completed: false, current_step: "welcome", step_data: {} },
  hasAdmin = false,
  connectActive = false,
  offLan = false,
  deviceTokenSet = undefined,
  connect = /** @type {Record<string, unknown>} */ ({}),
  me = null,
  passwordCheck = /** @type {Record<string, unknown>} */ ({ status: "clean" }),
} = {}) {
  return vi.fn(async (url, init) => {
    const u = String(url);
    const method = (init?.method || "GET").toUpperCase();
    if (u.includes("/auth/password-check")) return jsonResponse(passwordCheck);
    if (u.includes("/auth/me")) {
      if (me) return jsonResponse(me);
      return jsonResponse({}, 401);
    }
    if (u.includes("/auth/status")) {
      return jsonResponse({ has_admin: hasAdmin, connect_active: connectActive, setup_off_lan: offLan, device_token_set: deviceTokenSet });
    }
    if (u.includes("/api/v1/connect/status")) {
      return jsonResponse({
        connect_active: connectActive,
        enabled: Boolean(connect.hostname || connect.domain),
        hostname: null,
        domain: null,
        ...connect,
      });
    }
    if (u.includes("/api/v1/network/addresses")) {
      const net = /** @type {Record<string, any>} */ (network);
      const conn = /** @type {Record<string, any>} */ (connect);
      const ipv4 = (net.ipv4 || []).filter(Boolean);
      const active = Boolean(conn.connect_active ?? connectActive);
      const remote = active && !conn.connect_error ? (conn.hostname || conn.domain || "") : "";
      const lanBlocked = Boolean(active && !conn.lan_override);
      return jsonResponse({
        remote: remote ? { host: remote, url: `https://${remote}` } : null,
        local: !lanBlocked && ipv4.length > 0
          ? [{ host: "luna.local", url: "http://luna.local" }, ...ipv4.map((ip) => ({ host: ip, url: `http://${ip}` }))]
          : [],
        lan_blocked: lanBlocked,
      });
    }
    if (u.includes("/api/v1/setup/preflight")) return jsonResponse(healthyPreflight());
    if (u.includes("/api/v1/setup/fetch-mag") && method === "POST") {
      return jsonResponse({ ok: false, source: "none", attempts: 0 });
    }
    if (u.includes("/api/v1/setup") && method === "POST") {
      const body = init?.body ? JSON.parse(init.body) : {};
      return jsonResponse({
        name: body.name || setup.name || "Luna",
        setup_completed: body.setup_completed ?? setup.setup_completed ?? false,
        current_step: body.current_step || setup.current_step || "welcome",
        step_data: body.step_data || setup.step_data || {},
      });
    }
    if (u.includes("/api/v1/setup")) return jsonResponse(setup);
    if (u.includes("/network/wifi/scan")) return jsonResponse([]);
    if (u.includes("/network/wifi")) {
      return jsonResponse({ available: true, connected: false, ssid: null, ip_address: null, state: "disconnected" });
    }
    if (u.includes("/network/status")) {
      return jsonResponse({
        ethernet_connected: false,
        wifi_interface: null,
        wifi_connected: false,
        has_default_route: false,
        interfaces: [],
        ipv4: [],
        ...network,
      });
    }
    return jsonResponse({ error: "not found" }, 404);
  });
}

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="setup-location">{location.pathname}{location.search}{location.hash}</output>;
}

function renderSetup(initialEntry = "/setup", { probeLocation = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialEntry]}>
        <ToastProvider>
          <AuthProvider>
            <SetupPage />
            {probeLocation ? <LocationProbe /> : null}
          </AuthProvider>
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

/** Walks the account step; returns the device token field when it is asked for. */
async function openDeviceTokenField({ prefilled = false, asked = true } = {}) {
  fireEvent.click(await screen.findByRole("button", { name: /Begin setup/i }));
  await screen.findByRole("heading", { name: /System check/i });
  // The check runs in the background; Continue appears when it finishes.
  fireEvent.click(await screen.findByRole("button", { name: /^Continue$/i }));
  await screen.findByRole("heading", { name: /Create your account/i });
  fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
  fireEvent.change(screen.getByLabelText(/Pick a username/i), { target: { value: "alex" } });
  fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
  fireEvent.change(screen.getByLabelText(/Choose a password/i), { target: { value: "SecurePass123!" } });
  fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
  // The breach check runs before this step opens.
  fireEvent.change(await screen.findByLabelText(/Confirm your password/i), { target: { value: "SecurePass123!" } });
  if (prefilled || !asked) return null;
  fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
  return screen.findByLabelText(/^Device token/i);
}

/** Registration succeeds and records the exact body the page submitted. */
function stubRegistration(options = {}) {
  const state = { body: null };
  const account = { id: "u1", username: "alex", display_name: "Alex", role: "admin" };
  const fetchMock = vi.fn(async (url, init) => {
    const u = String(url);
    const method = (init?.method || "GET").toUpperCase();
    if (u.includes("/auth/register") && method === "POST") {
      state.body = JSON.parse(init.body);
      return jsonResponse(account);
    }
    if (u.includes("/auth/login") && method === "POST") return jsonResponse(account);
    return stubFetch({
      ...options,
      hasAdmin: Boolean(state.body),
      me: state.body ? account : null,
    })(url, init);
  });
  return { fetchMock, state };
}

describe("SetupPage", () => {
  beforeEach(() => {
    vi.unstubAllGlobals();
  });

  it("opens on welcome with the logo, tagline, and begin button", async () => {
    vi.stubGlobal("fetch", stubFetch({ network: { ipv4: ["192.168.1.20"] } }));
    renderSetup();
    expect(await screen.findByRole("heading", { name: "Welcome." })).toBeTruthy();
    expect(screen.getByText(/get Luna set up for you/i)).toBeTruthy();
    expect(screen.queryByText("luna.local")).toBeNull();
    expect(screen.queryByText("192.168.1.20")).toBeNull();
    expect(screen.queryByText(/On your home internet only/i)).toBeNull();
    expect(screen.queryByText(/On your home network only/i)).toBeNull();
    expect(screen.queryByText(/Everywhere/i)).toBeNull();
    expect(screen.queryByText("http://luna")).toBeNull();
    expect(screen.queryByText("http://169.254.42.42")).toBeNull();
    expect(screen.queryByText(/Luna Setup/i)).toBeNull();
    expect(screen.getByRole("button", { name: /Begin setup/i })).toBeTruthy();
  });

  it("glides the setup card height between steps", async () => {
    vi.stubGlobal("fetch", stubFetch());
    let innerHeight = 100;
    /** @type {{ target: Element, cb: ResizeObserverCallback }[]} */
    const callbacks = [];
    vi.stubGlobal("ResizeObserver", class {
      /** @type {ResizeObserverCallback} */
      cb;
      /** @param {ResizeObserverCallback} cb */
      constructor(cb) {
        this.cb = cb;
      }
      observe(target) {
        if (target?.getAttribute?.("data-slot") === "card") {
          Object.defineProperty(target, "offsetHeight", {
            configurable: true,
            get: () => innerHeight,
          });
          callbacks.push({ target, cb: this.cb });
        }
        this.cb([], /** @type {any} */ ({}));
      }
      disconnect() {}
      unobserve() {}
    });
    /** @type {{ frames: Keyframe[] }[]} */
    const played = [];
    HTMLElement.prototype.animate = /** @type {any} */ (function animate(frames) {
      const anim = {
        frames,
        currentTime: 0,
        onfinish: null,
        oncancel: null,
        cancel: vi.fn(),
        pause: vi.fn(),
        play: vi.fn(),
      };
      played.push(anim);
      return anim;
    });

    try {
      renderSetup();
      await screen.findByRole("heading", { name: "Welcome." });
      const clip = /** @type {HTMLElement | null} */ (
        document.querySelector('[data-slot="setup-page"] [data-slot="card-clip"]')
      );
      const card = document.querySelector('[data-slot="setup-page"] [data-slot="card"][data-surface="secondary"]');
      expect(clip).toBeTruthy();
      expect(clip.className).toContain("max-w-md");
      expect(card).toBeTruthy();

      // First measurement pins the natural height without a glide.
      await act(async () => {
        await new Promise((r) => requestAnimationFrame(r));
      });
      const heightGlides = () => played.filter((anim) => "height" in (anim.frames[0] || {}));
      expect(heightGlides()).toHaveLength(0);
      expect(clip.style.height).toBe("100px");

      // A step change glides from the height on screen to the new content height.
      innerHeight = 260;
      fireEvent.click(screen.getByRole("button", { name: /Begin setup/i }));
      await screen.findByRole("heading", { name: /System check/i });
      act(() => {
        callbacks
          .filter(({ target }) => target === card)
          .forEach(({ cb }) => cb([], /** @type {any} */ ({})));
      });
      expect(heightGlides()).toHaveLength(1);
      expect(heightGlides()[0].frames[0]).toMatchObject({ height: "100px" });
      expect(heightGlides()[0].frames.at(-1)).toMatchObject({ height: "260px" });
      expect(clip.hasAttribute("data-height-animating")).toBe(true);
    } finally {
      delete (/** @type {any} */ (HTMLElement.prototype)).animate;
    }
  });

  it("lands on Welcome when the saved setup read never answers, instead of holding the loading card", async () => {
    const base = stubFetch();
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && String(url).endsWith("/api/v1/setup")) {
        throw new TypeError("Failed to fetch");
      }
      return base(url, init);
    }));
    renderSetup();
    expect(await screen.findByRole("heading", { name: "Welcome." })).toBeTruthy();
  });

  it("lands on the account step when the setup read needs sign-in but an Admin exists", async () => {
    const base = stubFetch({ hasAdmin: true });
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      const method = (init?.method || "GET").toUpperCase();
      if (method === "GET" && String(url).endsWith("/api/v1/setup")) {
        return jsonResponse({ error: "Sign in to view setup." }, 401);
      }
      return base(url, init);
    }));
    renderSetup();
    expect(await screen.findByRole("heading", { name: /Sign in to continue/i })).toBeTruthy();
  });

  it("advances to system check then Create your account when Begin setup is clicked", async () => {
    const fetchMock = stubFetch();
    vi.stubGlobal("fetch", fetchMock);
    renderSetup();
    fireEvent.click(await screen.findByRole("button", { name: /Begin setup/i }));
    expect(await screen.findByRole("heading", { name: /System check/i })).toBeTruthy();
    expect(screen.getByText(/2\s*\/\s*5/)).toBeTruthy();
    fireEvent.click(await screen.findByRole("button", { name: /^Continue$/i }));
    expect(await screen.findByRole("heading", { name: /Create your account/i })).toBeTruthy();
    expect(screen.getByText(/3\s*\/\s*5/)).toBeTruthy();
    await waitFor(() => {
      const progressPosts = fetchMock.mock.calls.filter(([url, init]) => {
        return String(url).includes("/api/v1/setup") && (init?.method || "GET").toUpperCase() === "POST";
      });
      const savePost = progressPosts.find(([, init]) => {
        const body = init?.body ? JSON.parse(init.body) : {};
        return body.current_step === "account" && body.step_data?.preflight_passed === true;
      });
      expect(savePost).toBeTruthy();
    });
  });

  it("resumes at the saved setup step on load", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "account",
          step_data: { network_connected: true },
        },
      }),
    );
    renderSetup();
    expect(await screen.findByRole("heading", { name: /Create your account/i })).toBeTruthy();
    const nameInput = screen.getByLabelText(/What's your name/i);
    expect(nameInput).toBeTruthy();
    expect(document.activeElement).toBe(nameInput);
  });

  it("does not attach a substep slide/pop class to the name field on first account paint", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "account",
          step_data: { network_connected: true },
        },
      }),
    );
    renderSetup();
    const input = await screen.findByLabelText(/What's your name/i);
    // First paint is still: the step and its fields do not slide in.
    const form = input.closest("form");
    expect(form).toBeTruthy();
    expect(form.querySelectorAll("[class*='m-axis-x']").length).toBe(0);
  });

  it("slides the username field in after continuing from the name substep and immediately focuses it", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "account",
          step_data: { network_connected: true },
        },
      }),
    );
    renderSetup();
    fireEvent.click(await screen.findByRole("button", { name: /^Continue$/i }));
    const username = await screen.findByLabelText(/Pick a username/i);
    expect(document.activeElement).toBe(username);
    const form = username.closest("form");
    expect(form.querySelector('[data-slot="one-shot-slide"]')).toBeTruthy();
  });

  it("immediately sends focus to the Luna name input on the Name step", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "name",
          step_data: { network_connected: true, preflight_passed: true, account_completed: true },
        },
      }),
    );
    renderSetup();
    const nameInput = await screen.findByPlaceholderText("e.g. Family Luna");
    expect(document.activeElement).toBe(nameInput);
  });

  it("drops SetupCard slide classes after the step entrance animation ends", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "account",
          step_data: { network_connected: true },
        },
      }),
    );
    renderSetup();
    await screen.findByRole("heading", { name: /Create your account/i });
    const slide = document.querySelector('[data-slot="one-shot-slide"]');
    expect(slide).toBeTruthy();
    // The entrance is one shot: the slide class is dropped when it ends.
    await waitFor(() => expect(slide).toHaveAttribute("data-animating", "false"));
  });

  it("drops account substep slide classes after the field entrance animation ends", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "account",
          step_data: { network_connected: true },
        },
      }),
    );
    renderSetup();
    fireEvent.click(await screen.findByRole("button", { name: /^Continue$/i }));
    const username = await screen.findByLabelText(/Pick a username/i);
    const form = username.closest("form");
    const slide = form.querySelector('[data-slot="one-shot-slide"]');
    expect(slide).toBeTruthy();
    await waitFor(() => {
      expect(slide).toHaveAttribute("data-animating", "false");
      expect(slide.className).not.toMatch(/m-axis-x/);
    });
  });

  it("shows username rules on the username step instead of waiting for Create account", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "account",
          step_data: { network_connected: true },
        },
      }),
    );
    renderSetup();
    fireEvent.click(await screen.findByRole("button", { name: /^Continue$/i }));

    const username = await screen.findByLabelText(/Pick a username/i);
    fireEvent.change(username, { target: { value: "hello world" } });

    expect(
      await screen.findByText(/Usernames are 3-32 letters, numbers, dots, dashes, or underscores/i),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: /Continue/i })).toBeDisabled();
    expect(screen.queryByLabelText(/Choose a password/i)).toBeNull();

    fireEvent.change(username, { target: { value: "alex" } });
    expect(
      screen.queryByText(/Usernames are 3-32 letters, numbers, dots, dashes, or underscores/i),
    ).toBeNull();
    expect(screen.getByRole("button", { name: /Continue/i })).not.toBeDisabled();
  });

  it("blocks an overlong display name before the username step", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "account",
          step_data: { network_connected: true },
        },
      }),
    );
    renderSetup();
    const name = await screen.findByLabelText(/What's your name/i);
    fireEvent.change(name, { target: { value: "x".repeat(81) } });
    expect(await screen.findByText(/Names can be up to 80 characters/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Continue/i })).toBeDisabled();
  });

  it("hides the password policy hint once the strength checklist is visible", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        network: { ethernet_connected: true, has_default_route: true, ipv4: ["192.168.1.8"] },
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "account",
          step_data: { network_connected: true },
        },
      }),
    );
    renderSetup();
    fireEvent.click(await screen.findByRole("button", { name: /^Continue$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Continue/i }));
    fireEvent.change(screen.getByLabelText(/Pick a username/i), { target: { value: "alex" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    const passwordInput = await screen.findByLabelText(/Choose a password/i);
    expect(passwordInput.getAttribute("placeholder")).toBe('Not "a1!", please.');
    expect(
      screen.getByText("At least 12 characters, with a letter and a number"),
    ).toBeTruthy();

    fireEvent.change(passwordInput, { target: { value: "abc" } });
    expect(
      screen.queryByText("At least 12 characters, with a letter and a number"),
    ).toBeNull();
    expect(screen.getByText("12+ chars")).toBeTruthy();
    expect(screen.getByText("Not strong enough yet")).toBeTruthy();
  });

  /** Walks to the password step with a LAN setup. */
  async function openPasswordStep(options = {}) {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        network: { ethernet_connected: true, has_default_route: true, ipv4: ["192.168.1.8"] },
        setup: {
          name: "Luna",
          setup_completed: false,
          current_step: "account",
          step_data: { network_connected: true },
        },
        ...options,
      }),
    );
    renderSetup();
    fireEvent.click(await screen.findByRole("button", { name: /^Continue$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Continue/i }));
    fireEvent.change(screen.getByLabelText(/Pick a username/i), { target: { value: "alex" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    return screen.findByLabelText(/Choose a password/i);
  }

  it("stops a breached password on the password step, before it is confirmed", async () => {
    const passwordInput = await openPasswordStep({
      passwordCheck: { status: "breached", message: "That password is in known data breaches, so it is not safe. Choose a different password." },
    });
    fireEvent.change(passwordInput, { target: { value: "password1234" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    expect(await screen.findByText(/known data breaches/i)).toBeTruthy();
    expect(screen.getByLabelText(/Choose a password/i)).toBeTruthy();
    expect(screen.queryByLabelText(/Confirm your password/i)).toBeNull();
  });

  it("clears the breach notice when the password is changed and lets a clean one through", async () => {
    const check = vi.fn(async (u, init) => {
      const { password } = JSON.parse(init.body);
      return jsonResponse(password === "password1234"
        ? { status: "breached", message: "In a breach." }
        : { status: "clean" });
    });
    const base = stubFetch({
      network: { ethernet_connected: true, has_default_route: true, ipv4: ["192.168.1.8"] },
      setup: { name: "Luna", setup_completed: false, current_step: "account", step_data: { network_connected: true } },
    });
    vi.stubGlobal("fetch", vi.fn((url, init) => (String(url).includes("/auth/password-check") ? check(url, init) : base(url, init))));
    renderSetup();
    fireEvent.click(await screen.findByRole("button", { name: /^Continue$/i }));
    fireEvent.click(await screen.findByRole("button", { name: /Continue/i }));
    fireEvent.change(screen.getByLabelText(/Pick a username/i), { target: { value: "alex" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));

    const passwordInput = await screen.findByLabelText(/Choose a password/i);
    fireEvent.change(passwordInput, { target: { value: "password1234" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    expect(await screen.findByText("In a breach.")).toBeTruthy();

    fireEvent.change(passwordInput, { target: { value: "SecurePass123!" } });
    expect(screen.queryByText("In a breach.")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    expect(await screen.findByLabelText(/Confirm your password/i)).toBeTruthy();
  });

  it("lets the person continue when the breach check cannot run", async () => {
    const passwordInput = await openPasswordStep({ passwordCheck: { status: "unavailable" } });
    fireEvent.change(passwordInput, { target: { value: "SecurePass123!" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    expect(await screen.findByLabelText(/Confirm your password/i)).toBeTruthy();
  });

  it("asks for the device token when Luna says setup is off the home network", async () => {
    vi.stubGlobal("fetch", stubFetch({
      network: { ethernet_connected: true, has_default_route: true, ipv4: ["192.168.1.8"] },
      offLan: true,
    }));
    renderSetup();

    const token = await openDeviceTokenField();
    expect(token).toHaveValue("");
    expect(token).toHaveAttribute("placeholder", "****-****-****-****-****");
    expect(screen.getByText(/quick-start guide/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /Create account/i })).toBeDisabled();
    expect(screen.queryByLabelText(/setup key/i)).toBeNull();
  });

  it("replaces the account form when Luna has no device token", async () => {
    vi.stubGlobal("fetch", stubFetch({
      network: { ethernet_connected: true, has_default_route: true, ipv4: ["192.168.1.8"] },
      setup: {
        name: "Luna",
        setup_completed: false,
        current_step: "account",
        step_data: { network_connected: true, preflight_passed: true },
      },
      offLan: true,
      deviceTokenSet: false,
    }));
    renderSetup();

    expect(
      await screen.findByText("This Luna has no device token, so finish setup from the same network as Luna."),
    ).toBeTruthy();
    expect(screen.queryByLabelText(/What's your name/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /Create account/i })).toBeNull();
    expect(screen.getByRole("button", { name: /Try again/i })).toBeTruthy();
  });

  it("reloads the status from Try again and shows the form once a token exists", async () => {
    let tokenSet = false;
    const base = stubFetch({
      network: { ethernet_connected: true, has_default_route: true, ipv4: ["192.168.1.8"] },
      setup: {
        name: "Luna",
        setup_completed: false,
        current_step: "account",
        step_data: { network_connected: true, preflight_passed: true },
      },
      offLan: true,
    });
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (String(url).includes("/auth/status")) {
        return jsonResponse({ has_admin: false, connect_active: false, setup_off_lan: true, device_token_set: tokenSet });
      }
      return base(url, init);
    }));
    renderSetup();

    await screen.findByText("This Luna has no device token, so finish setup from the same network as Luna.");
    tokenSet = true;
    fireEvent.click(screen.getByRole("button", { name: /Try again/i }));
    expect(await screen.findByLabelText(/What's your name/i)).toBeTruthy();
  });

  it("never asks for a device token on the home network", async () => {
    const { fetchMock, state } = stubRegistration({
      network: { ethernet_connected: true, has_default_route: true, ipv4: ["192.168.1.8"] },
      offLan: false,
    });
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("location", { ...window.location, hostname: "luna.local", pathname: "/setup" });
    renderSetup();

    await openDeviceTokenField({ asked: false });
    expect(screen.queryByLabelText(/^Device token/i)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Create account/i }));

    await waitFor(() => expect(state.body).not.toBeNull());
    expect(state.body).not.toHaveProperty("device_token");
  });

  it("submits the typed device token ungrouped as device_token", async () => {
    const { fetchMock, state } = stubRegistration({
      network: { ethernet_connected: true, has_default_route: true },
      offLan: true,
    });
    vi.stubGlobal("fetch", fetchMock);
    renderSetup();

    const token = await openDeviceTokenField();
    fireEvent.change(token, { target: { value: "7k4m-2q9x-r8n3-6t5w-1pzh" } });
    fireEvent.click(screen.getByRole("button", { name: /Create account/i }));

    await waitFor(() => expect(state.body).not.toBeNull());
    expect(state.body.device_token).toBe("7K4M2Q9XR8N36T5W1PZH");
  });

  it("auto-formats the device token as it is typed", async () => {
    stubRegistration({
      network: { ethernet_connected: true, has_default_route: true },
      offLan: true,
    });
    renderSetup();

    const token = await openDeviceTokenField();
    fireEvent.change(token, { target: { value: "7k4m2q9x" } });
    expect(token).toHaveValue("7K4M-2Q9X");
    fireEvent.change(token, { target: { value: "7k4m-2q9x r8n3-6t5w-1pzh" } });
    expect(token).toHaveValue("7K4M-2Q9X-R8N3-6T5W-1PZH");
  });

  it("consumes the token fragment, removes it from the URL, and submits it", async () => {
    const { fetchMock, state } = stubRegistration({
      network: { ethernet_connected: true, has_default_route: true, ipv4: ["192.168.1.8"] },
      offLan: true,
    });
    vi.stubGlobal("fetch", fetchMock);

    renderSetup("/setup?keep=1#token=7K4M-2Q9X-R8N3-6T5W-1PZH", { probeLocation: true });
    await waitFor(() => expect(screen.getByTestId("setup-location")).toHaveTextContent("/setup?keep=1"));
    expect(screen.getByTestId("setup-location")).not.toHaveTextContent("7K4M");
    await openDeviceTokenField({ prefilled: true });

    expect(screen.queryByLabelText(/^Device token/i)).toBeNull();
    expect(screen.getByRole("button", { name: /Create account/i })).toBeTruthy();
    expect(screen.getByText(/4\s*of\s*4/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /Create account/i }));

    await waitFor(() => expect(state.body).not.toBeNull());
    expect(state.body.device_token).toBe("7K4M2Q9XR8N36T5W1PZH");
  });

  it("strips ?token= without accepting it", async () => {
    const { fetchMock } = stubRegistration({
      network: { ethernet_connected: true, has_default_route: true },
      offLan: true,
    });
    vi.stubGlobal("fetch", fetchMock);
    renderSetup("/setup?token=QUERY-TOKEN&keep=1", { probeLocation: true });

    await waitFor(() => expect(screen.getByTestId("setup-location")).toHaveTextContent("/setup?keep=1"));
    expect(screen.getByTestId("setup-location")).not.toHaveTextContent("QUERY-TOKEN");
    const token = await openDeviceTokenField();
    expect(token).toHaveValue("");
  });

  describe("no recovery phrase step", () => {
    const ADMIN = { id: "1", username: "admin", display_name: "Admin", role: "admin" };
    const accountDone = {
      name: "Luna",
      setup_completed: false,
      current_step: "account",
      step_data: { network_connected: true, preflight_passed: true, account_completed: true },
    };

    it("goes from Account straight to Name, counting 4 / 5", async () => {
      vi.stubGlobal("fetch", stubFetch({ setup: accountDone, hasAdmin: true, me: { ...ADMIN, phrase_set: false } }));
      renderSetup();
      expect(await screen.findByPlaceholderText("e.g. Family Luna")).toBeTruthy();
      expect(screen.getByText(/4\s*\/\s*5/)).toBeTruthy();
      expect(screen.queryByRole("heading", { name: "Write down your recovery phrase" })).toBeNull();
    });

    it("finishes setup without ever asking for a phrase", async () => {
      const fetchMock = stubFetch({ setup: { ...accountDone, current_step: "name" }, hasAdmin: true, me: { ...ADMIN, phrase_set: false } });
      vi.stubGlobal("fetch", fetchMock);
      renderSetup();
      await screen.findByPlaceholderText("e.g. Family Luna");
      fireEvent.click(await screen.findByRole("button", { name: /Finish setup/i }));
      expect(await screen.findByRole("button", { name: /Go to dashboard/i })).toBeTruthy();
      const paths = fetchMock.mock.calls.map(([url]) => String(url));
      expect(paths.some((u) => u.includes("/cloud/identity") || u.includes("/cloud/phrase"))).toBe(false);
    });

    it("resuming on the dropped phrase step lands on Name", async () => {
      vi.stubGlobal(
        "fetch",
        stubFetch({ setup: { ...accountDone, current_step: "phrase" }, hasAdmin: true, me: { ...ADMIN, phrase_set: false } }),
      );
      renderSetup();
      expect(await screen.findByPlaceholderText("e.g. Family Luna")).toBeTruthy();
    });

    it("signed out on the naming step shows the account sign-in", async () => {
      vi.stubGlobal("fetch", stubFetch({ setup: { ...accountDone, current_step: "name" }, hasAdmin: true }));
      renderSetup();
      expect(await screen.findByRole("heading", { name: /Sign in to continue/i })).toBeTruthy();
    });
  });

  it("automatically focuses the Go to dashboard button on the Done step", async () => {
    vi.stubGlobal(
      "fetch",
      stubFetch({
        setup: {
          name: "Luna Box",
          setup_completed: false,
          current_step: "name",
          step_data: { account_completed: true },
        },
        hasAdmin: true,
        me: { id: "1", username: "admin", display_name: "Admin", role: "admin" },
      }),
    );

    renderSetup();

    const finishButton = await screen.findByRole("button", { name: /Finish setup/i });
    fireEvent.click(finishButton);

    const goDashboardButton = await screen.findByRole("button", { name: /Go to dashboard/i });
    expect(goDashboardButton).toBeTruthy();

    await waitFor(() => {
      expect(document.activeElement).toBe(goDashboardButton);
    });
  });

  it("names account creation and offers status detail when Luna answers with a bare 500", async () => {
    const base = stubFetch({
      setup: { name: "Luna", setup_completed: false, current_step: "account", step_data: { preflight_passed: true } },
    });
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (String(url).includes("/auth/register") && (init?.method || "GET").toUpperCase() === "POST") {
        return new Response("", { status: 500 });
      }
      return base(url, init);
    }));

    renderSetup();
    await screen.findByRole("heading", { name: /Create your account/i });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    fireEvent.change(screen.getByLabelText(/Pick a username/i), { target: { value: "alex" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    fireEvent.change(screen.getByLabelText(/Choose a password/i), { target: { value: "SecurePass123!" } });
    fireEvent.click(screen.getByRole("button", { name: /Continue/i }));
    fireEvent.change(await screen.findByLabelText(/Confirm your password/i), { target: { value: "SecurePass123!" } });
    fireEvent.click(screen.getByRole("button", { name: /Create account/i }));

    expect(await screen.findByText(
      "Luna couldn't create your account. Your answers are still here, so try again in a moment.",
    )).toBeTruthy();
    expect(screen.queryByText(/Luna had a problem and could not finish this/)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "More about this error" }));
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Luna answered with status 500 while creating your account.");
  });

  it("names saving progress and offers status detail when the progress write returns a bare 500", async () => {
    const base = stubFetch();
    vi.stubGlobal("fetch", vi.fn(async (url, init) => {
      if (String(url).endsWith("/api/v1/setup") && (init?.method || "GET").toUpperCase() === "POST") {
        return new Response("", { status: 500 });
      }
      return base(url, init);
    }));

    renderSetup();
    fireEvent.click(await screen.findByRole("button", { name: /Begin setup/i }));

    expect(await screen.findByText(
      "Luna couldn't save your setup progress. You're still on the same step, so try again in a moment.",
    )).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Welcome." })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "More about this error" }));
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip.textContent).toContain("Luna answered with status 500 while saving your setup progress.");
  });
});
