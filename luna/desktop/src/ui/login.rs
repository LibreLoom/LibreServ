use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::sync::Arc;

use adw::prelude::*;
use gtk::gio;
use luna_desktop::{AppState, LUNA_ADDRESS_PLACEHOLDER, normalize_luna_base_url};

use super::spawn_blocking;
use super::toast_error;

fn env_optional(key: &str) -> Option<String> {
    std::env::var(key)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn auto_login_enabled() -> bool {
    matches!(
        std::env::var("LUNA_DESKTOP_AUTO_LOGIN")
            .unwrap_or_default()
            .to_ascii_lowercase()
            .as_str(),
        "1" | "true" | "yes"
    )
}

fn dev_auto_credentials(
    auto_enabled: bool,
    prefill_url: Option<&str>,
    prefill_code: &str,
) -> Option<(String, String)> {
    let url = prefill_url?.trim();
    let code = prefill_code.trim();
    if !auto_enabled || url.is_empty() || code.is_empty() {
        return None;
    }
    Some((url.to_string(), code.to_string()))
}

/// AdwEntryRow has no accessor for its inner GtkText, so walk the row to find
/// it. The title stays short ("Luna address") so the label that floats up on
/// focus never doubles as the hint.
fn entry_text(row: &adw::EntryRow) -> Option<gtk::Text> {
    fn find(widget: &gtk::Widget) -> Option<gtk::Text> {
        if let Ok(text) = widget.clone().downcast::<gtk::Text>() {
            return Some(text);
        }
        let mut child = widget.first_child();
        while let Some(c) = child {
            if let Some(found) = find(&c) {
                return Some(found);
            }
            child = c.next_sibling();
        }
        None
    }
    find(row.upcast_ref())
}

pub struct LoginView {
    root: gtk::Widget,
    url_row: adw::EntryRow,
    code_row: adw::PasswordEntryRow,
    error_label: gtk::Label,
    connecting_box: gtk::Box,
    reconnect_btn: gtk::Button,
    reconnect_base: Rc<RefCell<Option<String>>>,
    run_connect: Rc<dyn Fn(String, String)>,
    dev_auto: RefCell<Option<(String, String)>>,
}

impl LoginView {
    pub fn new(
        state: Arc<AppState>,
        toast: Rc<adw::ToastOverlay>,
        on_signed_in: Rc<dyn Fn(luna_desktop::SessionInfo)>,
    ) -> Self {
        let clamp = adw::Clamp::new();
        clamp.set_maximum_size(420);

        let box_ = gtk::Box::new(gtk::Orientation::Vertical, 18);
        box_.set_valign(gtk::Align::Center);
        box_.set_margin_top(48);
        box_.set_margin_bottom(48);
        box_.set_margin_start(24);
        box_.set_margin_end(24);

        let title = gtk::Label::new(Some("Connect to Luna"));
        title.add_css_class("title-1");
        title.set_halign(gtk::Align::Start);

        let subtitle = gtk::Label::new(Some(
            "Open Luna in a browser, go to Settings -> Devices, choose Add a device, then choose Log into Luna Desktop. This screen connects by itself.",
        ));
        subtitle.set_wrap(true);
        subtitle.set_halign(gtk::Align::Start);
        subtitle.add_css_class("dim-label");

        let connecting_box = gtk::Box::new(gtk::Orientation::Horizontal, 8);
        connecting_box.set_halign(gtk::Align::Start);
        let spinner = gtk::Spinner::new();
        spinner.set_spinning(true);
        let connecting_lbl = gtk::Label::new(Some("Connecting..."));
        connecting_box.append(&spinner);
        connecting_box.append(&connecting_lbl);
        connecting_box.set_visible(false);

        let error_label = gtk::Label::new(None);
        error_label.set_wrap(true);
        error_label.set_selectable(true);
        error_label.set_halign(gtk::Align::Start);
        error_label.add_css_class("error");
        error_label.set_visible(false);

        let reconnect_btn = gtk::Button::builder()
            .label("Reconnect")
            .halign(gtk::Align::Start)
            .build();
        reconnect_btn.add_css_class("suggested-action");
        reconnect_btn.add_css_class("pill");
        reconnect_btn.set_visible(false);

        let group = adw::PreferencesGroup::new();

        // Dev only: LUNA_DESKTOP_URL / LUNA_DESKTOP_CODE from `make desktop-dev`.
        let prefill_url = env_optional("LUNA_DESKTOP_URL");
        let default_code = env_optional("LUNA_DESKTOP_CODE")
            .or_else(|| env_optional("LUNA_DESKTOP_TOKEN"))
            .unwrap_or_default();

        // The example is a hint for the empty field. Focus floats the title up
        // into the same spot, so drop the hint while the field has the caret.
        let url_row = adw::EntryRow::builder().title("Luna address").build();
        if let Some(text) = entry_text(&url_row) {
            text.set_placeholder_text(Some(LUNA_ADDRESS_PLACEHOLDER));
            text.connect_has_focus_notify(move |text| {
                let hint = if text.has_focus() {
                    None
                } else {
                    Some(LUNA_ADDRESS_PLACEHOLDER)
                };
                text.set_placeholder_text(hint);
            });
        }
        if let Some(url) = prefill_url.as_ref() {
            url_row.set_text(url);
        }
        group.add(&url_row);

        let code_row = adw::PasswordEntryRow::builder().title("Code").build();
        if !default_code.is_empty() {
            code_row.set_text(&default_code);
        }
        group.add(&code_row);
        url_row.connect_entry_activated({
            let code_row = code_row.clone();
            move |_| {
                code_row.grab_focus();
            }
        });

        let connect_btn = gtk::Button::builder()
            .label("Connect")
            .halign(gtk::Align::Fill)
            .build();
        connect_btn.add_css_class("suggested-action");
        connect_btn.add_css_class("pill");

        let advanced_box = gtk::Box::new(gtk::Orientation::Vertical, 12);
        advanced_box.append(&group);
        advanced_box.append(&connect_btn);
        let advanced = gtk::Expander::new(Some("Advanced"));
        advanced.set_child(Some(&advanced_box));

        box_.append(&title);
        box_.append(&subtitle);
        box_.append(&connecting_box);
        box_.append(&error_label);
        box_.append(&reconnect_btn);
        box_.append(&advanced);
        clamp.set_child(Some(&box_));

        let busy = Rc::new(Cell::new(false));
        let reconnect_base: Rc<RefCell<Option<String>>> = Rc::new(RefCell::new(None));

        let run_connect: Rc<dyn Fn(String, String)> = {
            let state = state.clone();
            let toast = toast.clone();
            let on_signed_in = on_signed_in.clone();
            let url_row = url_row.clone();
            let code_row = code_row.clone();
            let error_label = error_label.clone();
            let connecting_box = connecting_box.clone();
            let connect_btn = connect_btn.clone();
            let reconnect_btn = reconnect_btn.clone();
            let reconnect_base = reconnect_base.clone();
            let busy = busy.clone();
            Rc::new(move |typed: String, code: String| {
                if busy.get() {
                    return;
                }
                let code = code.trim().to_string();
                if code.is_empty() {
                    let msg = "Enter the code from Luna.";
                    error_label.set_text(msg);
                    error_label.set_visible(true);
                    toast_error(&toast, msg);
                    return;
                }
                // Normalize before leaving the UI thread so the field shows the
                // canonical form even when connecting fails.
                let base_url = match normalize_luna_base_url(&typed) {
                    Ok(url) => {
                        url_row.set_text(&url);
                        code_row.set_text(&code);
                        url
                    }
                    Err(e) => {
                        error_label.set_text(&e);
                        error_label.set_visible(true);
                        toast_error(&toast, &e);
                        return;
                    }
                };
                busy.set(true);
                connect_btn.set_sensitive(false);
                connecting_box.set_visible(true);
                error_label.set_visible(false);
                reconnect_btn.set_visible(false);
                *reconnect_base.borrow_mut() = None;

                let state = state.clone();
                spawn_blocking(
                    move || -> Result<luna_desktop::SessionInfo, String> {
                        luna_desktop::login(&state, &base_url, &code)
                    },
                    {
                        let toast = toast.clone();
                        let on_signed_in = on_signed_in.clone();
                        let error_label = error_label.clone();
                        let connecting_box = connecting_box.clone();
                        let connect_btn = connect_btn.clone();
                        let busy = busy.clone();
                        move |result: Result<luna_desktop::SessionInfo, String>| {
                            busy.set(false);
                            connect_btn.set_sensitive(true);
                            connecting_box.set_visible(false);
                            match result {
                                Ok(info) => {
                                    let _ = luna_desktop::autostart::init_default();
                                    on_signed_in(info);
                                }
                                Err(e) => {
                                    error_label.set_text(&e);
                                    error_label.set_visible(true);
                                    toast_error(&toast, &e);
                                }
                            }
                        }
                    },
                );
            })
        };

        connect_btn.connect_clicked({
            let run_connect = run_connect.clone();
            let url_row = url_row.clone();
            let code_row = code_row.clone();
            move |_| {
                run_connect(url_row.text().to_string(), code_row.text().to_string());
            }
        });
        code_row.connect_entry_activated({
            let run_connect = run_connect.clone();
            let url_row = url_row.clone();
            let code_row = code_row.clone();
            move |_| {
                run_connect(url_row.text().to_string(), code_row.text().to_string());
            }
        });

        reconnect_btn.connect_clicked({
            let reconnect_base = reconnect_base.clone();
            let toast = toast.clone();
            let error_label = error_label.clone();
            let reconnect_btn = reconnect_btn.clone();
            move |_| {
                if let Some(base) = reconnect_base.borrow_mut().take() {
                    let url = format!("{}/settings#devices", base.trim_end_matches('/'));
                    if gio::AppInfo::launch_default_for_uri(
                        &url,
                        gio::AppLaunchContext::NONE,
                    )
                    .is_err()
                    {
                        toast_error(
                            &toast,
                            "Couldn't open your browser. Open Luna yourself, go to Settings -> Devices, choose Add a device, then choose Log into Luna Desktop.",
                        );
                    }
                }
                error_label.set_visible(false);
                reconnect_btn.set_visible(false);
            }
        });

        // Dev loop: remember the injected credentials, but wait for the
        // saved-session check before redeeming the one-time code. Sending it
        // while that check is in flight would reuse a code a restored session
        // has already rotated.
        let dev_auto =
            dev_auto_credentials(auto_login_enabled(), prefill_url.as_deref(), &default_code);

        Self {
            root: clamp.upcast(),
            url_row,
            code_row,
            error_label,
            connecting_box,
            reconnect_btn,
            reconnect_base,
            run_connect,
            dev_auto: RefCell::new(dev_auto),
        }
    }

    /// Dev loop: redeem the injected one-time code once, after the start-up
    /// session check has settled on a signed-out state.
    pub fn try_dev_auto_connect(&self) {
        let credentials = self.dev_auto.borrow_mut().take();
        if let Some((url, code)) = credentials {
            (self.run_connect)(url, code);
        }
    }

    /// Handle a `luna://pair` handoff from Luna in the browser.
    pub fn offer_pair(&self, raw: &str) {
        match luna_desktop::pairing::decode(raw) {
            Some(pair) => {
                self.error_label.set_visible(false);
                let run_connect = self.run_connect.clone();
                run_connect(pair.url, pair.token);
            }
            None => {
                self.reconnect_btn.set_visible(false);
                *self.reconnect_base.borrow_mut() = None;
                let msg = "That didn't include a Luna address and code. Try again in Luna.";
                self.error_label.set_text(msg);
                self.error_label.set_visible(true);
            }
        }
    }

    /// Show the exact signed-out message and the Reconnect action after a 401.
    pub fn show_reconnect(&self, base_url: &str) {
        let shown =
            normalize_luna_base_url(base_url).unwrap_or_else(|_| base_url.trim().to_string());
        self.url_row.set_text(&shown);
        self.code_row.set_text("");
        self.connecting_box.set_visible(false);
        self.error_label
            .set_text(luna_desktop::rotate::SIGNED_OUT_MESSAGE);
        self.error_label.set_visible(true);
        self.reconnect_btn.set_visible(true);
        *self.reconnect_base.borrow_mut() = Some(shown);
    }

    /// Return to the plain receiver screen (after signing out).
    pub fn reset(&self) {
        self.error_label.set_visible(false);
        self.connecting_box.set_visible(false);
        self.reconnect_btn.set_visible(false);
        self.code_row.set_text("");
        *self.reconnect_base.borrow_mut() = None;
    }

    pub fn root(&self) -> &gtk::Widget {
        &self.root
    }
}

#[cfg(test)]
mod tests {
    use super::dev_auto_credentials;

    #[test]
    fn dev_auto_requires_enabled_url_and_code() {
        assert_eq!(
            dev_auto_credentials(true, Some(" http://127.0.0.1:8090 "), " code "),
            Some(("http://127.0.0.1:8090".to_string(), "code".to_string()))
        );
        assert_eq!(
            dev_auto_credentials(false, Some("http://127.0.0.1:8090"), "code"),
            None
        );
        assert_eq!(dev_auto_credentials(true, None, "code"), None);
        assert_eq!(dev_auto_credentials(true, Some("  "), "code"), None);
        assert_eq!(
            dev_auto_credentials(true, Some("http://127.0.0.1:8090"), "  "),
            None
        );
    }
}
