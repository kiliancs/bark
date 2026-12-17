//! The windows a Chromium page opens for itself (`window.open` with a size, or `popup`: a sign-in, a
//! payment sheet), as WebKit's pages open theirs (`webkit/Popups.swift`). Chromium makes the popup's browser
//! itself (`on_before_popup`), in a container of a window Swift made (`Popups.swift`), so the page keeps
//! `window.opener` and the popup its own. A popup is no page of the shell's: it is a window beside the
//! browser's, which closes with its page. What it asks of the browser (signing in, a certificate, the
//! camera, a link for another app, a download) is asked as its page's (`asker_of`), and its dialogs are
//! sheets over its own window.
//!
//! A link the page's owner let be a window (`popup` in `transport.ts`) opens the same way, in the page's
//! session, with no tie to the page (`open`).

use super::*;

// On Windows and Linux, the same four are the desktop's (`desktop.rs`).
#[cfg(target_os = "macos")]
unsafe extern "C" {
    /// Makes a window of `width` by `height` points beside the browser's, with a container for a popup's
    /// browser, which Swift lends (`passRetained`) until `bark_chromium_popup_release`. `closed` is called
    /// with the token once the window is closing.
    fn bark_chromium_popup(
        token: i64,
        width: f64,
        height: f64,
        closed: extern "C" fn(i64),
    ) -> *mut c_void;
    /// Gives back a popup's container, and closes its window if it is still open.
    fn bark_chromium_popup_release(token: i64, view: *mut c_void);
    /// Names a popup's window, as WebKit's popups are named: by the host they show.
    fn bark_chromium_popup_title(token: i64, title: *const c_char);
    /// A popup's page shows an element full screen, or stops: its window follows.
    fn bark_chromium_popup_fullscreen(token: i64, value: bool);
}

/// One popup window, from when Chromium is let make it until its browser is gone.
struct Popup {
    /// The shell's page it was opened from, which asks for it.
    opener: i64,
    container: Container,
    /// Its browser, once Chromium made it.
    browser: Option<Browser>,
    /// The opener's browser and Chromium's number for the popup, until it is made: a popup Chromium gives
    /// up on is named by those (`aborted`).
    pending: Option<(i32, i32)>,
    /// Chromium's view left its container already (`teardown`).
    torn: bool,
}

#[derive(Default)]
struct Popups {
    windows: HashMap<i64, Popup>,
    /// Each popup's token, by its browser's identifier.
    keys: HashMap<i32, i64>,
    next: i64,
}

thread_local!(static POPUPS: RefCell<Popups> = RefCell::new(Popups::default()));

fn with_popups<R>(f: impl FnOnce(&mut Popups) -> R) -> R {
    POPUPS.with(|popups| f(&mut popups.borrow_mut()))
}

/// Swift's id for the popup `token`'s container and its dialogs: below every page's, which count up from 1.
// Only the macOS dialog handler (`BarkDialogs`) uses it: Chromium shows its own dialogs elsewhere.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn swift_id(token: i64) -> i64 {
    -token
}

/// The page that opened the popup whose browser is `key`.
pub(crate) fn opener_of(key: i32) -> Option<i64> {
    with_popups(|popups| {
        let token = popups.keys.get(&key)?;
        popups.windows.get(token).map(|popup| popup.opener)
    })
}

/// The shell's page that asks for `browser`: the page itself, or the page a popup was opened from.
pub(crate) fn asker_of(browser: Option<&mut Browser>) -> Option<i64> {
    let browser = browser?;
    let key = browser.identifier();
    page_of(Some(browser)).or_else(|| opener_of(key))
}

/// Who shows `browser`'s dialogs: its page, or the popup window it is, by Swift's id for it.
// Only the macOS dialog handler (`BarkDialogs`) uses it: Chromium shows its own dialogs elsewhere.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn dialog_owner(browser: Option<&mut Browser>) -> Option<i64> {
    let browser = browser?;
    let key = browser.identifier();
    page_of(Some(browser))
        .or_else(|| with_popups(|popups| popups.keys.get(&key).copied().map(swift_id)))
}

/// Whether the browser `key` is a popup's.
pub(crate) fn is_popup(key: i32) -> bool {
    with_popups(|popups| popups.keys.contains_key(&key))
}

/// Whether a popup's browser is open, or being made: Chromium shuts down only once none is.
pub(crate) fn any() -> bool {
    with_popups(|popups| !popups.windows.is_empty())
}

/// Whether a page asks for a window of its own (`popup`, a size, no toolbar), which Chromium names a
/// popup, rather than a tab.
fn wants_window(disposition: WindowOpenDisposition, features: Option<&PopupFeatures>) -> bool {
    // Linux makes no windows for popups yet (`desktop.rs`): each is a tab.
    if cfg!(target_os = "linux") {
        return false;
    }
    use sys::cef_window_open_disposition_t as D;
    sys::cef_window_open_disposition_t::from(disposition) == D::CEF_WOD_NEW_POPUP
        || features.is_some_and(|features| features.is_popup == 1)
}

/// The size a page asked its window to be, within what a screen holds, as WebKit's popups are.
fn size_of(features: Option<&PopupFeatures>) -> (f64, f64) {
    let asked = |set: i32, value: i32, otherwise: f64| {
        if set == 1 {
            f64::from(value)
        } else {
            otherwise
        }
    };
    let (width, height) = features.map_or((540., 640.), |features| {
        (
            asked(features.width_set, features.width, 540.),
            asked(features.height_set, features.height, 640.),
        )
    });
    (width.max(320.), height.max(240.))
}

/// A window for a popup of `opener`'s, kept with its container, and a handle to the container to put the
/// popup's browser in; or none when Chromium has gone.
fn make(opener: i64, width: f64, height: f64) -> Option<(i64, View)> {
    let token = with_popups(|popups| {
        popups.next += 1;
        popups.next
    });
    // SAFETY: on the main thread; Swift lends the container until `bark_chromium_popup_release`.
    let view = unsafe { bark_chromium_popup(token, width, height, closed) };
    if view.is_null() {
        return None;
    }
    // SAFETY: Swift lent `view` with a reference of its own (`passRetained`), held by this `Container` alone.
    let container = unsafe { Container::lent(view) };
    let view = container.view();
    with_popups(|popups| {
        popups.windows.insert(
            token,
            Popup {
                opener,
                container,
                browser: None,
                pending: None,
                torn: false,
            },
        )
    });
    Some((token, view))
}

/// Where a popup's browser goes: filling its container, the window's whole content.
fn child_of(container: View, width: f64, height: f64) -> WindowInfo {
    WindowInfo::default().set_as_child(
        container.handle(),
        &Rect {
            x: 0,
            y: 0,
            width: width as i32,
            height: height as i32,
        },
    )
}

/// What the page `opener` (or a popup of its, `source`) does with a window it opens: one it asks a size
/// or `popup` of is made here, in a window of its own, keeping its opener; any other is a tab, which the
/// shell opens (`Open` in `view.ts`). The answer is `on_before_popup`'s: 0 lets Chromium make it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn before_popup(
    opener: i64,
    source: i32,
    popup_id: i32,
    target_url: Option<&CefString>,
    disposition: WindowOpenDisposition,
    user_gesture: bool,
    features: Option<&PopupFeatures>,
    window_info: Option<&mut WindowInfo>,
    client: Option<&mut Option<Client>>,
) -> i32 {
    let url = target_url.map(text).unwrap_or_default();
    let scheme = url.split(':').next().unwrap_or_default().to_lowercase();
    let windowed = user_gesture
        && wants_window(disposition, features)
        && ["https", "http", "about"].contains(&scheme.as_str());
    let (Some(info), Some(client), true) = (window_info, client, windowed) else {
        // A popup the page cannot have as a window is a tab in front, or blocked by the shell when unactivated.
        let disposition = elsewhere(disposition).unwrap_or("ForegroundTab");
        emit(
            "Open",
            opener,
            json!({ "url": url, "disposition": disposition, "userGesture": user_gesture }),
        );
        return 1;
    };
    let (width, height) = size_of(features);
    let Some((token, container)) = make(opener, width, height) else {
        return 1;
    };
    with_popups(|popups| {
        if let Some(popup) = popups.windows.get_mut(&token) {
            popup.pending = Some((source, popup_id));
        }
    });
    // In the style its opener is, which Chromium chose already: a popup must be the same.
    let style = info.runtime_style;
    *info = WindowInfo {
        runtime_style: style,
        ..child_of(container, width, height)
    };
    *client = Some(client_of(token, opener));
    0
}

/// Chromium gave up on making the popup `popup_id` that the browser `source` asked for: its window goes.
pub(crate) fn aborted(source: i32, popup_id: i32) {
    let gone = with_popups(|popups| {
        let token = popups
            .windows
            .iter()
            .find(|(_, popup)| popup.pending == Some((source, popup_id)))
            .map(|(token, _)| *token)?;
        popups
            .windows
            .remove(&token)
            .map(|popup| (token, popup.container))
    });
    if let Some((token, container)) = gone {
        give_back(token, container);
    }
}

/// Opens `url` in a window of its own, in the session of the page `opener`, whose browser is `browser`:
/// a link the page's owner let be a window, with no tie to the page.
pub(crate) fn open(opener: i64, browser: &Browser, url: &str) {
    let scheme = url.split(':').next().unwrap_or_default().to_lowercase();
    if !["https", "http", "about"].contains(&scheme.as_str()) {
        return;
    }
    if cfg!(target_os = "linux") {
        // No window for it there (`wants_window`): a tab in front.
        emit("Open", opener, json!({ "url": url, "disposition": "ForegroundTab" }));
        return;
    }
    let Some(mut context) = browser.host().and_then(|host| host.request_context()) else {
        return;
    };
    let (width, height) = (1000., 720.);
    let Some((token, container)) = make(opener, width, height) else {
        return;
    };
    let info = child_of(container, width, height);
    let mut client = client_of(token, opener);
    let url = CefString::from(url);
    if browser_host_create_browser(
        Some(&info),
        Some(&mut client),
        Some(&url),
        Some(&BrowserSettings::default()),
        None,
        Some(&mut context),
    ) != 1
    {
        let gone = with_popups(|popups| popups.windows.remove(&token));
        if let Some(popup) = gone {
            give_back(token, popup.container);
        }
    }
}

/// Closes every popup the page `opener` opened, as it goes; or every popup, with none named, as Chromium
/// shuts down.
pub(crate) fn close_of(opener: Option<i64>) {
    let tokens: Vec<i64> = with_popups(|popups| {
        popups
            .windows
            .iter()
            .filter(|(_, popup)| opener.is_none_or(|opener| popup.opener == opener))
            .map(|(token, _)| *token)
            .collect()
    });
    for token in tokens {
        close(token);
    }
}

/// Closes the popup `token`: its window closed, or its page went. Chromium is told, and its view leaves
/// the container, which ends the browser (`on_before_close`, then `give_back`).
fn close(token: i64) {
    let found = with_popups(|popups| {
        let popup = popups.windows.get(&token)?;
        Some((popup.browser.clone(), popup.container.view()))
    });
    let Some((browser, container)) = found else {
        return;
    };
    let Some(browser) = browser else {
        // Not made yet: Chromium closes it as it is (`after_created`).
        return;
    };
    if let Some(host) = browser.host() {
        host.close_browser(1);
    }
    tear(token, container);
}

/// Takes Chromium's view out of the popup's container, once.
fn tear(token: i64, container: View) {
    let first = with_popups(|popups| {
        popups
            .windows
            .get_mut(&token)
            .is_some_and(|popup| !std::mem::replace(&mut popup.torn, true))
    });
    if first {
        teardown(container);
    }
}

/// Gives Swift back the popup's container, which closes its window, and drops its dialogs.
fn give_back(token: i64, container: Container) {
    #[cfg(target_os = "macos")]
    forget_dialogs(swift_id(token));
    // SAFETY: on the main thread; `into_raw` consumes the one `Container` that holds Swift's reference, so
    // each container Swift lent is given back once, here.
    unsafe { bark_chromium_popup_release(token, container.into_raw()) }
}

/// What Swift calls once a popup's window is closing (its close button, ⌘W): the popup closes with it.
extern "C" fn closed(token: i64) {
    close(token);
    beat();
}

/// The client of the popup `token`, opened from the page `opener`: its own life and window, and the
/// opener's handlers for what it asks of the browser.
fn client_of(token: i64, opener: i64) -> Client {
    BarkClient::new(Handlers {
        display: BarkPopupDisplay::new(token),
        life_span: BarkPopupLifeSpan::new(token, opener),
        load: BarkLoad::new(),
        focus: BarkFocus::new(),
        find: BarkFind::new(),
        requests: BarkRequests::new(),
        downloads: BarkDownloads::new(),
        permissions: BarkPermissions::new(),
        #[cfg(target_os = "macos")]
        dialogs: BarkDialogs::new(),
        // A popup is a window of its own, Alloy style, where Chromium draws its menu itself.
        #[cfg(target_os = "macos")]
        menus: crate::macos::menus(false),
    })
}

wrap_life_span_handler! {
    struct BarkPopupLifeSpan {
        token: i64,
        opener: i64,
    }

    impl LifeSpanHandler {
        fn on_after_created(&self, browser: Option<&mut Browser>) {
            let Some(browser) = browser else { return };
            let key = browser.identifier();
            let kept = with_popups(|popups| {
                let popup = popups.windows.get_mut(&self.token)?;
                popup.browser = Some(browser.clone());
                popup.pending = None;
                popups.keys.insert(key, self.token);
                Some(())
            });
            // Its window closed, or its page went, while Chromium made it.
            if kept.is_none()
                && let Some(host) = browser.host()
            {
                host.close_browser(1);
            }
        }

        fn on_before_popup(
            &self,
            browser: Option<&mut Browser>,
            _frame: Option<&mut Frame>,
            popup_id: ::std::os::raw::c_int,
            target_url: Option<&CefString>,
            _target_frame_name: Option<&CefString>,
            target_disposition: WindowOpenDisposition,
            user_gesture: ::std::os::raw::c_int,
            popup_features: Option<&PopupFeatures>,
            window_info: Option<&mut WindowInfo>,
            client: Option<&mut Option<Client>>,
            _settings: Option<&mut BrowserSettings>,
            _extra_info: Option<&mut Option<DictionaryValue>>,
            _no_javascript_access: Option<&mut ::std::os::raw::c_int>,
        ) -> ::std::os::raw::c_int {
            // A popup's own windows are its page's, as in WebKit, while that page is there.
            let page = with(|state| state.pages.contains_key(&self.opener)).unwrap_or(false);
            let Some(source) = browser.map(|browser| browser.identifier()).filter(|_| page) else {
                return 1;
            };
            before_popup(
                self.opener,
                source,
                popup_id,
                target_url,
                target_disposition,
                user_gesture != 0,
                popup_features,
                window_info,
                client,
            )
        }

        fn on_before_popup_aborted(&self, browser: Option<&mut Browser>, popup_id: ::std::os::raw::c_int) {
            if let Some(browser) = browser {
                aborted(browser.identifier(), popup_id);
            }
        }

        fn do_close(&self, _browser: Option<&mut Browser>) -> ::std::os::raw::c_int {
            // The page closed itself (`window.close()`), or was closed: Chromium's view leaves the
            // container, and the window goes once the browser has (`on_before_close`).
            let container = with_popups(|popups| popups.windows.get(&self.token).map(|popup| popup.container.view()));
            if let Some(container) = container {
                tear(self.token, container);
            }
            1
        }

        fn on_before_close(&self, browser: Option<&mut Browser>) {
            let key = browser.map(|browser| browser.identifier());
            let gone = with_popups(|popups| {
                if let Some(key) = key {
                    popups.keys.remove(&key);
                }
                popups.windows.remove(&self.token)
            });
            if let Some(key) = key {
                for (asked, then) in take_answers(key) {
                    then(asked, Err("The window closed".into()));
                }
            }
            if let Some(popup) = gone {
                give_back(self.token, popup.container);
            }
        }
    }
}

wrap_display_handler! {
    struct BarkPopupDisplay {
        token: i64,
    }

    impl DisplayHandler {
        fn on_address_change(
            &self,
            _browser: Option<&mut Browser>,
            frame: Option<&mut Frame>,
            url: Option<&CefString>,
        ) {
            if frame.is_none_or(|frame| frame.is_main() != 1) {
                return;
            }
            let host = url.map(text).and_then(|url| host_of(&url)).unwrap_or_else(|| "Bark".into());
            let title = CString::new(host.replace('\0', "")).unwrap_or_default();
            // SAFETY: on the main thread, with a C string that lives through the call.
            unsafe { bark_chromium_popup_title(self.token, title.as_ptr()) }
        }

        fn on_fullscreen_mode_change(&self, _browser: Option<&mut Browser>, fullscreen: ::std::os::raw::c_int) {
            // SAFETY: on the main thread.
            unsafe { bark_chromium_popup_fullscreen(self.token, fullscreen == 1) }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn features(width: Option<i32>, height: Option<i32>, popup: bool) -> PopupFeatures {
        PopupFeatures {
            width: width.unwrap_or(0),
            width_set: i32::from(width.is_some()),
            height: height.unwrap_or(0),
            height_set: i32::from(height.is_some()),
            is_popup: i32::from(popup),
            ..Default::default()
        }
    }

    #[test]
    fn a_popup_is_the_size_it_asked_within_bounds() {
        assert_eq!(
            size_of(Some(&features(Some(460), Some(400), true))),
            (460., 400.)
        );
        assert_eq!(
            size_of(Some(&features(Some(100), None, true))),
            (320., 640.)
        );
        assert_eq!(size_of(None), (540., 640.));
    }

    #[test]
    fn only_a_popup_is_a_window() {
        use sys::cef_window_open_disposition_t as D;
        let tab = WindowOpenDisposition::from(D::CEF_WOD_NEW_FOREGROUND_TAB);
        let popup = WindowOpenDisposition::from(D::CEF_WOD_NEW_POPUP);
        // Linux makes every popup a tab (`wants_window`).
        let windows = !cfg!(target_os = "linux");
        assert!(!wants_window(tab, Some(&features(None, None, false))));
        assert_eq!(
            wants_window(tab, Some(&features(Some(460), None, true))),
            windows
        );
        assert_eq!(wants_window(popup, None), windows);
    }
}
