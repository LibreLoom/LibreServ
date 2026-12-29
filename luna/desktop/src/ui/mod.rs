mod adaptive;
mod backup_page;
mod folder_browser;
mod form_dialog;
mod login;
mod notices;
mod settings_page;
mod status_page;
mod sync_page;
mod window;

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;
use gtk::gio;
use gtk::glib;

use luna_desktop::AppState;
use luna_desktop::instance::{self, InstanceEvent};
use luna_desktop::tray::{TrayCmd, TrayHandle, spawn_tray};

use login::LoginView;
use window::ShellView;

fn load_app_css() {
    let provider = gtk::CssProvider::new();
    provider.load_from_string(include_str!("../../resources/style.css"));
    if let Some(display) = gtk::gdk::Display::default() {
        gtk::style_context_add_provider_for_display(
            &display,
            &provider,
            gtk::STYLE_PROVIDER_PRIORITY_APPLICATION,
        );
    }
}

/// Hand freed heap back to the system. A closed window frees its surface,
/// textures and caches into malloc's free lists, which otherwise stay resident
/// for as long as the app sits in the tray.
fn release_freed_memory() {
    #[cfg(all(target_os = "linux", target_env = "gnu"))]
    {
        unsafe extern "C" {
            fn malloc_trim(pad: usize) -> i32;
        }
        // SAFETY: glibc's malloc_trim only walks malloc's own free lists.
        unsafe {
            malloc_trim(0);
        }
    }
}

/// Draw with the CPU instead of OpenGL or Vulkan. These screens are forms and
/// lists that redraw rarely, and GDK loads the GPU driver as soon as it opens
/// the display, even with the window closed: on a software (llvmpipe) driver
/// that alone is ~75 MB of the ~140 MB the app held in the tray. Anything the
/// user set themselves wins. Must run before GTK starts and before any thread.
fn prefer_software_rendering() {
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let gdk_set = ["GDK_DISABLE", "GDK_DEBUG"]
            .iter()
            .any(|k| std::env::var_os(k).is_some());
        // A renderer the user picked stays; only cairo (CPU) lets GDK skip
        // the GPU driver too, so that one still gets GL turned off.
        let renderer = std::env::var("GSK_RENDERER").ok();
        let wants_gpu = renderer.as_deref().is_some_and(|r| r != "cairo");
        if gdk_set || wants_gpu {
            return;
        }
        // SAFETY: called first thing in `run`, before any thread is spawned.
        unsafe {
            if renderer.is_none() {
                std::env::set_var("GSK_RENDERER", "cairo");
            }
            if gtk::major_version() == 4 && gtk::minor_version() < 16 {
                std::env::set_var("GDK_DEBUG", "gl-disable,vulkan-disable");
            } else {
                std::env::set_var("GDK_DISABLE", "gl,vulkan");
            }
        }
    }
}

/// Keeps the process alive while the window is hidden (backup/sync continue).
struct KeepAlive {
    _hold: gtk::gio::ApplicationHoldGuard,
    _tray: Option<TrayHandle>,
    _instance: Option<instance::Instance>,
}

/// What the window does with the start-up sign-in check once it lands.
type BootWaiter = Box<dyn FnOnce(luna_desktop::RestoreOutcome)>;

/// The saved sign-in check at start-up. It runs once per process, with or
/// without a window, so syncs and backups start even when the app starts in
/// the background and nobody opens it.
#[derive(Default)]
struct Boot {
    /// `None` while Luna is still being asked.
    outcome: RefCell<Option<luna_desktop::RestoreOutcome>>,
    /// The open window's handler, called once the answer arrives.
    waiter: RefCell<Option<BootWaiter>>,
}

impl Boot {
    fn start(self: &Rc<Self>, state: Arc<AppState>) {
        let this = self.clone();
        let state_jobs = state.clone();
        spawn_blocking(
            move || luna_desktop::restore_session(&state),
            move |outcome| {
                luna_desktop::perf_mark("session");
                *this.outcome.borrow_mut() = Some(outcome.clone());
                let waiter = this.waiter.borrow_mut().take();
                if let Some(waiter) = waiter {
                    // The open window shows the result; its shell starts the jobs.
                    waiter(outcome);
                } else if let luna_desktop::RestoreOutcome::Restored(_) = outcome {
                    spawn_blocking(
                        move || {
                            let _ = luna_desktop::autostart::init_default();
                            luna_desktop::start_all_jobs(&state_jobs);
                        },
                        // Start-up parsed themes and fonts into memory it then freed.
                        |_| release_freed_memory(),
                    );
                }
            },
        );
    }
}

pub fn run() -> glib::ExitCode {
    prefer_software_rendering();
    luna_desktop::ensure_runtime_env();

    let mut args: Vec<String> = std::env::args().collect();
    let background = args.iter().any(|a| a == "--background" || a == "-b");
    let launch_uri = args.iter().find(|a| a.starts_with("luna://")).cloned();
    args.retain(|a| a != "--background" && a != "-b" && !a.starts_with("luna://"));

    // Single instance: if Luna is already running (even with its window hidden
    // or via start-on-boot), ask it to show its window (or hand over the
    // pairing URI) and exit - two copies would race over the same backups,
    // syncs, and ledgers.
    let (instance_tx, instance_rx) = std::sync::mpsc::channel::<InstanceEvent>();
    let instance = match instance::claim(instance_tx, launch_uri.as_deref()) {
        Ok(i) => i,
        Err(()) => return glib::ExitCode::SUCCESS,
    };

    let app = adw::Application::builder()
        .application_id("org.libreloom.LunaDesktop")
        .flags(gio::ApplicationFlags::HANDLES_OPEN)
        .build();

    let state = Arc::new(AppState::default());
    let window_slot: Rc<RefCell<Option<adw::ApplicationWindow>>> = Rc::new(RefCell::new(None));
    let keep_alive: Rc<RefCell<Option<KeepAlive>>> = Rc::new(RefCell::new(None));
    let tray_present = Rc::new(std::cell::Cell::new(false));
    // Held for the whole process — dropping it releases the single-instance lock.
    let instance_slot: Rc<RefCell<Option<instance::Instance>>> =
        Rc::new(RefCell::new(Some(instance)));
    let boot = Rc::new(Boot::default());
    let notices: Rc<RefCell<Option<Rc<notices::Notices>>>> = Rc::new(RefCell::new(None));

    // A `luna://pair` code can arrive from the first launch (argv), another
    // process (single-instance socket), or GApplication open.
    let pending_pair: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(launch_uri));
    let pair_sink: Rc<RefCell<Option<Rc<dyn Fn(String)>>>> = Rc::new(RefCell::new(None));
    let deliver_pair: Rc<dyn Fn(String)> = {
        let pending_pair = pending_pair.clone();
        let pair_sink = pair_sink.clone();
        Rc::new(move |uri| {
            if let Some(sink) = pair_sink.borrow().as_ref() {
                sink(uri);
            } else {
                *pending_pair.borrow_mut() = Some(uri);
            }
        })
    };

    app.connect_startup(|_| load_app_css());

    app.connect_open({
        let window_slot = window_slot.clone();
        let deliver_pair = deliver_pair.clone();
        move |app, files, _| {
            let pair = files
                .iter()
                .map(|f| f.uri())
                .find(|uri| uri.starts_with("luna://"));
            if let Some(win) = window_slot.borrow().as_ref() {
                win.set_visible(true);
                win.present();
            } else {
                app.activate();
            }
            if let Some(uri) = pair {
                deliver_pair(uri.to_string());
            }
        }
    });

    app.connect_activate({
        let state = state.clone();
        let window_slot = window_slot.clone();
        let keep_alive = keep_alive.clone();
        let instance_slot = instance_slot.clone();
        let pending_pair = pending_pair.clone();
        let pair_sink = pair_sink.clone();
        move |app| {
            if let Some(win) = window_slot.borrow().as_ref() {
                win.set_visible(true);
                win.present();
                return;
            }
            let first = keep_alive.borrow().is_none();
            if first {
                // Ensure start on boot is enabled by default unless explicitly disabled.
                if let Err(e) = luna_desktop::autostart::init_default() {
                    eprintln!("luna-desktop: couldn't initialize start on boot default: {e}");
                }
                boot.start(state.clone());
                let n = notices::Notices::new(state.clone());
                n.start();
                *notices.borrow_mut() = Some(n);

                let window_slot = window_slot.clone();
                let app_for_tray = app.clone();
                let tray = spawn_tray(move |cmd| match cmd {
                    TrayCmd::Show => {
                        if let Some(w) = window_slot.borrow().as_ref() {
                            w.set_visible(true);
                            w.present();
                        } else {
                            app_for_tray.activate();
                        }
                    }
                    TrayCmd::Quit => {
                        app_for_tray.quit();
                    }
                });
                tray_present.set(tray.is_some());
                luna_desktop::perf_mark(if tray.is_some() { "tray" } else { "no-tray" });
                if tray.is_none() {
                    eprintln!(
                        "luna-desktop: no system tray host; closing the window minimizes it — use Settings -> Quit {} to stop",
                        luna_desktop::product_name()
                    );
                }
                *keep_alive.borrow_mut() = Some(KeepAlive {
                    _hold: app.hold(),
                    _tray: tray,
                    _instance: instance_slot.borrow_mut().take(),
                });
                // Start-on-boot: no window until someone opens one.
                if background {
                    return;
                }
            }

            let Some(notices) = notices.borrow().clone() else {
                return;
            };
            let win = build_ui(
                app,
                state.clone(),
                &boot,
                &notices,
                pending_pair.clone(),
                pair_sink.clone(),
            );
            *window_slot.borrow_mut() = Some(win.clone());

            // Closing the window keeps backup/sync running. With a tray the
            // window hides and lets go of what it only needs on screen;
            // without one (no tray host — e.g. a broken Linux session)
            // closing must not strand the app, so it minimizes.
            win.set_hide_on_close(true);
            win.connect_close_request({
                let tray_present = tray_present.clone();
                move |w| {
                    if tray_present.get() {
                        w.set_visible(false);
                        // Hidden is not enough: a realized window keeps its
                        // surface, renderer, textures and glyph caches. The
                        // widgets stay, so it reopens exactly as it was.
                        WidgetExt::unrealize(w);
                        glib::timeout_add_seconds_local_once(1, release_freed_memory);
                    } else {
                        w.minimize();
                    }
                    glib::Propagation::Stop
                }
            });

            win.connect_map(|_| {
                luna_desktop::perf_mark("window");
                // Start-up parses themes and fonts into memory it then frees.
                glib::timeout_add_seconds_local_once(5, release_freed_memory);
            });
            win.present();
        }
    });

    // A relaunch of luna-desktop asks the running copy to show its window or
    // hand over a pairing URI.
    {
        let window_slot = window_slot.clone();
        let app = app.clone();
        let deliver_pair = deliver_pair.clone();
        glib::timeout_add_local(std::time::Duration::from_millis(150), move || {
            while let Ok(ev) = instance_rx.try_recv() {
                match ev {
                    InstanceEvent::Show => {
                        if let Some(w) = window_slot.borrow().as_ref() {
                            w.set_visible(true);
                            w.present();
                        } else {
                            app.activate();
                        }
                    }
                    InstanceEvent::Pair(uri) => {
                        if let Some(w) = window_slot.borrow().as_ref() {
                            w.set_visible(true);
                            w.present();
                        } else {
                            app.activate();
                        }
                        deliver_pair(uri);
                    }
                }
            }
            glib::ControlFlow::Continue
        });
    }

    app.run_with_args(&args)
}

fn build_ui(
    app: &adw::Application,
    state: Arc<AppState>,
    boot: &Rc<Boot>,
    notices: &Rc<notices::Notices>,
    pending_pair: Rc<RefCell<Option<String>>>,
    pair_sink: Rc<RefCell<Option<Rc<dyn Fn(String)>>>>,
) -> adw::ApplicationWindow {
    let window = adw::ApplicationWindow::builder()
        .application(app)
        .title("Luna")
        .build();
    adaptive::apply_window_defaults(&window);

    let toast = adw::ToastOverlay::new();
    let stack = gtk::Stack::new();
    stack.set_transition_type(gtk::StackTransitionType::Crossfade);
    toast.set_child(Some(&stack));
    toast.set_vexpand(true);

    let toast_rc = Rc::new(toast);
    notices.attach(&toast_rc);
    let column = gtk::Box::new(gtk::Orientation::Vertical, 0);
    column.append(notices.root());
    column.append(&*toast_rc);
    window.set_content(Some(&column));
    let stack_rc = Rc::new(stack);

    let login_slot: Rc<RefCell<Option<Rc<LoginView>>>> = Rc::new(RefCell::new(None));
    let show_shell = {
        let stack = stack_rc.clone();
        let toast = toast_rc.clone();
        let win = window.clone();
        let state = state.clone();
        let login_slot = login_slot.clone();
        Rc::new(move |info: luna_desktop::SessionInfo| {
            if let Some(child) = stack.child_by_name("shell") {
                stack.remove(&child);
            }
            let shell = ShellView::new(state.clone(), info.clone(), toast.clone(), {
                let stack = stack.clone();
                let login_slot = login_slot.clone();
                Rc::new(move || {
                    if let Some(login) = login_slot.borrow().as_ref() {
                        login.reset();
                    }
                    stack.set_visible_child_name("login");
                })
            });
            stack.add_named(shell.root(), Some("shell"));
            stack.set_visible_child_name("shell");
            win.set_title(Some(&format!("Luna ({})", shell.display_name())));
        })
    };

    let login = Rc::new(LoginView::new(
        state.clone(),
        toast_rc.clone(),
        show_shell.clone(),
    ));
    *login_slot.borrow_mut() = Some(login.clone());
    stack_rc.add_named(login.root(), Some("login"));

    // Signing out stops jobs and forgets the in-memory session at once, then
    // removes the saved token off the GTK main thread.
    let sign_out_async: Rc<dyn Fn()> = {
        let state = state.clone();
        Rc::new(move || {
            let generation = luna_desktop::logout_local(&state);
            spawn_blocking(move || luna_desktop::finish_logout(generation), |_| {});
        })
    };

    // Deliver a pairing handoff to the receiver screen, signing out any old
    // session first so its jobs stop before the new token is tried. A
    // malformed link never signs anyone out. While the saved-session check is
    // still running, hold the URI until it lands.
    {
        let stack = stack_rc.clone();
        let login = login.clone();
        let win = window.clone();
        let toast = toast_rc.clone();
        let pending_pair = pending_pair.clone();
        let sign_out_async = sign_out_async.clone();
        let sink: Rc<dyn Fn(String)> = Rc::new(move |uri: String| {
            if stack.visible_child_name().as_deref() == Some("boot") {
                *pending_pair.borrow_mut() = Some(uri);
                return;
            }
            win.set_visible(true);
            win.present();
            if luna_desktop::pairing::decode(&uri).is_none() {
                if stack.visible_child_name().as_deref() == Some("login") {
                    login.offer_pair(&uri);
                } else {
                    toast_error(
                        &toast,
                        "That didn't include a Luna address and code. Try again in Luna.",
                    );
                }
                return;
            }
            sign_out_async();
            stack.set_visible_child_name("login");
            login.offer_pair(&uri);
        });
        *pair_sink.borrow_mut() = Some(sink);
    }

    // A background request refused with a 401 moves the whole app to the
    // signed-out screen with the exact Reconnect message.
    {
        let stack = stack_rc.clone();
        let login = login.clone();
        let win = window.clone();
        let sign_out_async = sign_out_async.clone();
        glib::timeout_add_seconds_local(1, move || {
            if let Some(base_url) = luna_desktop::rotate::take_reauth_signal() {
                sign_out_async();
                login.show_reconnect(&base_url);
                stack.set_visible_child_name("login");
                win.set_visible(true);
                win.present();
            }
            glib::ControlFlow::Continue
        });
    }

    let boot_label = gtk::Label::new(Some("Checking your sign-in…"));
    boot_label.add_css_class("title-2");
    let boot_box = gtk::Box::new(gtk::Orientation::Vertical, 12);
    boot_box.set_valign(gtk::Align::Center);
    boot_box.set_halign(gtk::Align::Center);
    boot_box.append(&boot_label);
    stack_rc.add_named(&boot_box, Some("boot"));
    stack_rc.set_visible_child_name("boot");

    let show_outcome = {
        let stack = stack_rc.clone();
        let toast = toast_rc.clone();
        let login = login.clone();
        let pending_pair = pending_pair.clone();
        let pair_sink = pair_sink.clone();
        move |outcome: luna_desktop::RestoreOutcome| {
            let pending = pending_pair.borrow_mut().take();
            let pending_valid = pending
                .as_deref()
                .is_some_and(|uri| luna_desktop::pairing::decode(uri).is_some());
            // An injected dev token (auto sign-in) may already have shown the
            // shell before this restore lands - never yank it back to login.
            // Check the screen, not the session: a successful restore fills
            // the session itself, and checking that kept a signed-in app on
            // "Checking your sign-in..." with its syncs and backups never started.
            let mut showing_shell = false;
            if stack.visible_child_name().as_deref() == Some("boot") {
                match outcome {
                    luna_desktop::RestoreOutcome::Restored(info) => {
                        if pending_valid {
                            // A pending pairing replaces the saved sign-in:
                            // do not build the shell or start its jobs first.
                            login.reset();
                            stack.set_visible_child_name("login");
                        } else {
                            show_shell(info);
                            showing_shell = true;
                        }
                    }
                    luna_desktop::RestoreOutcome::NoSession => {
                        login.reset();
                        stack.set_visible_child_name("login");
                        if !pending_valid {
                            login.try_dev_auto_connect();
                        }
                    }
                    luna_desktop::RestoreOutcome::AuthFailed { base_url } => {
                        login.show_reconnect(&base_url);
                        stack.set_visible_child_name("login");
                        if !pending_valid {
                            login.try_dev_auto_connect();
                        }
                    }
                    luna_desktop::RestoreOutcome::Failed(e) => {
                        toast_error(&toast, e);
                        login.reset();
                        stack.set_visible_child_name("login");
                        if !pending_valid {
                            login.try_dev_auto_connect();
                        }
                    }
                }
            }
            if let Some(uri) = pending {
                if !pending_valid
                    && (showing_shell || stack.visible_child_name().as_deref() == Some("shell"))
                {
                    // A malformed link must not sign out a working session.
                    toast_error(
                        &toast,
                        "That didn't include a Luna address and code. Try again in Luna.",
                    );
                    return;
                }
                let sink = pair_sink.borrow().as_ref().cloned();
                if let Some(sink) = sink {
                    sink(uri);
                }
            }
        }
    };

    // Started in the background and opened later: show where things stand
    // now instead of asking Luna again.
    let known = boot.outcome.borrow().clone();
    match known {
        Some(outcome) => show_outcome(outcome),
        None => *boot.waiter.borrow_mut() = Some(Box::new(show_outcome)),
    }

    window
}

/// Run `work` on a background thread; call `then` on the GTK main thread.
pub fn spawn_blocking<T, F, C>(work: F, then: C)
where
    T: Send + 'static,
    F: FnOnce() -> T + Send + 'static,
    C: FnOnce(T) + 'static,
{
    glib::spawn_future_local(async move {
        match gtk::gio::spawn_blocking(work).await {
            Ok(value) => then(value),
            Err(_) => {
                eprintln!("luna-desktop: background task panicked");
            }
        }
    });
}

/// Show an error the person can read all of.
///
/// `AdwToast`'s plain title is a single ellipsized line that disappears in five
/// seconds, so Luna's longer explanations get cut off. A custom title with a
/// wrapping, scrollable, selectable label keeps the whole message in view until
/// it is dismissed.
pub fn toast_error(toast: &adw::ToastOverlay, err: impl AsRef<str>) {
    let label = gtk::Label::new(Some(err.as_ref().trim()));
    label.add_css_class("heading");
    label.set_wrap(true);
    label.set_wrap_mode(gtk::pango::WrapMode::WordChar);
    label.set_max_width_chars(72);
    label.set_selectable(true);
    label.set_halign(gtk::Align::Start);
    label.set_xalign(0.0);
    label.set_margin_top(6);
    label.set_margin_bottom(6);
    label.set_margin_start(6);
    label.set_margin_end(6);

    let scroll = gtk::ScrolledWindow::builder()
        .hscrollbar_policy(gtk::PolicyType::Never)
        .vscrollbar_policy(gtk::PolicyType::Automatic)
        .max_content_height(180)
        .propagate_natural_height(true)
        .child(&label)
        .build();
    let item = adw::Toast::builder()
        .custom_title(&scroll)
        .timeout(0)
        .build();
    toast.add_toast(item);
}

/// Run `tick` when `widget` appears and then every `every` while it stays on
/// screen. The timer exists only while the widget is mapped, so a hidden page
/// or a window closed to the tray runs nothing.
pub fn tick_while_mapped(
    widget: &impl IsA<gtk::Widget>,
    every: std::time::Duration,
    tick: Rc<dyn Fn()>,
) {
    let source: Rc<RefCell<Option<glib::SourceId>>> = Rc::new(RefCell::new(None));
    widget.connect_map({
        let source = source.clone();
        move |_| {
            tick();
            let tick = tick.clone();
            let id = glib::timeout_add_local(every, move || {
                tick();
                glib::ControlFlow::Continue
            });
            if let Some(old) = source.borrow_mut().replace(id) {
                old.remove();
            }
        }
    });
    widget.connect_unmap(move |_| {
        if let Some(id) = source.borrow_mut().take() {
            id.remove();
        }
    });
}
