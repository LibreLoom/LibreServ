use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;

use luna_desktop::{AppState, SessionInfo};

use super::adaptive;
use super::backup_page::BackupPage;
use super::settings_page::SettingsPage;
use super::spawn_blocking;
use super::status_page::StatusPage;
use super::sync_page::SyncPage;
use super::toast_error;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Page {
    Backup,
    Sync,
    Status,
    Settings,
}

/// Adwaita navigation-sidebar row: symbolic icon + title.
fn nav_row(title: &str, icon_name: &str) -> adw::ActionRow {
    let row = adw::ActionRow::builder()
        .title(title)
        .activatable(true)
        .build();
    let icon = gtk::Image::from_icon_name(icon_name);
    icon.set_icon_size(gtk::IconSize::Normal);
    row.add_prefix(&icon);
    row
}

pub struct ShellView {
    root: gtk::Widget,
    display_name: String,
}

impl ShellView {
    pub fn new(
        state: Arc<AppState>,
        info: SessionInfo,
        toast: Rc<adw::ToastOverlay>,
        on_signed_out: Rc<dyn Fn()>,
    ) -> Self {
        let username = info.display_name.clone();

        // Resume configured jobs whenever the shell appears (sign-in or restore).
        {
            let state = state.clone();
            spawn_blocking(
                move || {
                    let _ = luna_desktop::autostart::init_default();
                    luna_desktop::start_all_jobs(&state);
                },
                |_| {},
            );
        }

        let split = adw::OverlaySplitView::new();
        split.set_min_sidebar_width(240.0);
        split.set_max_sidebar_width(300.0);
        split.set_enable_show_gesture(true);
        split.set_enable_hide_gesture(true);

        // --- Sidebar ---
        let sidebar_header = adw::HeaderBar::new();
        sidebar_header.set_title_widget(Some(&adw::WindowTitle::new("Luna", "")));
        sidebar_header.add_css_class("flat");

        let list = gtk::ListBox::new();
        list.set_selection_mode(gtk::SelectionMode::Single);
        list.set_css_classes(&["navigation-sidebar"]);
        list.set_vexpand(true);

        let row_backup = nav_row("Folder upload", "folder-download-symbolic");
        let row_sync = nav_row("Sync", "view-refresh-symbolic");
        let row_status = nav_row("Status", "view-list-symbolic");
        let row_settings = nav_row("Settings", "preferences-system-symbolic");
        list.append(&row_backup);
        list.append(&row_sync);
        list.append(&row_status);
        list.append(&row_settings);
        list.select_row(Some(&row_backup));

        let list_scroll = gtk::ScrolledWindow::builder()
            .hscrollbar_policy(gtk::PolicyType::Never)
            .vscrollbar_policy(gtk::PolicyType::Automatic)
            .vexpand(true)
            .child(&list)
            .build();

        // Who is signed in, with sign out one press away.
        let footer = gtk::Box::new(gtk::Orientation::Horizontal, 10);
        footer.set_margin_top(8);
        footer.set_margin_bottom(8);
        footer.set_margin_start(14);
        footer.set_margin_end(8);

        let avatar = adw::Avatar::new(32, Some(&username), true);

        let who = gtk::Box::new(gtk::Orientation::Vertical, 0);
        who.set_hexpand(true);
        who.set_valign(gtk::Align::Center);
        let user_lbl = gtk::Label::new(Some(&username));
        user_lbl.set_halign(gtk::Align::Start);
        user_lbl.set_ellipsize(gtk::pango::EllipsizeMode::End);
        user_lbl.add_css_class("heading");
        let signed_in_lbl = gtk::Label::new(Some("Signed in"));
        signed_in_lbl.set_halign(gtk::Align::Start);
        signed_in_lbl.add_css_class("caption");
        signed_in_lbl.add_css_class("dim-label");
        who.append(&user_lbl);
        who.append(&signed_in_lbl);

        let sign_out = adaptive::touch_icon_button("system-log-out-symbolic", "Sign out");
        sign_out.set_valign(gtk::Align::Center);

        footer.append(&avatar);
        footer.append(&who);
        footer.append(&sign_out);

        let sidebar_inner = gtk::Box::new(gtk::Orientation::Vertical, 0);
        sidebar_inner.set_vexpand(true);
        sidebar_inner.append(&list_scroll);
        sidebar_inner.append(&gtk::Separator::new(gtk::Orientation::Horizontal));
        sidebar_inner.append(&footer);

        let sidebar_toolbar = adw::ToolbarView::new();
        sidebar_toolbar.add_top_bar(&sidebar_header);
        sidebar_toolbar.set_top_bar_style(adw::ToolbarStyle::Flat);
        sidebar_toolbar.set_content(Some(&sidebar_inner));

        // --- Content stack ---
        let content_stack = gtk::Stack::new();
        content_stack.set_transition_type(gtk::StackTransitionType::Crossfade);

        // Pages are built the first time they are opened: most windows only
        // ever show the first one, and an unopened page holds no widgets.
        let ensure_page: Rc<dyn Fn(&str)> = Rc::new({
            let content_stack = content_stack.clone();
            let state = state.clone();
            let toast = toast.clone();
            move |name: &str| {
                if content_stack.child_by_name(name).is_some() {
                    return;
                }
                let root = match name {
                    "backup" => BackupPage::new(state.clone(), toast.clone()).root().clone(),
                    "sync" => SyncPage::new(state.clone(), toast.clone()).root().clone(),
                    "status" => StatusPage::new(state.clone()).root().clone(),
                    "settings" => SettingsPage::new(toast.clone()).root().clone(),
                    _ => return,
                };
                content_stack.add_named(&root, Some(name));
            }
        });
        ensure_page("backup");
        content_stack.set_visible_child_name("backup");

        let content_header = adw::HeaderBar::new();
        content_header.add_css_class("flat");
        let window_title = adw::WindowTitle::new("Folder upload", "");
        content_header.set_title_widget(Some(&window_title));

        // On narrow screens the sidebar collapses; this button brings it back.
        let menu_btn = gtk::Button::from_icon_name("open-menu-symbolic");
        menu_btn.add_css_class("flat");
        menu_btn.add_css_class("touch-target");
        menu_btn.set_tooltip_text(Some("Open navigation"));
        menu_btn.set_visible(split.is_collapsed());
        content_header.pack_start(&menu_btn);

        split.connect_collapsed_notify({
            let menu_btn = menu_btn.clone();
            move |view| {
                menu_btn.set_visible(view.is_collapsed());
            }
        });

        menu_btn.connect_clicked({
            let split = split.clone();
            move |_| {
                split.set_show_sidebar(true);
            }
        });

        let content_toolbar = adw::ToolbarView::new();
        content_toolbar.add_top_bar(&content_header);
        content_toolbar.set_top_bar_style(adw::ToolbarStyle::Flat);
        content_toolbar.set_content(Some(&content_stack));

        split.set_sidebar(Some(&sidebar_toolbar));
        split.set_content(Some(&content_toolbar));

        adaptive::bind_narrow(&split, {
            let split = split.clone();
            Rc::new(move |narrow| {
                split.set_collapsed(narrow);
                if narrow {
                    split.set_show_sidebar(false);
                }
            })
        });

        let page_state = Rc::new(RefCell::new(Page::Backup));
        list.connect_row_activated({
            let content_stack = content_stack.clone();
            let ensure_page = ensure_page.clone();
            let window_title = window_title.clone();
            let page_state = page_state.clone();
            let row_backup = row_backup.clone();
            let row_sync = row_sync.clone();
            let row_status = row_status.clone();
            let row_settings = row_settings.clone();
            let split = split.clone();
            move |_, row| {
                let (name, label, page) = if row == row_backup.upcast_ref::<gtk::ListBoxRow>() {
                    ("backup", "Folder upload", Page::Backup)
                } else if row == row_sync.upcast_ref::<gtk::ListBoxRow>() {
                    ("sync", "Sync", Page::Sync)
                } else if row == row_status.upcast_ref::<gtk::ListBoxRow>() {
                    ("status", "Status", Page::Status)
                } else if row == row_settings.upcast_ref::<gtk::ListBoxRow>() {
                    ("settings", "Settings", Page::Settings)
                } else {
                    return;
                };
                *page_state.borrow_mut() = page;
                ensure_page(name);
                content_stack.set_visible_child_name(name);
                window_title.set_title(label);
                if split.is_collapsed() {
                    split.set_show_sidebar(false);
                }
            }
        });

        sign_out.connect_clicked({
            let state = state.clone();
            let toast = toast.clone();
            let on_signed_out = on_signed_out.clone();
            move |_| {
                let state = state.clone();
                let toast = toast.clone();
                let on_signed_out = on_signed_out.clone();
                spawn_blocking(
                    move || luna_desktop::logout(&state),
                    move |result| {
                        if let Err(e) = result {
                            toast_error(&toast, e);
                        }
                        on_signed_out();
                    },
                );
            }
        });

        Self {
            root: split.upcast(),
            display_name: username,
        }
    }

    pub fn root(&self) -> &gtk::Widget {
        &self.root
    }

    pub fn display_name(&self) -> &str {
        &self.display_name
    }
}
