//! The Format menu in the macOS menu bar.
//!
//! There is one menu for the whole app, but what applies to the text belongs to a window. So every
//! page says how the items should look for its text, and the menu shows that for the window in
//! front. A chosen item goes to the page of that window, which runs the command.
//!
//! Other systems would put the menu inside every window, so there is none.

use crate::error::AppError;
use serde::Deserialize;
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard, PoisonError},
};
use tauri::{ipc::Channel, menu::MenuEvent, AppHandle, Manager, State, Window, WindowEvent};

/// An item of the menu.
struct FormattingItem {
    /// The `FormattingId` of the page.
    id: &'static str,
    name: &'static str,
    /// Only shown here: the page gets every key press first and handles these itself.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    shortcut: Option<&'static str>,
}

const fn item(
    id: &'static str,
    name: &'static str,
    shortcut: Option<&'static str>,
) -> FormattingItem {
    FormattingItem { id, name, shortcut }
}

/// The items, with a line between the groups. They are the same as `formattingItems` in
/// `src/domain/formatting.ts`.
const GROUPS: [&[FormattingItem]; 4] = [
    &[
        item("paragraph", "Paragraph", Some("Cmd+Alt+0")),
        item("heading-1", "Heading 1", Some("Cmd+Alt+1")),
        item("heading-2", "Heading 2", Some("Cmd+Alt+2")),
        item("heading-3", "Heading 3", Some("Cmd+Alt+3")),
    ],
    &[
        item("quote", "Quote", None),
        item("bullet-list", "Bullet List", Some("Cmd+Shift+8")),
        item("numbered-list", "Numbered List", Some("Cmd+Shift+7")),
        item("code-block", "Code Block", None),
    ],
    &[
        item("bold", "Bold", Some("Cmd+B")),
        item("italic", "Italic", Some("Cmd+I")),
        item("inline-code", "Inline Code", Some("Cmd+E")),
        item("link", "Link…", Some("Cmd+K")),
    ],
    &[item("horizontal-rule", "Horizontal Rule", None)],
];

fn formatting_items() -> impl Iterator<Item = &'static FormattingItem> {
    GROUPS.into_iter().flatten()
}

/// Which of the selected text has a style or format.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
enum FormattingState {
    Active,
    #[default]
    Inactive,
    Mixed,
}

/// How an item looks. By default it is dimmed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize)]
pub struct FormatMenuItem {
    enabled: bool,
    state: FormattingState,
    tooltip: Option<String>,
}

/// How the items look, by the id of each.
type FormatMenuState = HashMap<String, FormatMenuItem>;

/// What the pages of the open windows want of the menu.
#[derive(Default)]
pub struct FormatMenuManager(Mutex<Pages>);

#[derive(Default)]
struct Pages {
    /// By window label.
    pages: HashMap<String, Page>,
    /// The window in front, if it is one of the app's.
    focused: Option<String>,
}

#[derive(Default)]
struct Page {
    menu: FormatMenuState,
    on_choose: Option<Channel<String>>,
}

impl Pages {
    fn page(&mut self, window_label: &str) -> &mut Page {
        self.pages.entry(window_label.to_owned()).or_default()
    }

    fn set_menu(&mut self, window_label: &str, menu: FormatMenuState) {
        self.page(window_label).menu = menu;
    }

    fn register(&mut self, window_label: &str, on_choose: Channel<String>) {
        self.page(window_label).on_choose = Some(on_choose);
    }

    /// The window stays in front if it was, because after a reload its new page reports again.
    fn release(&mut self, window_label: &str) {
        self.pages.remove(window_label);
    }

    fn focus(&mut self, window_label: &str, focused: bool) {
        if focused {
            self.focused = Some(window_label.to_owned());
        } else if self.focused.as_deref() == Some(window_label) {
            // Another window may have reported before this one that it is in front.
            self.focused = None;
        }
    }

    fn in_front(&self) -> Option<&Page> {
        self.pages.get(self.focused.as_deref()?)
    }

    /// How the menu looks now. Items that are not in here are dimmed.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn menu(&self) -> FormatMenuState {
        self.in_front()
            .map(|page| page.menu.clone())
            .unwrap_or_default()
    }
}

impl FormatMenuManager {
    fn pages(&self) -> MutexGuard<'_, Pages> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Has the menu look like this while the window is in front.
///
/// Neither command is `async`, so both run on the main thread, in order with the events on which
/// a window is released.
#[tauri::command]
pub fn set_format_menu_items(
    window: Window,
    manager: State<'_, FormatMenuManager>,
    items: FormatMenuState,
) -> Result<(), AppError> {
    manager.pages().set_menu(window.label(), items);
    refresh(window.app_handle());
    Ok(())
}

/// Has the window's page told which item was chosen while the window is in front.
#[tauri::command]
pub fn register_format_menu_handler(
    window: Window,
    manager: State<'_, FormatMenuManager>,
    on_choose: Channel<String>,
) -> Result<(), AppError> {
    manager.pages().register(window.label(), on_choose);
    Ok(())
}

/// Shows the state of another window when it comes to the front.
pub(crate) fn on_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::Focused(focused) = event {
        let manager = window.state::<FormatMenuManager>();
        manager.pages().focus(window.label(), *focused);
        refresh(window.app_handle());
    }
}

/// Tells the page of the window in front that an item was chosen.
pub(crate) fn on_menu_event(app: &AppHandle, event: &MenuEvent) {
    let Some(item) = formatting_items().find(|item| event.id() == item.id) else {
        return;
    };
    let manager = app.state::<FormatMenuManager>();
    let on_choose = manager
        .pages()
        .in_front()
        .and_then(|page| page.on_choose.clone());
    if let Some(on_choose) = on_choose {
        let _ = on_choose.send(item.id.to_owned());
    }
}

/// Forgets a window that closed or whose page is gone.
pub(crate) fn release_window(app: &AppHandle, window_label: &str) {
    app.state::<FormatMenuManager>()
        .pages()
        .release(window_label);
    refresh(app);
}

/// Makes the menu look as the window in front wants it.
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
fn refresh(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let menu = app.state::<FormatMenuManager>().pages().menu();
        macos::show(&menu);
    }
}

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use super::{formatting_items, FormatMenuState, FormattingState, GROUPS};
    use objc2::MainThreadMarker;
    use objc2_app_kit::{
        NSAccessibility, NSApplication, NSControlStateValueMixed, NSControlStateValueOff,
        NSControlStateValueOn,
    };
    use objc2_foundation::NSString;
    use tauri::{
        menu::{Menu, MenuItem, PredefinedMenuItem, Submenu},
        AppHandle, Wry,
    };

    const TITLE: &str = "Format";

    /// The menu bar that Tauri gives an app without one, with the Format menu after Edit.
    pub(crate) fn menu_bar(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
        let format = Submenu::new(app, TITLE, true)?;
        for (index, group) in GROUPS.iter().enumerate() {
            if index > 0 {
                format.append(&PredefinedMenuItem::separator(app)?)?;
            }
            for item in *group {
                // Not a `CheckMenuItem`: it flips its own check mark when it is chosen, and has no
                // dash.
                let item = MenuItem::with_id(app, item.id, item.name, false, item.shortcut)?;
                format.append(&item)?;
            }
        }

        let menu_bar = Menu::default(app)?;
        let menus = menu_bar.items()?;
        let is_edit = |menu: &Submenu<Wry>| menu.text().is_ok_and(|title| title == "Edit");
        let edit = menus
            .iter()
            .position(|menu| menu.as_submenu().is_some_and(is_edit));
        menu_bar.insert(&format, edit.map_or(menus.len(), |index| index + 1))?;
        Ok(menu_bar)
    }

    /// Changes the items through AppKit, because Tauri has neither the dash nor tooltips.
    pub(super) fn show(state: &FormatMenuState) {
        let Some(main_thread) = MainThreadMarker::new() else {
            return;
        };
        let Some(menu) = NSApplication::sharedApplication(main_thread)
            .mainMenu()
            .and_then(|menu_bar| menu_bar.itemWithTitle(&NSString::from_str(TITLE)))
            .and_then(|item| item.submenu())
        else {
            return;
        };
        for item in formatting_items() {
            let Some(menu_item) = menu.itemWithTitle(&NSString::from_str(item.name)) else {
                continue;
            };
            let look = state.get(item.id).cloned().unwrap_or_default();
            menu_item.setEnabled(look.enabled);
            menu_item.setState(match look.state {
                FormattingState::Active => NSControlStateValueOn,
                FormattingState::Inactive => NSControlStateValueOff,
                FormattingState::Mixed => NSControlStateValueMixed,
            });
            let tooltip = look.tooltip.as_deref().map(NSString::from_str);
            menu_item.setToolTip(tooltip.as_deref());
            // VoiceOver gets nothing from the tooltip of a menu item.
            menu_item.setAccessibilityHelp(tooltip.as_deref());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bold(state: FormattingState) -> FormatMenuState {
        let look = FormatMenuItem {
            enabled: true,
            state,
            tooltip: None,
        };
        HashMap::from([("bold".to_owned(), look)])
    }

    #[test]
    fn shows_the_state_of_the_window_in_front() {
        let (one, two) = (bold(FormattingState::Active), bold(FormattingState::Mixed));
        let mut pages = Pages::default();
        pages.set_menu("main", one.clone());
        pages.set_menu("workspace-1", two.clone());
        // No window is in front yet, so everything is dimmed.
        assert_eq!(pages.menu(), FormatMenuState::default());

        pages.focus("main", true);
        assert_eq!(pages.menu(), one);
        pages.focus("main", false);
        assert_eq!(pages.menu(), FormatMenuState::default());
        pages.focus("workspace-1", true);
        assert_eq!(pages.menu(), two);

        // A window in the background changes nothing until it comes to the front.
        pages.set_menu("main", two.clone());
        pages.set_menu("workspace-1", one.clone());
        assert_eq!(pages.menu(), one);

        // The one that comes to the front may report first.
        pages.focus("main", true);
        pages.focus("workspace-1", false);
        assert_eq!(pages.menu(), two);
    }

    #[test]
    fn dims_everything_once_the_window_in_front_is_gone() {
        let mut pages = Pages::default();
        pages.set_menu("main", bold(FormattingState::Active));
        pages.focus("main", true);
        pages.release("main");
        assert_eq!(pages.menu(), FormatMenuState::default());

        // After a reload, the window is still in front when its new page reports.
        pages.set_menu("main", bold(FormattingState::Mixed));
        assert_eq!(pages.menu(), bold(FormattingState::Mixed));
    }

    #[test]
    fn has_the_items_of_the_page() {
        let source = include_str!("../../src/domain/formatting.ts");
        let quoted = |text: &str| text.split('\'').next().unwrap_or_default().to_owned();
        let page: Vec<_> = source
            .split("id: '")
            .skip(1)
            .map(|item| {
                let (_, name) = item.split_once("name: '").expect("an item has a name");
                (quoted(item), quoted(name))
            })
            .collect();
        // In a menu, the dots say that the item asks for something first.
        let menu: Vec<_> = formatting_items()
            .map(|item| {
                (
                    item.id.to_owned(),
                    item.name.trim_end_matches('…').to_owned(),
                )
            })
            .collect();
        assert_eq!(menu, page);
    }

    #[test]
    fn reads_what_the_page_sends() {
        let sent = serde_json::json!({
            "bold": { "enabled": true, "state": "mixed", "tooltip": null },
            "quote": { "enabled": false, "state": "inactive", "tooltip": "Turn the list off." },
        });
        let read: FormatMenuState = serde_json::from_value(sent).unwrap();
        assert_eq!(read["bold"], bold(FormattingState::Mixed)["bold"]);
        assert_eq!(read["quote"].tooltip.as_deref(), Some("Turn the list off."));
    }
}
