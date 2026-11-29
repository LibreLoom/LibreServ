use std::rc::Rc;

use adw::prelude::*;

pub struct AuthFailedView {
    root: gtk::Widget,
}

impl AuthFailedView {
    pub fn new(on_continue: Rc<dyn Fn()>) -> Self {
        let continue_btn = gtk::Button::builder()
            .label("Continue")
            .halign(gtk::Align::Center)
            .build();
        continue_btn.add_css_class("suggested-action");
        continue_btn.add_css_class("pill");
        continue_btn.connect_clicked(move |_| on_continue());

        let page = adw::StatusPage::builder()
            .icon_name("dialog-password-symbolic")
            .title("Sign in again")
            .description(
                "Luna no longer accepts the access token on this computer. Sign in with a new access token.",
            )
            .child(&continue_btn)
            .build();

        Self {
            root: page.upcast(),
        }
    }

    pub fn root(&self) -> &gtk::Widget {
        &self.root
    }
}
