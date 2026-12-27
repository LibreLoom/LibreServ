use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use adw::prelude::*;
use gtk::gio;
use gtk::glib;

use luna_desktop::AppState;
use luna_desktop::backup::BackupJob;

use super::adaptive::{make_page_toolbar, touch_icon_button};
use super::form_dialog::{FormDialog, confirm_remove, destination_row};
use super::spawn_blocking;
use super::tick_while_mapped;
use super::toast_error;

/// The drive check asks Luna over HTTP, so it runs at most this often.
const DRIVE_CHECK_EVERY: Duration = Duration::from_secs(30);

/// A first copy this big (or this many files) gets a warning first.
const LARGE_UPLOAD_BYTES: u64 = 100_000_000_000;
const LARGE_UPLOAD_FILES: u64 = 100_000;

pub struct BackupPage {
    root: gtk::Widget,
}

impl BackupPage {
    pub fn new(state: Arc<AppState>, toast: Rc<adw::ToastOverlay>) -> Self {
        let outer = gtk::Box::new(gtk::Orientation::Vertical, 0);

        let blurb = gtk::Label::new(Some(
            "Copy folders from this computer onto Luna. Changes you make on Luna do not change the files on this computer.",
        ));
        blurb.set_wrap(true);
        blurb.set_halign(gtk::Align::Start);
        blurb.add_css_class("dim-label");

        let new_btn = gtk::Button::with_label("New backup");
        new_btn.add_css_class("pill");
        new_btn.add_css_class("suggested-action");

        let toolbar = make_page_toolbar(&outer, &blurb, &new_btn);

        let list = gtk::ListBox::new();
        list.set_selection_mode(gtk::SelectionMode::None);
        list.add_css_class("boxed-list");
        list.set_margin_start(16);
        list.set_margin_end(16);
        list.set_margin_bottom(16);
        // Empty boxed-list still draws a border — looks like a thin divider.
        list.set_visible(false);

        let empty = adw::StatusPage::builder()
            .icon_name("folder-download-symbolic")
            .title("No backups yet")
            .description("Create one to copy folders from this computer onto Luna.")
            .vexpand(true)
            .build();

        let content = gtk::Box::new(gtk::Orientation::Vertical, 8);
        content.append(&list);
        content.append(&empty);

        let scrolled = gtk::ScrolledWindow::builder()
            .child(&content)
            .vexpand(true)
            .hscrollbar_policy(gtk::PolicyType::Never)
            .build();
        outer.append(&toolbar);
        outer.append(&scrolled);

        let refresh_slot: Rc<RefCell<Option<Rc<dyn Fn()>>>> = Rc::new(RefCell::new(None));
        let do_refresh = make_refresh(
            state.clone(),
            list.clone(),
            empty.clone(),
            toast.clone(),
            outer.clone(),
            refresh_slot.clone(),
        );
        *refresh_slot.borrow_mut() = Some(do_refresh.clone());
        do_refresh();

        // Hidden pages skip their ticks. Mapping the page again refreshes it at once.
        tick_while_mapped(&outer, Duration::from_secs(2), do_refresh.clone());

        new_btn.connect_clicked({
            let state = state.clone();
            let toast = toast.clone();
            let refresh = do_refresh.clone();
            let outer = outer.clone();
            move |_| {
                open_editor(
                    &outer,
                    state.clone(),
                    toast.clone(),
                    BackupJob {
                        id: String::new(),
                        name: String::new(),
                        sources: vec![],
                        drive_id: String::new(),
                        remote_path: String::new(),
                        running: false,
                    },
                    refresh.clone(),
                );
            }
        });

        Self {
            root: outer.upcast(),
        }
    }

    pub fn root(&self) -> &gtk::Widget {
        &self.root
    }
}

fn make_refresh(
    state: Arc<AppState>,
    list: gtk::ListBox,
    empty: adw::StatusPage,
    toast: Rc<adw::ToastOverlay>,
    parent: gtk::Box,
    refresh_slot: Rc<RefCell<Option<Rc<dyn Fn()>>>>,
) -> Rc<dyn Fn()> {
    let last_drive_check: Rc<Cell<Option<Instant>>> = Rc::new(Cell::new(None));
    let no_drives = Rc::new(Cell::new(false));
    Rc::new(move || {
        let state = state.clone();
        let list = list.clone();
        let empty = empty.clone();
        let toast = toast.clone();
        let parent = parent.clone();
        let refresh_slot = refresh_slot.clone();
        let no_drives = no_drives.clone();
        let state_for_ui = state.clone();
        let check_drives = last_drive_check
            .get()
            .is_none_or(|at| at.elapsed() >= DRIVE_CHECK_EVERY);
        if check_drives {
            last_drive_check.set(Some(Instant::now()));
        }
        spawn_blocking(
            move || {
                let jobs = luna_desktop::backup::load_jobs();
                let progress = state
                    .backup_progress
                    .lock()
                    .map(|m| m.clone())
                    .unwrap_or_default();
                let checked_drives = check_drives.then(|| {
                    // Only a real empty list counts: an error (Luna off, bad
                    // token) is not "no drives", and the job rows report it.
                    luna_desktop::list_drives(&state)
                        .map(|d| d.is_empty())
                        .unwrap_or(false)
                });
                (jobs, progress, checked_drives)
            },
            move |(jobs, progress, checked_drives)| {
                if let Some(empty_now) = checked_drives {
                    no_drives.set(empty_now);
                }
                let no_drives = no_drives.get();
                while let Some(row) = list.row_at_index(0) {
                    list.remove(&row);
                }
                let refresh = refresh_slot
                    .borrow()
                    .clone()
                    .unwrap_or_else(|| Rc::new(|| {}));
                for job in jobs {
                    let p = progress.get(&job.id).cloned().unwrap_or_default();
                    let row = build_job_row(
                        state_for_ui.clone(),
                        toast.clone(),
                        &parent,
                        job,
                        &p,
                        refresh.clone(),
                    );
                    list.append(&row);
                }
                let is_empty = list.row_at_index(0).is_none();
                if is_empty {
                    if no_drives {
                        empty.set_icon_name(Some("dialog-warning-symbolic"));
                        empty.set_title("No drives");
                        empty.set_description(Some(
                            "No drives on Luna that you can use. Make sure a drive is plugged in to Luna, or ask an Admin for access.",
                        ));
                    } else {
                        empty.set_icon_name(Some("folder-download-symbolic"));
                        empty.set_title("No backups yet");
                        empty.set_description(Some(
                            "Create one to copy folders from this computer onto Luna.",
                        ));
                    }
                }
                empty.set_visible(is_empty);
                list.set_visible(!is_empty);
            },
        );
    })
}

fn build_job_row(
    state: Arc<AppState>,
    toast: Rc<adw::ToastOverlay>,
    parent: &gtk::Box,
    job: BackupJob,
    progress: &luna_desktop::backup::BackupProgress,
    refresh: Rc<dyn Fn()>,
) -> adw::ActionRow {
    let title = if job.name.is_empty() {
        "Backup".to_string()
    } else {
        job.name.clone()
    };
    let n = job.sources.len();
    // Put the error in the row itself, not only in the status icon's tooltip:
    // long Luna messages need to be readable and copyable.
    let has_error = !progress.error.is_empty();
    let mut subtitle = if has_error {
        plain_error(&progress.error)
    } else {
        format!("{} folder{}", n, if n == 1 { "" } else { "s" })
    };
    if progress.failed > 0 {
        subtitle += &format!(
            " · {} couldn't copy yet",
            if progress.failed == 1 {
                "1 file".to_string()
            } else {
                format!("{} files", progress.failed)
            }
        );
    } else if !has_error && progress.last_ok_unix > 0 {
        subtitle += &format!(" · Last copy {}", when_label(progress.last_ok_unix));
    }
    let row = adw::ActionRow::builder()
        .title(&title)
        .subtitle(&subtitle)
        .use_markup(false)
        .build();
    row.set_title_lines(1);
    if has_error {
        row.set_subtitle_lines(0);
        row.set_subtitle_selectable(true);
    } else {
        row.set_subtitle_lines(2);
    }

    // `job.running` stays true while jobs are paused (Luna off or a version
    // mismatch), so only live progress may show the "watching" state.
    let (icon_name, tip) = backup_status_icon(progress.running, progress);
    let icon = gtk::Image::from_icon_name(icon_name);
    icon.set_icon_size(gtk::IconSize::Normal);
    icon.set_tooltip_text(Some(tip.as_str()));
    row.add_prefix(&icon);

    let edit = touch_icon_button("document-edit-symbolic", "Edit");
    edit.connect_clicked({
        let state = state.clone();
        let toast = toast.clone();
        let refresh = refresh.clone();
        let parent = parent.clone();
        let job = job.clone();
        move |_| {
            open_editor(
                &parent,
                state.clone(),
                toast.clone(),
                job.clone(),
                refresh.clone(),
            );
        }
    });
    row.add_suffix(&edit);

    let delete = touch_icon_button("user-trash-symbolic", "Delete");
    let id = job.id.clone();
    delete.connect_clicked({
        let state = state.clone();
        let toast = toast.clone();
        let refresh = refresh.clone();
        let title = title.clone();
        move |btn| {
            let state = state.clone();
            let id = id.clone();
            let toast = toast.clone();
            let refresh = refresh.clone();
            confirm_remove(
                btn,
                &format!("Remove \u{201c}{title}\u{201d}?"),
                "Luna Desktop stops copying these folders. Files already on Luna stay there.",
                move || {
                    let state = state.clone();
                    let id = id.clone();
                    let toast = toast.clone();
                    let refresh = refresh.clone();
                    spawn_blocking(move || luna_desktop::delete_backup_job(&state, &id), {
                        move |r| {
                            if let Err(e) = r {
                                toast_error(&toast, e);
                            }
                            refresh();
                        }
                    });
                },
            );
        }
    });
    row.add_suffix(&delete);
    row
}

fn backup_status_icon(
    active: bool,
    progress: &luna_desktop::backup::BackupProgress,
) -> (&'static str, String) {
    if progress.failed > 0 {
        return (
            "dialog-warning-symbolic",
            format!(
                "{} couldn't copy yet. {}",
                if progress.failed == 1 {
                    "1 file".to_string()
                } else {
                    format!("{} files", progress.failed)
                },
                plain_error(&progress.error)
            ),
        );
    }
    if !progress.error.is_empty() {
        return ("dialog-warning-symbolic", plain_error(&progress.error));
    }
    if progress.running && !progress.current.is_empty() {
        return (
            "view-refresh-symbolic",
            "Copying files to Luna…".to_string(),
        );
    }
    if active || progress.running {
        return (
            "object-select-symbolic",
            "Watching for new and changed files to copy to Luna.".to_string(),
        );
    }
    ("content-loading-symbolic", "Waiting to start…".to_string())
}

/// "14:32" when the copy landed today, "Sep 20" otherwise.
fn when_label(unix: i64) -> String {
    let Ok(dt) = glib::DateTime::from_unix_local(unix) else {
        return String::new();
    };
    let Ok(now) = glib::DateTime::now_local() else {
        return String::new();
    };
    let today = dt.format("%Y-%m-%d").ok().map(|d| d.to_string())
        == now.format("%Y-%m-%d").ok().map(|d| d.to_string());
    let fmt = if today { "%H:%M" } else { "%b %d" };
    dt.format(fmt)
        .ok()
        .map(|s| s.to_string())
        .unwrap_or_default()
}

fn plain_error(raw: &str) -> String {
    let t = raw.trim();
    // Empty: the file was still changing or couldn't be read yet. The job
    // retries it by itself.
    if t.is_empty() {
        return "Luna Desktop tries again by itself.".into();
    }
    // The other messages are already plain and name the real cause.
    if t == "unauthorized" {
        return "Luna no longer accepts this access token. Sign out, then sign in with a new one."
            .into();
    }
    t.to_string()
}

/// The "Folders to back up" list: one row per folder, then an "Add folder" row.
fn redraw_sources(
    list: &gtk::ListBox,
    sources: &Rc<RefCell<Vec<String>>>,
    add_row: &adw::ActionRow,
    on_change: &Rc<dyn Fn()>,
) {
    while let Some(row) = list.row_at_index(0) {
        list.remove(&row);
    }
    let snapshot = sources.borrow().clone();
    for (i, path) in snapshot.iter().enumerate() {
        let leaf = path
            .trim_end_matches('/')
            .rsplit('/')
            .next()
            .filter(|l| !l.is_empty())
            .unwrap_or(path.as_str());
        let row = adw::ActionRow::builder()
            .title(leaf)
            .subtitle(path)
            .subtitle_lines(1)
            .title_lines(1)
            .build();
        row.add_prefix(&gtk::Image::from_icon_name("folder-symbolic"));
        let rm = touch_icon_button("list-remove-symbolic", "Remove");
        rm.set_valign(gtk::Align::Center);
        rm.connect_clicked({
            let list = list.clone();
            let sources = sources.clone();
            let add_row = add_row.clone();
            let on_change = on_change.clone();
            move |_| {
                if i < sources.borrow().len() {
                    sources.borrow_mut().remove(i);
                }
                redraw_sources(&list, &sources, &add_row, &on_change);
                on_change();
            }
        });
        row.add_suffix(&rm);
        list.append(&row);
    }
    list.append(add_row);
}

/// Measure the chosen folders, warn when they are large, then save.
fn check_size_then_save(
    state: Arc<AppState>,
    toast: Rc<adw::ToastOverlay>,
    refresh: Rc<dyn Fn()>,
    dialog: adw::Dialog,
    save: gtk::Button,
    draft: BackupJob,
) {
    let label = save
        .label()
        .map(|l| l.to_string())
        .unwrap_or_else(|| "Save".into());
    save.set_sensitive(false);
    save.set_label("Checking…");
    let sources = draft.sources.clone();
    spawn_blocking(
        move || luna_desktop::backup::estimate_sources(&sources),
        move |estimate| {
            if !dialog.is_visible() {
                return;
            }
            let large =
                estimate.bytes >= LARGE_UPLOAD_BYTES || estimate.files >= LARGE_UPLOAD_FILES;
            if !large {
                save_and_start(state, toast, refresh, dialog, save, label, draft);
                return;
            }
            save.set_sensitive(true);
            save.set_label(&label);
            let on_start = {
                let state = state.clone();
                let toast = toast.clone();
                let refresh = refresh.clone();
                let dialog = dialog.clone();
                let save = save.clone();
                let label = label.clone();
                let draft = draft.clone();
                move || {
                    save.set_sensitive(false);
                    save.set_label("Checking…");
                    save_and_start(
                        state.clone(),
                        toast.clone(),
                        refresh.clone(),
                        dialog.clone(),
                        save.clone(),
                        label.clone(),
                        draft.clone(),
                    );
                }
            };
            confirm_large_upload(&dialog, estimate, on_start);
        },
    );
}

fn save_and_start(
    state: Arc<AppState>,
    toast: Rc<adw::ToastOverlay>,
    refresh: Rc<dyn Fn()>,
    dialog: adw::Dialog,
    save: gtk::Button,
    label: String,
    draft: BackupJob,
) {
    spawn_blocking(
        move || {
            let saved = luna_desktop::save_backup_job(&state, draft)?;
            luna_desktop::start_backup_job(&state, &saved.id)?;
            Ok::<_, String>(saved)
        },
        move |r| match r {
            Ok(_) => {
                dialog.close();
                refresh();
            }
            Err(e) => {
                save.set_sensitive(true);
                save.set_label(&label);
                toast_error(&toast, e);
            }
        },
    );
}

fn confirm_large_upload(
    parent: &adw::Dialog,
    estimate: luna_desktop::backup::SourceEstimate,
    on_start: impl Fn() + 'static,
) {
    let dialog = adw::AlertDialog::new(
        Some("This backup is large"),
        Some(&large_upload_body(estimate)),
    );
    dialog.add_responses(&[("cancel", "Cancel"), ("start", "Start backup")]);
    dialog.set_response_appearance("start", adw::ResponseAppearance::Suggested);
    dialog.set_default_response(Some("cancel"));
    dialog.set_close_response("cancel");
    dialog.connect_response(None, move |_, response| {
        if response == "start" {
            on_start();
        }
    });
    dialog.present(Some(parent));
}

fn large_upload_body(estimate: luna_desktop::backup::SourceEstimate) -> String {
    let files = if estimate.files == 1 {
        "1 file".to_string()
    } else {
        format!("{} files", format_count(estimate.files))
    };
    if estimate.bytes >= LARGE_UPLOAD_BYTES {
        format!(
            "The chosen folders hold {} in {files}. Copying all of it can take hours and needs that much space on Luna.",
            format_size(estimate.bytes)
        )
    } else {
        format!(
            "The chosen folders hold {files} ({}). Copying all of them can take hours.",
            format_size(estimate.bytes)
        )
    }
}

/// Decimal sizes, the same units the Luna web UI uses.
fn format_size(bytes: u64) -> String {
    if bytes < 1000 {
        return format!("{bytes} B");
    }
    let units = ["KB", "MB", "GB", "TB"];
    let mut value = bytes as f64 / 1000.0;
    let mut unit = 0;
    while value >= 1000.0 && unit < units.len() - 1 {
        value /= 1000.0;
        unit += 1;
    }
    if value < 10.0 {
        format!("{value:.1} {}", units[unit])
    } else {
        format!("{value:.0} {}", units[unit])
    }
}

fn format_count(n: u64) -> String {
    let digits = n.to_string();
    let mut out = String::with_capacity(digits.len() + digits.len() / 3);
    for (i, c) in digits.chars().enumerate() {
        if i > 0 && (digits.len() - i) % 3 == 0 {
            out.push(',');
        }
        out.push(c);
    }
    out
}

fn open_editor(
    parent: &impl IsA<gtk::Widget>,
    state: Arc<AppState>,
    _window_toast: Rc<adw::ToastOverlay>,
    job: BackupJob,
    refresh: Rc<dyn Fn()>,
) {
    let form = FormDialog::new(
        parent,
        if job.id.is_empty() {
            "New backup"
        } else {
            "Edit backup"
        },
        "Save",
    );
    let toast = form.toast.clone();
    let dialog = form.dialog.clone();
    let save_button = form.save.clone();

    let drive_id = Rc::new(RefCell::new(job.drive_id.clone()));
    let remote_path = Rc::new(RefCell::new(job.remote_path.clone()));
    let sources: Rc<RefCell<Vec<String>>> = Rc::new(RefCell::new(job.sources.clone()));

    // Save stays off until there is something to upload and somewhere to put it.
    let update_save = Rc::new({
        let save = form.save.clone();
        let sources = sources.clone();
        let drive_id = drive_id.clone();
        move || {
            save.set_sensitive(!sources.borrow().is_empty() && !drive_id.borrow().is_empty());
        }
    });
    let on_change: Rc<dyn Fn()> = Rc::new({
        let update_save = update_save.clone();
        move || update_save()
    });

    let name_group = adw::PreferencesGroup::new();
    let name = adw::EntryRow::builder().title("Name").build();
    name.set_text(&job.name);
    name_group.add(&name);
    form.page.add(&name_group);

    let sources_group = adw::PreferencesGroup::builder()
        .title("On this computer")
        .description("Folders to back up")
        .build();
    let sources_list = gtk::ListBox::new();
    sources_list.add_css_class("boxed-list");
    sources_list.set_selection_mode(gtk::SelectionMode::None);
    let add_row = adw::ActionRow::builder()
        .title("Add folder…")
        .activatable(true)
        .build();
    add_row.add_prefix(&gtk::Image::from_icon_name("list-add-symbolic"));
    add_row.connect_activated({
        let sources = sources.clone();
        let sources_list = sources_list.clone();
        let on_change = on_change.clone();
        let parent_w = parent.clone().upcast::<gtk::Widget>();
        move |add_row| {
            let picker = gtk::FileDialog::builder()
                .title("Choose a folder to back up")
                .build();
            let window = parent_w.root().and_downcast::<gtk::Window>();
            let sources = sources.clone();
            let sources_list = sources_list.clone();
            let on_change = on_change.clone();
            let add_row = add_row.clone();
            picker.select_folder(window.as_ref(), gio::Cancellable::NONE, move |res| {
                if let Ok(file) = res
                    && let Some(path) = file.path()
                {
                    let p = path.to_string_lossy().into_owned();
                    let mut s = sources.borrow_mut();
                    if !s.contains(&p) {
                        s.push(p);
                    }
                    drop(s);
                    redraw_sources(&sources_list, &sources, &add_row, &on_change);
                    on_change();
                }
            });
        }
    });
    redraw_sources(&sources_list, &sources, &add_row, &on_change);
    sources_group.add(&sources_list);
    form.page.add(&sources_group);

    let dest_group = adw::PreferencesGroup::builder().title("On Luna").build();
    dest_group.add(&destination_row(
        &form,
        state.clone(),
        "Back up to",
        drive_id.clone(),
        remote_path.clone(),
        on_change.clone(),
    ));
    form.page.add(&dest_group);
    update_save();

    let job_id = job.id.clone();
    form.save.connect_clicked({
        let state = state.clone();
        let toast = toast.clone();
        let refresh = refresh.clone();
        let dialog = dialog.clone();
        let save = save_button.clone();
        let name = name.clone();
        let sources = sources.clone();
        let drive_id = drive_id.clone();
        let remote_path = remote_path.clone();
        move |_| {
            let draft = BackupJob {
                id: job_id.clone(),
                name: name.text().to_string(),
                sources: sources.borrow().clone(),
                drive_id: drive_id.borrow().clone(),
                remote_path: remote_path.borrow().clone(),
                running: true,
            };
            check_size_then_save(
                state.clone(),
                toast.clone(),
                refresh.clone(),
                dialog.clone(),
                save.clone(),
                draft,
            );
        }
    });

    form.present(parent);
}
