use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use std::time::{Duration, Instant};

use adw::prelude::*;
use gtk::gio;

use luna_desktop::AppState;
use luna_desktop::sync::SyncPair;

use super::adaptive::{make_page_toolbar, touch_icon_button};
use super::form_dialog::{FormDialog, confirm_remove, destination_row};
use super::spawn_blocking;
use super::tick_while_mapped;
use super::toast_error;

/// The drive check asks Luna over HTTP, so it runs at most this often.
const DRIVE_CHECK_EVERY: Duration = Duration::from_secs(30);

pub struct SyncPage {
    root: gtk::Widget,
}

impl SyncPage {
    pub fn new(state: Arc<AppState>, toast: Rc<adw::ToastOverlay>) -> Self {
        let outer = gtk::Box::new(gtk::Orientation::Vertical, 0);

        let blurb = gtk::Label::new(Some(
            "Keep a Luna folder, or a whole drive, and a folder on this computer up to date with each other. Changes sync both ways.",
        ));
        blurb.set_wrap(true);
        blurb.set_halign(gtk::Align::Start);
        blurb.add_css_class("dim-label");

        let new_btn = gtk::Button::with_label("New sync");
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
            .icon_name("view-refresh-symbolic")
            .title("No syncs yet")
            .description("Choose a Luna folder or drive and a place for it on this computer.")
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
        let last_drive_check: Rc<Cell<Option<Instant>>> = Rc::new(Cell::new(None));
        let no_drives = Rc::new(Cell::new(false));
        let do_refresh = {
            let state = state.clone();
            let list = list.clone();
            let empty = empty.clone();
            let toast = toast.clone();
            let outer = outer.clone();
            let refresh_slot = refresh_slot.clone();
            let last_drive_check = last_drive_check.clone();
            let no_drives = no_drives.clone();
            Rc::new(move || {
                let state = state.clone();
                let list = list.clone();
                let empty = empty.clone();
                let toast = toast.clone();
                let outer = outer.clone();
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
                        let pairs = luna_desktop::sync::load_pairs();
                        let progress = state
                            .sync_progress
                            .lock()
                            .map(|m| m.clone())
                            .unwrap_or_default();
                        let checked_drives = check_drives.then(|| {
                            // An error (Luna off, bad token) is not "no drives".
                            luna_desktop::list_drives(&state)
                                .map(|d| d.is_empty())
                                .unwrap_or(false)
                        });
                        (pairs, progress, checked_drives)
                    },
                    move |(pairs, progress, checked_drives)| {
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
                        for pair in pairs {
                            let p = progress.get(&pair.id).cloned().unwrap_or_default();
                            list.append(&build_row(
                                state_for_ui.clone(),
                                toast.clone(),
                                &outer,
                                pair,
                                &p,
                                refresh.clone(),
                            ));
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
                                empty.set_icon_name(Some("view-refresh-symbolic"));
                                empty.set_title("No syncs yet");
                                empty.set_description(Some(
                                    "Choose a Luna folder or drive and a place for it on this computer.",
                                ));
                            }
                        }
                        empty.set_visible(is_empty);
                        list.set_visible(!is_empty);
                    },
                );
            }) as Rc<dyn Fn()>
        };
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
                    SyncPair {
                        id: String::new(),
                        drive_id: String::new(),
                        remote_path: String::new(),
                        local_parent: String::new(),
                        local_path: String::new(),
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

fn human_remote_subtitle(remote_path: &str) -> String {
    let parts: Vec<&str> = remote_path
        .trim_matches('/')
        .split('/')
        .filter(|s| !s.is_empty())
        .collect();
    if parts.is_empty() {
        "Whole drive".to_string()
    } else {
        parts.join(" / ")
    }
}

fn sync_row_title(pair: &SyncPair) -> String {
    if pair.remote_path.trim_matches('/').is_empty() {
        std::path::Path::new(&pair.local_path)
            .file_name()
            .map(|s| s.to_string_lossy().into_owned())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "Drive".into())
    } else {
        let base = luna_desktop::dest::luna_folder_basename(&pair.remote_path);
        if base.is_empty() {
            "Sync".to_string()
        } else {
            base
        }
    }
}

fn build_row(
    state: Arc<AppState>,
    toast: Rc<adw::ToastOverlay>,
    parent: &gtk::Box,
    pair: SyncPair,
    progress: &luna_desktop::sync::SyncProgress,
    refresh: Rc<dyn Fn()>,
) -> adw::ActionRow {
    let title = sync_row_title(&pair);
    let has_error = !progress.error.is_empty();
    // Show the whole error in the row, not just in the status icon's tooltip.
    let mut subtitle = if has_error {
        plain_error(&progress.error)
    } else {
        human_remote_subtitle(&pair.remote_path)
    };
    if progress.conflicts > 0 {
        subtitle += &format!(
            " · {}, kept both versions",
            if progress.conflicts == 1 {
                "1 conflict".to_string()
            } else {
                format!("{} conflicts", progress.conflicts)
            }
        );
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
        row.set_subtitle_lines(1);
    }

    // `pair.running` stays true while jobs are paused, so only live progress
    // may show the "in sync" state.
    let (icon_name, tip) = sync_status_icon(progress.running, progress);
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
        let pair = pair.clone();
        move |_| {
            open_editor(
                &parent,
                state.clone(),
                toast.clone(),
                pair.clone(),
                refresh.clone(),
            );
        }
    });
    row.add_suffix(&edit);

    // Files deleted on Luna are set aside on this computer, not erased.
    if let Some(trash) = luna_desktop::sync::trash_dir(&pair) {
        let removed = touch_icon_button("folder-open-symbolic", "Open removed files");
        removed.set_tooltip_text(Some(
            "Files deleted on Luna are kept here instead of being erased.",
        ));
        removed.connect_clicked({
            let toast = toast.clone();
            move |_| {
                let uri = gio::File::for_path(&trash).uri();
                if gio::AppInfo::launch_default_for_uri(&uri, gio::AppLaunchContext::NONE).is_err()
                {
                    toast_error(
                        &toast,
                        "Couldn't open the removed files folder.".to_string(),
                    );
                }
            }
        });
        row.add_suffix(&removed);
    }

    let delete = touch_icon_button("user-trash-symbolic", "Delete");
    let id = pair.id.clone();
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
                &format!("Stop syncing \u{201c}{title}\u{201d}?"),
                "Files on Luna and on this computer stay where they are.",
                move || {
                    let state = state.clone();
                    let id = id.clone();
                    let toast = toast.clone();
                    let refresh = refresh.clone();
                    spawn_blocking(move || luna_desktop::delete_sync_pair(&state, &id), {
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

fn sync_status_icon(
    active: bool,
    progress: &luna_desktop::sync::SyncProgress,
) -> (&'static str, String) {
    if !progress.error.is_empty() {
        return ("dialog-warning-symbolic", plain_error(&progress.error));
    }
    if progress.conflicts > 0 {
        return (
            "dialog-information-symbolic",
            format!(
                "Kept both versions of {}. The copy from this computer has \u{201c}(conflict from this computer)\u{201d} in its name.",
                if progress.conflicts == 1 {
                    "1 file".to_string()
                } else {
                    format!("{} files", progress.conflicts)
                }
            ),
        );
    }
    if progress.running && progress.phase == "Syncing" && !progress.current.is_empty() {
        return ("view-refresh-symbolic", "Updating files…".to_string());
    }
    if active || progress.running {
        return (
            "object-select-symbolic",
            "This folder is staying in sync.".to_string(),
        );
    }
    ("content-loading-symbolic", "Waiting to start…".to_string())
}

fn plain_error(raw: &str) -> String {
    let t = raw.trim();
    // The other messages are already plain and name the real cause.
    if t == "unauthorized" {
        return "Luna no longer accepts this access token. Sign out, then sign in with a new one."
            .into();
    }
    t.to_string()
}

fn open_editor(
    parent: &impl IsA<gtk::Widget>,
    state: Arc<AppState>,
    _window_toast: Rc<adw::ToastOverlay>,
    pair: SyncPair,
    refresh: Rc<dyn Fn()>,
) {
    let form = FormDialog::new(
        parent,
        if pair.id.is_empty() {
            "New sync"
        } else {
            "Edit sync"
        },
        "Save",
    );
    let toast = form.toast.clone();
    let dialog = form.dialog.clone();

    let drive_id = Rc::new(RefCell::new(pair.drive_id.clone()));
    let remote_path = Rc::new(RefCell::new(pair.remote_path.clone()));
    let local_parent = Rc::new(RefCell::new(pair.local_parent.clone()));

    // Save stays off until both sides are chosen.
    let update_save = Rc::new({
        let save = form.save.clone();
        let drive_id = drive_id.clone();
        let local_parent = local_parent.clone();
        move || {
            save.set_sensitive(!drive_id.borrow().is_empty() && !local_parent.borrow().is_empty());
        }
    });
    let on_change: Rc<dyn Fn()> = Rc::new({
        let update_save = update_save.clone();
        move || update_save()
    });

    let luna_group = adw::PreferencesGroup::builder()
        .title("On Luna")
        .description("A Luna folder or a whole drive to sync")
        .build();
    luna_group.add(&destination_row(
        &form,
        state.clone(),
        "Sync from",
        drive_id.clone(),
        remote_path.clone(),
        on_change.clone(),
    ));
    form.page.add(&luna_group);

    let local_group = adw::PreferencesGroup::builder()
        .title("On this computer")
        .description(
            "Luna Desktop makes the synced folder inside this one, named after the Luna folder or drive.",
        )
        .build();
    let parent_row = adw::ActionRow::builder()
        .title("Parent folder")
        .subtitle(if pair.local_parent.is_empty() {
            "Not chosen yet"
        } else {
            &pair.local_parent
        })
        .subtitle_lines(2)
        .activatable(true)
        .build();
    parent_row.add_prefix(&gtk::Image::from_icon_name("folder-symbolic"));
    parent_row.add_suffix(&gtk::Image::from_icon_name("go-next-symbolic"));
    parent_row.connect_activated({
        let local_parent = local_parent.clone();
        let on_change = on_change.clone();
        let parent_w = parent.clone().upcast::<gtk::Widget>();
        move |parent_row| {
            let picker = gtk::FileDialog::builder()
                .title("Choose where the synced folder should live")
                .build();
            let window = parent_w.root().and_downcast::<gtk::Window>();
            let local_parent = local_parent.clone();
            let parent_row = parent_row.clone();
            let on_change = on_change.clone();
            picker.select_folder(window.as_ref(), gio::Cancellable::NONE, move |res| {
                if let Ok(file) = res
                    && let Some(path) = file.path()
                {
                    let p = path.to_string_lossy().into_owned();
                    *local_parent.borrow_mut() = p.clone();
                    parent_row.set_subtitle(&p);
                    on_change();
                }
            });
        }
    });
    local_group.add(&parent_row);
    form.page.add(&local_group);
    update_save();

    let pair_id = pair.id.clone();
    form.save.connect_clicked({
        let state = state.clone();
        let toast = toast.clone();
        let refresh = refresh.clone();
        let dialog = dialog.clone();
        let drive_id = drive_id.clone();
        let remote_path = remote_path.clone();
        let local_parent = local_parent.clone();
        move |_| {
            let draft = SyncPair {
                id: pair_id.clone(),
                drive_id: drive_id.borrow().clone(),
                remote_path: remote_path.borrow().clone(),
                local_parent: local_parent.borrow().clone(),
                local_path: String::new(),
                running: true,
            };
            let state = state.clone();
            spawn_blocking(
                move || {
                    let saved = luna_desktop::save_sync_pair(&state, draft)?;
                    luna_desktop::start_sync_pair(&state, &saved.id)?;
                    Ok::<_, String>(saved)
                },
                {
                    let toast = toast.clone();
                    let refresh = refresh.clone();
                    let dialog = dialog.clone();
                    move |r| match r {
                        Ok(_) => {
                            dialog.close();
                            refresh();
                        }
                        Err(e) => toast_error(&toast, e),
                    }
                },
            );
        }
    });

    form.present(parent);
}
