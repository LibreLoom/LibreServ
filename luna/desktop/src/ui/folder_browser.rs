use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;
use std::time::Duration;

use adw::prelude::*;

use luna_desktop::AppState;

use super::adaptive::{configure_prompt_dialog, horizontal_scroll, make_action_row};
use super::spawn_blocking;
use super::tick_while_mapped;
use super::toast_error;

/// Opens the create-folder dialog; the flag makes the new folder private.
type OpenCreate = Rc<dyn Fn(&gtk::Button, bool)>;

/// Browse Luna drives/folders and keep `drive_id` / `remote_path` in sync.
pub struct FolderBrowser {
    root: gtk::Widget,
}

impl FolderBrowser {
    pub fn new(
        state: Arc<AppState>,
        toast: Rc<adw::ToastOverlay>,
        drive_id: Rc<RefCell<String>>,
        remote_path: Rc<RefCell<String>>,
        drive_label: Rc<RefCell<String>>,
        on_used: Rc<dyn Fn()>,
    ) -> Self {
        let root = gtk::Box::new(gtk::Orientation::Vertical, 10);
        root.set_vexpand(true);

        let drive_box = gtk::Box::new(gtk::Orientation::Horizontal, 6);
        drive_box.add_css_class("drive-strip");
        let path_bar = gtk::Box::new(gtk::Orientation::Horizontal, 4);
        path_bar.add_css_class("path-bar");
        let folder_list = gtk::ListBox::new();
        folder_list.set_selection_mode(gtk::SelectionMode::None);
        folder_list.add_css_class("boxed-list");
        let empty_lbl = gtk::Label::new(Some("No folders in here yet."));
        empty_lbl.add_css_class("dim-label");
        empty_lbl.set_visible(false);
        empty_lbl.set_margin_top(24);
        let loading_box = gtk::Box::new(gtk::Orientation::Horizontal, 10);
        loading_box.set_halign(gtk::Align::Center);
        loading_box.set_margin_top(24);
        loading_box.set_margin_bottom(12);
        let loading_spinner = gtk::Spinner::new();
        loading_spinner.set_spinning(true);
        let loading_lbl = gtk::Label::new(Some("Loading folders…"));
        loading_lbl.add_css_class("dim-label");
        loading_box.append(&loading_spinner);
        loading_box.append(&loading_lbl);
        loading_box.set_visible(false);
        let list_box = gtk::Box::new(gtk::Orientation::Vertical, 0);
        list_box.set_margin_bottom(2);
        list_box.append(&folder_list);
        list_box.append(&empty_lbl);
        list_box.append(&loading_box);
        // The list scrolls on its own so the buttons below stay in view.
        let list_scroll = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .vexpand(true)
            .min_content_height(160)
            .child(&list_box)
            .build();

        let create_btn = gtk::Button::with_label("Create folder");
        create_btn.add_css_class("pill");
        let create_private_btn = gtk::Button::with_label("Create private folder");
        create_private_btn.add_css_class("pill");
        let create_box = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        create_box.append(&create_btn);
        create_box.append(&create_private_btn);
        let use_btn = gtk::Button::with_label("Use this folder");
        use_btn.add_css_class("pill");
        use_btn.add_css_class("suggested-action");
        let actions = make_action_row(&root, &create_box, &use_btn);

        let selected_lbl = gtk::Label::new(None);
        selected_lbl.add_css_class("caption");
        selected_lbl.set_halign(gtk::Align::Start);

        root.append(&horizontal_scroll(&drive_box));
        root.append(&horizontal_scroll(&path_bar));
        root.append(&list_scroll);
        root.append(&selected_lbl);
        root.append(&actions);

        let browse_path = Rc::new(RefCell::new(remote_path.borrow().clone()));

        let refresh_use_btn = {
            let use_btn = use_btn.clone();
            let browse_path = browse_path.clone();
            let remote_path = remote_path.clone();
            Rc::new(move || {
                let at_drive_root = browse_path.borrow().is_empty();
                let using = *browse_path.borrow() == *remote_path.borrow();
                let label_idle = if at_drive_root {
                    "Use this drive"
                } else {
                    "Use this folder"
                };
                let label_active = if at_drive_root {
                    "Using this drive"
                } else {
                    "Using this folder"
                };
                if using {
                    use_btn.set_label(label_active);
                    use_btn.remove_css_class("suggested-action");
                    use_btn.set_sensitive(false);
                } else {
                    use_btn.set_label(label_idle);
                    use_btn.add_css_class("suggested-action");
                    use_btn.set_sensitive(true);
                }
            })
        };

        let update_selected = {
            let drive_id = drive_id.clone();
            let remote_path = remote_path.clone();
            let selected_lbl = selected_lbl.clone();
            let refresh_use_btn = refresh_use_btn.clone();
            Rc::new(move || {
                let d = drive_id.borrow().clone();
                let p = remote_path.borrow().clone();
                if d.is_empty() {
                    selected_lbl.set_text("Choose a drive and a folder.");
                } else if p.is_empty() {
                    selected_lbl.set_text("Selected: whole drive");
                } else {
                    let leaf = p.rsplit('/').next().unwrap_or(p.as_str());
                    selected_lbl.set_text(&format!("Selected: {leaf}"));
                }
                refresh_use_btn();
            })
        };
        update_selected();

        let reload_folders: Rc<RefCell<Option<Rc<dyn Fn()>>>> = Rc::new(RefCell::new(None));
        let reload_seq = Rc::new(Cell::new(0u64));

        // `show_loading` is true on navigation and false on background polls,
        // so a refresh can notice deletions on Luna without flickering.
        let reload_with: Rc<dyn Fn(bool)> = Rc::new({
            let state = state.clone();
            let toast = toast.clone();
            let drive_id = drive_id.clone();
            let browse_path = browse_path.clone();
            let folder_list = folder_list.clone();
            let empty_lbl = empty_lbl.clone();
            let loading_box = loading_box.clone();
            let path_bar = path_bar.clone();
            let update_selected = update_selected.clone();
            let reload_folders = reload_folders.clone();
            let refresh_use_btn = refresh_use_btn.clone();
            let reload_seq = reload_seq.clone();
            move |show_loading: bool| {
                let seq = reload_seq.get() + 1;
                reload_seq.set(seq);
                refresh_use_btn();
                let d = drive_id.borrow().clone();
                if d.is_empty() {
                    while let Some(row) = folder_list.row_at_index(0) {
                        folder_list.remove(&row);
                    }
                    while let Some(c) = path_bar.first_child() {
                        path_bar.remove(&c);
                    }
                    loading_box.set_visible(false);
                    empty_lbl.set_visible(false);
                    folder_list.set_visible(false);
                    return;
                }
                let path = browse_path.borrow().clone();
                if show_loading {
                    while let Some(c) = path_bar.first_child() {
                        path_bar.remove(&c);
                    }
                    let root_btn = gtk::Button::with_label("Drive root");
                    root_btn.add_css_class("flat");
                    root_btn.connect_clicked({
                        let browse_path = browse_path.clone();
                        let reload = reload_folders.clone();
                        let refresh_use_btn = refresh_use_btn.clone();
                        move |_| {
                            *browse_path.borrow_mut() = String::new();
                            refresh_use_btn();
                            if let Some(f) = reload.borrow().as_ref() {
                                f();
                            }
                        }
                    });
                    path_bar.append(&root_btn);
                    let crumbs: Vec<String> = path
                        .split('/')
                        .filter(|s| !s.is_empty())
                        .map(String::from)
                        .collect();
                    for (i, c) in crumbs.iter().enumerate() {
                        path_bar.append(&gtk::Label::new(Some("/")));
                        let btn = gtk::Button::with_label(c);
                        btn.add_css_class("flat");
                        let next = crumbs[..=i].join("/");
                        btn.connect_clicked({
                            let browse_path = browse_path.clone();
                            let reload = reload_folders.clone();
                            let refresh_use_btn = refresh_use_btn.clone();
                            move |_| {
                                *browse_path.borrow_mut() = next.clone();
                                refresh_use_btn();
                                if let Some(f) = reload.borrow().as_ref() {
                                    f();
                                }
                            }
                        });
                        path_bar.append(&btn);
                    }
                    while let Some(row) = folder_list.row_at_index(0) {
                        folder_list.remove(&row);
                    }
                    folder_list.set_visible(false);
                    empty_lbl.set_visible(false);
                    loading_box.set_visible(true);
                }

                let state = state.clone();
                let toast = toast.clone();
                let folder_list = folder_list.clone();
                let empty_lbl = empty_lbl.clone();
                let loading_box = loading_box.clone();
                let browse_path = browse_path.clone();
                let update_selected = update_selected.clone();
                let reload_folders = reload_folders.clone();
                let reload_seq = reload_seq.clone();
                let drive = d.clone();
                spawn_blocking(
                    move || luna_desktop::list_files(&state, &drive, &path),
                    move |result| {
                        // A newer navigation or check superseded this one.
                        if seq != reload_seq.get() {
                            return;
                        }
                        loading_box.set_visible(false);
                        while let Some(row) = folder_list.row_at_index(0) {
                            folder_list.remove(&row);
                        }
                        match result {
                            Ok(entries) => {
                                let dirs: Vec<_> =
                                    entries.into_iter().filter(|e| e.kind == "dir").collect();
                                empty_lbl.set_visible(dirs.is_empty());
                                if dirs.is_empty() {
                                    folder_list.set_visible(false);
                                } else {
                                    folder_list.set_visible(true);
                                    for e in dirs {
                                        let full = {
                                            let bp = browse_path.borrow();
                                            if bp.is_empty() {
                                                e.name.clone()
                                            } else {
                                                format!("{bp}/{}", e.name)
                                            }
                                        };
                                        let row = adw::ActionRow::builder()
                                            .title(&format!("{}/", e.name))
                                            .activatable(true)
                                            .build();
                                        if e.private {
                                            let lock = gtk::Image::from_icon_name(
                                                "changes-prevent-symbolic",
                                            );
                                            lock.set_tooltip_text(Some("Private"));
                                            lock.update_property(&[
                                                gtk::accessible::Property::Label("Private"),
                                            ]);
                                            row.add_prefix(&lock);
                                        }
                                        row.connect_activated({
                                            let browse_path = browse_path.clone();
                                            let update_selected = update_selected.clone();
                                            let reload = reload_folders.clone();
                                            let full = full.clone();
                                            move |_| {
                                                *browse_path.borrow_mut() = full.clone();
                                                update_selected();
                                                if let Some(f) = reload.borrow().as_ref() {
                                                    f();
                                                }
                                            }
                                        });
                                        folder_list.append(&row);
                                    }
                                }
                            }
                            Err(e) => {
                                folder_list.set_visible(true);
                                empty_lbl.set_visible(false);
                                // `e` names the real cause (Luna's own
                                // message, or why Luna couldn't be reached),
                                // except the bare 401 marker from list_files.
                                let reason = if e.trim() == "unauthorized" {
                                    "Luna no longer accepts this access token. Sign out, then sign in with a new one.".to_string()
                                } else {
                                    e
                                };
                                let row = adw::ActionRow::builder()
                                    .title("Couldn't open this folder")
                                    .subtitle(&reason)
                                    .use_markup(false)
                                    .build();
                                row.set_title_lines(1);
                                row.set_subtitle_lines(0);
                                row.set_subtitle_selectable(true);
                                let icon = gtk::Image::from_icon_name("dialog-warning-symbolic");
                                icon.set_icon_size(gtk::IconSize::Normal);
                                row.add_prefix(&icon);
                                folder_list.append(&row);
                                // A background poll must not pile up toasts
                                // when Luna stays unreachable.
                                if show_loading {
                                    toast_error(&toast, reason);
                                }
                            }
                        }
                    },
                );
            }
        });
        let do_reload: Rc<dyn Fn()> = Rc::new({
            let reload_with = reload_with.clone();
            move || reload_with(true)
        });
        *reload_folders.borrow_mut() = Some(do_reload.clone());

        let loading_drives = gtk::Label::new(Some("Loading drives…"));
        loading_drives.add_css_class("dim-label");
        drive_box.append(&loading_drives);
        {
            let state = state.clone();
            let toast = toast.clone();
            let drive_box = drive_box.clone();
            let drive_id = drive_id.clone();
            let do_reload = do_reload.clone();
            let update_selected = update_selected.clone();
            let loading_drives = loading_drives.clone();
            spawn_blocking(
                move || luna_desktop::list_drives(&state),
                move |result| {
                    drive_box.remove(&loading_drives);
                    match result {
                        Ok(drives) => {
                            if drives.is_empty() {
                                let empty_label = gtk::Label::new(Some(
                                    "No drives on Luna that you can use. Make sure a drive is plugged in to Luna, or ask an Admin for access.",
                                ));
                                empty_label.set_wrap(true);
                                empty_label.add_css_class("dim-label");
                                drive_box.append(&empty_label);
                            }
                            // Start on the first drive Luna can use right now, not
                            // on one that is locked or being erased.
                            let auto_id = drives
                                .iter()
                                .find(|d| d.unavailable.is_none())
                                .or(drives.first())
                                .map(|d| d.id.clone());
                            let mut auto_btn: Option<gtk::ToggleButton> = None;
                            for d in drives {
                                let text = match &d.unavailable {
                                    Some(why) => format!("{} ({why})", d.label),
                                    None => d.label.clone(),
                                };
                                let btn = gtk::ToggleButton::with_label(&text);
                                if auto_id.as_deref() == Some(d.id.as_str()) {
                                    auto_btn = Some(btn.clone());
                                }
                                btn.add_css_class("pill");
                                if *drive_id.borrow() == d.id {
                                    btn.set_active(true);
                                }
                                btn.connect_toggled({
                                    let drive_id = drive_id.clone();
                                    let drive_label = drive_label.clone();
                                    let label = d.label.clone();
                                    let id = d.id.clone();
                                    let do_reload = do_reload.clone();
                                    let update_selected = update_selected.clone();
                                    let drive_box = drive_box.clone();
                                    move |b| {
                                        if !b.is_active() {
                                            return;
                                        }
                                        let mut child = drive_box.first_child();
                                        while let Some(c) = child {
                                            if let Ok(tb) =
                                                c.clone().downcast::<gtk::ToggleButton>()
                                            {
                                                if tb != *b {
                                                    tb.set_active(false);
                                                }
                                            }
                                            child = c.next_sibling();
                                        }
                                        *drive_id.borrow_mut() = id.clone();
                                        *drive_label.borrow_mut() = label.clone();
                                        update_selected();
                                        do_reload();
                                    }
                                });
                                drive_box.append(&btn);
                            }
                            if drive_id.borrow().is_empty() {
                                if let Some(tb) = auto_btn {
                                    tb.set_active(true);
                                }
                            } else {
                                do_reload();
                            }
                        }
                        Err(e) => {
                            // Not "no drives": Luna couldn't be asked. Say why.
                            let err_label = gtk::Label::new(Some(
                                format!("Couldn't load the drives on Luna. {e}").as_str(),
                            ));
                            err_label.set_wrap(true);
                            err_label.set_selectable(true);
                            err_label.add_css_class("dim-label");
                            drive_box.append(&err_label);
                            toast_error(&toast, e);
                        }
                    }
                },
            );
        }

        use_btn.connect_clicked({
            let browse_path = browse_path.clone();
            let remote_path = remote_path.clone();
            let update_selected = update_selected.clone();
            let on_used = on_used.clone();
            move |_| {
                *remote_path.borrow_mut() = browse_path.borrow().clone();
                update_selected();
                on_used();
            }
        });

        let open_create: OpenCreate = Rc::new({
            let state = state.clone();
            let toast = toast.clone();
            let drive_id = drive_id.clone();
            let browse_path = browse_path.clone();
            let remote_path = remote_path.clone();
            let do_reload = do_reload.clone();
            let update_selected = update_selected.clone();
            let on_used = on_used.clone();
            let root = root.clone();
            move |btn: &gtk::Button, private: bool| {
                let d = drive_id.borrow().clone();
                if d.is_empty() {
                    toast_error(&toast, "Choose a drive first.");
                    return;
                }

                let dialog = adw::Dialog::new();
                dialog.set_title(if private {
                    "Create private folder"
                } else {
                    "Create folder"
                });
                configure_prompt_dialog(&dialog, &root);

                let dialog_toast = Rc::new(adw::ToastOverlay::new());

                let cancel = gtk::Button::with_label("Cancel");
                cancel.connect_clicked({
                    let dialog = dialog.clone();
                    move |_| {
                        dialog.close();
                    }
                });
                let create = gtk::Button::with_label("Create");
                create.add_css_class("suggested-action");
                let header = adw::HeaderBar::new();
                header.set_show_start_title_buttons(false);
                header.set_show_end_title_buttons(false);
                header.pack_start(&cancel);
                header.pack_end(&create);

                let toolbar = adw::ToolbarView::new();
                toolbar.add_top_bar(&header);

                let page = gtk::Box::new(gtk::Orientation::Vertical, 12);
                page.set_margin_top(12);
                page.set_margin_bottom(16);
                page.set_margin_start(16);
                page.set_margin_end(16);

                let group = adw::PreferencesGroup::new();
                let name_row = adw::EntryRow::builder().title("Folder name").build();
                group.add(&name_row);
                page.append(&group);
                name_row.connect_entry_activated({
                    let create = create.clone();
                    move |_| create.emit_clicked()
                });

                toolbar.set_content(Some(&page));
                dialog_toast.set_child(Some(&toolbar));
                dialog.set_child(Some(dialog_toast.as_ref()));
                dialog.set_default_widget(Some(&create));
                dialog.set_focus(Some(&name_row));

                create.connect_clicked({
                    let state = state.clone();
                    let toast = dialog_toast.clone();
                    let drive_id = drive_id.clone();
                    let browse_path = browse_path.clone();
                    let remote_path = remote_path.clone();
                    let do_reload = do_reload.clone();
                    let update_selected = update_selected.clone();
                    let name_row = name_row.clone();
                    let dialog = dialog.clone();
                    let on_used = on_used.clone();
                    move |_| {
                        let name = name_row.text().trim().to_string();
                        if name.is_empty() {
                            toast_error(&toast, "Enter a folder name.");
                            return;
                        }
                        if name.contains('/') || name.contains('\\') {
                            toast_error(&toast, "Folder names can’t include /.");
                            return;
                        }
                        let d = drive_id.borrow().clone();
                        if d.is_empty() {
                            toast_error(&toast, "Choose a drive first.");
                            return;
                        }
                        let full = {
                            let bp = browse_path.borrow();
                            if bp.is_empty() {
                                name.clone()
                            } else {
                                format!("{bp}/{name}")
                            }
                        };
                        let state = state.clone();
                        let full2 = full.clone();
                        spawn_blocking(move || luna_desktop::mkdir(&state, &d, &full2, private), {
                            let toast = toast.clone();
                            let browse_path = browse_path.clone();
                            let remote_path = remote_path.clone();
                            let do_reload = do_reload.clone();
                            let update_selected = update_selected.clone();
                            let dialog = dialog.clone();
                            let on_used = on_used.clone();
                            move |r| match r {
                                Ok(()) => {
                                    *browse_path.borrow_mut() = full.clone();
                                    *remote_path.borrow_mut() = full;
                                    update_selected();
                                    do_reload();
                                    dialog.close();
                                    on_used();
                                }
                                Err(e) => toast_error(&toast, e),
                            }
                        });
                    }
                });

                dialog.present(Some(btn));
            }
        });
        create_btn.connect_clicked({
            let open_create = open_create.clone();
            move |btn| open_create(btn, false)
        });
        create_private_btn.connect_clicked(move |btn| open_create(btn, true));

        // Folders can be removed on Luna while this browser is open. Check
        // again quietly while it is on screen so those deletions show up.
        tick_while_mapped(&root, Duration::from_secs(15), {
            let reload_with = reload_with.clone();
            Rc::new(move || reload_with(false))
        });

        Self {
            root: root.upcast(),
        }
    }

    pub fn root(&self) -> &gtk::Widget {
        &self.root
    }
}
