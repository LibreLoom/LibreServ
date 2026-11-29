//! The shape every Luna Desktop editor dialog shares.
//!
//! A short form page with Cancel and Save in the header bar (so Save never
//! scrolls out of view), and a "choose a Luna folder" page that slides in over
//! it with the whole dialog height to browse in.

use std::cell::RefCell;
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;

use luna_desktop::AppState;

use super::adaptive::configure_form_dialog;
use super::folder_browser::FolderBrowser;
use super::spawn_blocking;

pub struct FormDialog {
    pub dialog: adw::Dialog,
    /// Errors show here so they appear above the dialog, not behind it.
    pub toast: Rc<adw::ToastOverlay>,
    pub nav: adw::NavigationView,
    /// Add `PreferencesGroup`s here.
    pub page: adw::PreferencesPage,
    pub save: gtk::Button,
}

impl FormDialog {
    pub fn new(parent: &impl IsA<gtk::Widget>, title: &str, save_label: &str) -> Self {
        let dialog = adw::Dialog::new();
        dialog.set_title(title);
        configure_form_dialog(&dialog, parent);

        let cancel = gtk::Button::with_label("Cancel");
        cancel.connect_clicked({
            let dialog = dialog.clone();
            move |_| {
                dialog.close();
            }
        });
        let save = gtk::Button::with_label(save_label);
        save.add_css_class("suggested-action");

        let header = adw::HeaderBar::new();
        header.set_show_start_title_buttons(false);
        header.set_show_end_title_buttons(false);
        header.pack_start(&cancel);
        header.pack_end(&save);

        let page = adw::PreferencesPage::new();
        let toolbar = adw::ToolbarView::new();
        toolbar.add_top_bar(&header);
        toolbar.set_content(Some(&page));

        let root = adw::NavigationPage::builder()
            .title(title)
            .child(&toolbar)
            .build();
        let nav = adw::NavigationView::new();
        nav.add(&root);

        let toast = Rc::new(adw::ToastOverlay::new());
        toast.set_child(Some(&nav));
        dialog.set_child(Some(toast.as_ref()));
        dialog.set_default_widget(Some(&save));

        Self {
            dialog,
            toast,
            nav,
            page,
            save,
        }
    }

    pub fn present(&self, parent: &impl IsA<gtk::Widget>) {
        self.dialog.present(Some(parent));
    }
}

/// What the destination row says for the current choice.
fn destination_summary(drive_id: &str, drive_label: &str, remote_path: &str) -> String {
    if drive_id.is_empty() {
        return "Not chosen yet".to_string();
    }
    let drive = if drive_label.is_empty() {
        "Drive"
    } else {
        drive_label
    };
    if remote_path.is_empty() {
        format!("{drive}: whole drive")
    } else {
        format!("{drive}: {remote_path}")
    }
}

/// One row that shows the chosen Luna folder and opens the folder browser as a
/// full-height page when pressed. `on_change` runs when the choice changes.
pub fn destination_row(
    form: &FormDialog,
    state: Arc<AppState>,
    title: &str,
    drive_id: Rc<RefCell<String>>,
    remote_path: Rc<RefCell<String>>,
    on_change: Rc<dyn Fn()>,
) -> adw::ActionRow {
    let drive_label = Rc::new(RefCell::new(String::new()));

    let row = adw::ActionRow::builder()
        .title(title)
        .activatable(true)
        .subtitle_lines(2)
        .build();
    row.add_prefix(&gtk::Image::from_icon_name("drive-harddisk-symbolic"));
    row.add_suffix(&gtk::Image::from_icon_name("go-next-symbolic"));

    let refresh = Rc::new({
        let row = row.clone();
        let drive_id = drive_id.clone();
        let remote_path = remote_path.clone();
        let drive_label = drive_label.clone();
        move || {
            row.set_subtitle(&destination_summary(
                &drive_id.borrow(),
                &drive_label.borrow(),
                &remote_path.borrow(),
            ));
        }
    });
    refresh();

    // An existing job only remembers the drive's id; look its name up once.
    if !drive_id.borrow().is_empty() {
        let id = drive_id.borrow().clone();
        let drive_label = drive_label.clone();
        let refresh = refresh.clone();
        let state = state.clone();
        spawn_blocking(
            move || luna_desktop::list_drives(&state),
            move |result| {
                if let Ok(drives) = result
                    && let Some(d) = drives.iter().find(|d| d.id == id)
                {
                    *drive_label.borrow_mut() = d.label.clone();
                    refresh();
                }
            },
        );
    }

    row.connect_activated({
        let nav = form.nav.clone();
        let toast = form.toast.clone();
        move |_| {
            let on_used: Rc<dyn Fn()> = Rc::new({
                let nav = nav.clone();
                move || {
                    nav.pop();
                }
            });
            let browser = FolderBrowser::new(
                state.clone(),
                toast.clone(),
                drive_id.clone(),
                remote_path.clone(),
                drive_label.clone(),
                on_used,
            );
            let toolbar = adw::ToolbarView::new();
            toolbar.add_top_bar(&adw::HeaderBar::new());
            let body = gtk::Box::new(gtk::Orientation::Vertical, 0);
            body.set_margin_top(6);
            body.set_margin_bottom(16);
            body.set_margin_start(16);
            body.set_margin_end(16);
            body.set_vexpand(true);
            body.append(browser.root());
            toolbar.set_content(Some(&body));
            let page = adw::NavigationPage::builder()
                .title("Choose a folder on Luna")
                .child(&toolbar)
                .build();
            // Backing out also keeps whatever drive was picked on the way.
            page.connect_hidden({
                let refresh = refresh.clone();
                let on_change = on_change.clone();
                move |_| {
                    refresh();
                    on_change();
                }
            });
            nav.push(&page);
        }
    });

    row
}

/// Ask before removing a job. `on_confirm` runs only on "Remove"; the default
/// answer is the safe one.
pub fn confirm_remove(
    parent: &impl IsA<gtk::Widget>,
    heading: &str,
    body: &str,
    on_confirm: impl Fn() + 'static,
) {
    let dialog = adw::AlertDialog::new(Some(heading), Some(body));
    dialog.add_responses(&[("cancel", "Keep it"), ("remove", "Remove")]);
    dialog.set_response_appearance("remove", adw::ResponseAppearance::Destructive);
    dialog.set_default_response(Some("cancel"));
    dialog.set_close_response("cancel");
    dialog.connect_response(None, move |_, response| {
        if response == "remove" {
            on_confirm();
        }
    });
    dialog.present(Some(parent));
}
