//! The items of our own in the macOS menu bar: the Format menu, Undo and Redo in the Edit menu, and
//! New Document in the File menu.
//!
//! There is one menu bar for the whole app, but what the items do belongs to a window. So every page
//! says how they should look for it, and the menus show that for the window in front. A chosen item
//! goes to the page of that window, which runs the command.
//!
//! Undo and Redo are here because the system's own only know what was typed, not what a command did
//! to the text. A system dialog has no page, so they stay the system's while one is in front.
//!
//! Other systems would put the menu inside every window, so there is none.

use crate::error::AppError;
use serde::Deserialize;
use std::{
    collections::HashMap,
    sync::{Mutex, MutexGuard, PoisonError},
};
use tauri::{ipc::Channel, menu::MenuEvent, AppHandle, Manager, State, Window, WindowEvent};

/// An item that the system does not have, or that does something else there.
struct OwnItem {
    /// The `MenuItemId` of the page.
    id: &'static str,
    name: &'static str,
    /// Only shown here: the page gets every key press first and handles these itself.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    shortcut: Option<&'static str>,
}

const fn item(id: &'static str, name: &'static str, shortcut: Option<&'static str>) -> OwnItem {
    OwnItem { id, name, shortcut }
}

/// The items of the Format menu, with a line between the groups. They are the same as `formattingItems` in
/// `src/domain/formatting.ts`, followed by `formattingBarItem`.
const FORMAT_GROUPS: [&[OwnItem]; 5] = [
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
    &[item(
        "formatting-bar",
        "Show Formatting Bar",
        Some("Ctrl+Shift+P"),
    )],
];

/// Take the place of the system's own in the Edit menu.
const HISTORY: [OwnItem; 2] = [
    item("undo", "Undo", Some("Cmd+Z")),
    item("redo", "Redo", Some("Cmd+Shift+Z")),
];

/// The first item of the File menu.
const NEW_DOCUMENT: OwnItem = item("new-document", "New Document", Some("Cmd+N"));

fn format_items() -> impl Iterator<Item = &'static OwnItem> {
    FORMAT_GROUPS.into_iter().flatten()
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
pub struct MenuItemLook {
    enabled: bool,
    state: FormattingState,
    tooltip: Option<String>,
}

/// How the items look, by the id of each.
type MenuState = HashMap<String, MenuItemLook>;

/// What the pages of the open windows want of the menu.
#[derive(Default)]
pub struct MenuManager(Mutex<Pages>);

#[derive(Default)]
struct Pages {
    /// By window label.
    pages: HashMap<String, Page>,
    /// The window in front, if it is one of the app's.
    focused: Option<String>,
}

#[derive(Default)]
struct Page {
    menu: MenuState,
    on_choose: Option<Channel<String>>,
}

impl Pages {
    fn page(&mut self, window_label: &str) -> &mut Page {
        self.pages.entry(window_label.to_owned()).or_default()
    }

    fn set_menu(&mut self, window_label: &str, menu: MenuState) {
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

    /// What hears of a chosen item.
    fn handler(&self) -> Option<Channel<String>> {
        self.in_front()?.on_choose.clone()
    }

    /// How the menu looks now. Items that are not in here are dimmed.
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    fn menu(&self) -> MenuState {
        if self.focused.is_none() {
            // A system dialog may be in front, and does not say whether it has something to undo.
            let available = MenuItemLook {
                enabled: true,
                ..MenuItemLook::default()
            };
            return HISTORY
                .iter()
                .map(|item| (item.id.to_owned(), available.clone()))
                .collect();
        }
        self.in_front()
            .map(|page| page.menu.clone())
            .unwrap_or_default()
    }
}

impl MenuManager {
    fn pages(&self) -> MutexGuard<'_, Pages> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Has the menu look like this while the window is in front.
///
/// Neither command is `async`, so both run on the main thread, in order with the events on which
/// a window is released.
#[tauri::command]
pub fn set_menu_items(
    window: Window,
    manager: State<'_, MenuManager>,
    items: MenuState,
) -> Result<(), AppError> {
    manager.pages().set_menu(window.label(), items);
    refresh(window.app_handle());
    Ok(())
}

/// Has the window's page told which item was chosen while the window is in front.
#[tauri::command]
pub fn register_menu_handler(
    window: Window,
    manager: State<'_, MenuManager>,
    on_choose: Channel<String>,
) -> Result<(), AppError> {
    manager.pages().register(window.label(), on_choose);
    Ok(())
}

/// Shows the state of another window when it comes to the front.
pub(crate) fn on_window_event(window: &Window, event: &WindowEvent) {
    if let WindowEvent::Focused(focused) = event {
        let manager = window.state::<MenuManager>();
        manager.pages().focus(window.label(), *focused);
        refresh(window.app_handle());
    }
}

/// Tells the page of the window in front that an item was chosen.
pub(crate) fn on_menu_event(app: &AppHandle, event: &MenuEvent) {
    let Some(item) = format_items()
        .chain(&HISTORY)
        .chain([&NEW_DOCUMENT])
        .find(|item| event.id() == item.id)
    else {
        return;
    };
    let manager = app.state::<MenuManager>();
    let (no_window, on_choose) = {
        let pages = manager.pages();
        (pages.focused.is_none(), pages.handler())
    };
    if let Some(on_choose) = on_choose {
        let _ = on_choose.send(item.id.to_owned());
    } else if no_window {
        #[cfg(target_os = "macos")]
        macos::pass_on(item.id);
    }
}

/// Forgets a window that closed or whose page is gone.
pub(crate) fn release_window(app: &AppHandle, window_label: &str) {
    app.state::<MenuManager>().pages().release(window_label);
    refresh(app);
}

/// Makes the menu look as the window in front wants it.
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
fn refresh(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let menu = app.state::<MenuManager>().pages().menu();
        macos::show(&menu);
    }
}

#[cfg(target_os = "macos")]
pub(crate) mod macos {
    use super::{
        format_items, FormattingState, MenuItemLook, MenuState, OwnItem, FORMAT_GROUPS, HISTORY,
        NEW_DOCUMENT,
    };
    use objc2::{rc::Retained, runtime::Sel, sel, MainThreadMarker, MainThreadOnly};
    use objc2_app_kit::{
        NSAccessibility, NSApplication, NSControlStateValueMixed, NSControlStateValueOff,
        NSControlStateValueOn, NSMenu, NSMenuItem,
    };
    use objc2_foundation::NSString;
    use tauri::{
        menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
        AppHandle, Wry,
    };

    const FORMAT_TITLE: &str = "Format";
    const EDIT_TITLE: &str = "Edit";
    const FILE_TITLE: &str = "File";

    /// An item that is dimmed until a page says how it looks.
    fn menu_item(app: &AppHandle, item: &OwnItem) -> tauri::Result<MenuItem<Wry>> {
        // Not a `CheckMenuItem`: it flips its own check mark when it is chosen, and has no dash.
        MenuItem::with_id(app, item.id, item.name, false, item.shortcut)
    }

    /// The menu bar that Tauri gives an app without one, with the Format menu after Edit, with Undo
    /// and Redo of our own, and with New Document at the top of File.
    pub(crate) fn build(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
        let format = Submenu::new(app, FORMAT_TITLE, true)?;
        for (index, group) in FORMAT_GROUPS.iter().enumerate() {
            if index > 0 {
                format.append(&PredefinedMenuItem::separator(app)?)?;
            }
            for item in *group {
                format.append(&menu_item(app, item)?)?;
            }
        }

        let menu_bar = Menu::default(app)?;
        let menus = menu_bar.items()?;
        let position = |title: &str| {
            let has_title = |menu: &Submenu<Wry>| menu.text().is_ok_and(|text| text == title);
            menus
                .iter()
                .position(|menu| menu.as_submenu().is_some_and(has_title))
        };
        if let Some(file) = position(FILE_TITLE).and_then(|index| menus[index].as_submenu()) {
            file.prepend(&PredefinedMenuItem::separator(app)?)?;
            file.prepend(&menu_item(app, &NEW_DOCUMENT)?)?;
        }
        let edit = position(EDIT_TITLE);
        if let Some(edit) = edit.and_then(|index| menus[index].as_submenu()) {
            for item in &HISTORY {
                replace(edit, item)?;
            }
        }
        menu_bar.insert(&format, edit.map_or(menus.len(), |index| index + 1))?;
        Ok(menu_bar)
    }

    /// Puts an item of our own where the menu has the system's item of the same name.
    fn replace(menu: &Submenu<Wry>, item: &OwnItem) -> tauri::Result<()> {
        let is_same = |entry: &MenuItemKind<Wry>| {
            entry
                .as_predefined_menuitem()
                .is_some_and(|entry| entry.text().is_ok_and(|name| name == item.name))
        };
        if let Some(index) = menu.items()?.iter().position(is_same) {
            menu.remove_at(index)?;
            menu.insert(&menu_item(menu.app_handle(), item)?, index)?;
        }
        Ok(())
    }

    /// What the system's item of this name does.
    fn system_action(id: &str) -> Option<Sel> {
        match id {
            "undo" => Some(sel!(undo:)),
            "redo" => Some(sel!(redo:)),
            _ => None,
        }
    }

    /// Has the system undo or redo, as its own items do. It asks whatever has the focus.
    pub(super) fn pass_on(id: &str) {
        let (Some(main_thread), Some(action)) = (MainThreadMarker::new(), system_action(id)) else {
            return;
        };
        // SAFETY: Both selectors exist, and take the sender as their only argument, which may be
        // missing.
        unsafe {
            NSApplication::sharedApplication(main_thread).sendAction_to_from(action, None, None)
        };
    }

    /// Gives Undo, Redo and New Document the icons of the system's own items, which macOS chooses by
    /// what an item does. Before macOS 26 there are none.
    pub(crate) fn add_icons() {
        let Some(main_thread) = MainThreadMarker::new() else {
            return;
        };
        let history = HISTORY
            .iter()
            .map(|item| (EDIT_TITLE, item, system_action(item.id)));
        // Not a `system_action`: without a window in front there is nothing to pass on.
        let new_document = (FILE_TITLE, &NEW_DOCUMENT, Some(sel!(newDocument:)));
        for (title, item, action) in history.chain([new_document]) {
            // SAFETY: The selectors exist. The item is never shown, so it cannot be chosen.
            let system_item = unsafe {
                NSMenuItem::initWithTitle_action_keyEquivalent(
                    NSMenuItem::alloc(main_thread),
                    &NSString::from_str(item.name),
                    action,
                    &NSString::new(),
                )
            };
            let menu_item = menu(main_thread, title)
                .and_then(|menu| menu.itemWithTitle(&NSString::from_str(item.name)));
            if let Some(menu_item) = menu_item {
                menu_item.setImage(system_item.image().as_deref());
            }
        }
    }

    /// A menu of the menu bar.
    fn menu(main_thread: MainThreadMarker, title: &str) -> Option<Retained<NSMenu>> {
        NSApplication::sharedApplication(main_thread)
            .mainMenu()?
            .itemWithTitle(&NSString::from_str(title))?
            .submenu()
    }

    /// Changes the items through AppKit, because Tauri has neither the dash nor tooltips.
    pub(super) fn show(state: &MenuState) {
        let Some(main_thread) = MainThreadMarker::new() else {
            return;
        };
        if let Some(file) = menu(main_thread, FILE_TITLE) {
            show_item(&file, &NEW_DOCUMENT, state.get(NEW_DOCUMENT.id));
        }
        if let Some(format) = menu(main_thread, FORMAT_TITLE) {
            format_items().for_each(|item| show_item(&format, item, state.get(item.id)));
        }
        if let Some(edit) = menu(main_thread, EDIT_TITLE) {
            HISTORY
                .iter()
                .for_each(|item| show_item(&edit, item, state.get(item.id)));
        }
    }

    fn show_item(menu: &NSMenu, item: &OwnItem, look: Option<&MenuItemLook>) {
        let Some(menu_item) = menu.itemWithTitle(&NSString::from_str(item.name)) else {
            return;
        };
        let look = look.cloned().unwrap_or_default();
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::{collections::HashSet, sync::Arc};

    fn bold(state: FormattingState) -> MenuState {
        let look = MenuItemLook {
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
        pages.focus("main", true);
        assert_eq!(pages.menu(), one);
        pages.focus("main", false);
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
    fn leaves_undo_and_redo_to_the_system_without_a_window_in_front() {
        let mut pages = Pages::default();
        pages.set_menu("main", bold(FormattingState::Active));
        let system = pages.menu();
        let enabled = system.iter().filter(|(_, look)| look.enabled);
        let enabled: HashSet<_> = enabled.map(|(id, _)| id.as_str()).collect();
        assert_eq!(enabled, HashSet::from(["undo", "redo"]));

        // A system dialog takes the focus from the window, and gives it back.
        pages.focus("main", true);
        assert_eq!(pages.menu(), bold(FormattingState::Active));
        pages.focus("main", false);
        assert_eq!(pages.menu(), system);
    }

    #[test]
    fn dims_everything_once_the_window_in_front_is_gone() {
        let mut pages = Pages::default();
        pages.set_menu("main", bold(FormattingState::Active));
        pages.focus("main", true);
        pages.release("main");
        assert_eq!(pages.menu(), MenuState::default());

        // After a reload, the window is still in front when its new page reports.
        pages.set_menu("main", bold(FormattingState::Mixed));
        assert_eq!(pages.menu(), bold(FormattingState::Mixed));
    }

    /// A page that writes down what was chosen in it.
    fn page_with(chosen: &Arc<Mutex<Vec<String>>>, name: &'static str) -> Channel<String> {
        let chosen = chosen.clone();
        Channel::new(move |body| {
            let id: String = body.deserialize()?;
            chosen.lock().unwrap().push(format!("{id} in {name}"));
            Ok(())
        })
    }

    #[test]
    fn tells_only_the_window_in_front_what_was_chosen() {
        let chosen = Arc::new(Mutex::new(Vec::new()));
        let mut pages = Pages::default();
        pages.register("main", page_with(&chosen, "main"));
        pages.register("workspace-1", page_with(&chosen, "workspace-1"));
        let choose = |pages: &Pages, item: &OwnItem| {
            let Some(page) = pages.handler() else {
                return false;
            };
            page.send(item.id.to_owned()).is_ok()
        };
        assert!(!choose(&pages, &NEW_DOCUMENT));

        pages.focus("workspace-1", true);
        assert!(choose(&pages, &NEW_DOCUMENT));
        pages.focus("main", true);
        pages.focus("workspace-1", false);
        assert!(choose(&pages, &NEW_DOCUMENT));
        pages.release("main");
        assert!(!choose(&pages, &NEW_DOCUMENT));
        assert_eq!(
            *chosen.lock().unwrap(),
            ["new-document in workspace-1", "new-document in main"]
        );
    }

    /// The page writes `Mod-Shift-p` for `Cmd+Shift+P`.
    fn as_on_page(shortcut: &str) -> String {
        let (modifiers, key) = shortcut
            .rsplit_once('+')
            .expect("a shortcut has a modifier");
        let modifiers = modifiers.replace("Cmd", "Mod").replace('+', "-");
        format!("{modifiers}-{}", key.to_lowercase())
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
                let shortcut = item.split_once("shortcut: '").map(|(_, keys)| quoted(keys));
                (quoted(item), quoted(name), shortcut)
            })
            .collect();
        let menu: Vec<_> = format_items()
            .map(|item| {
                (
                    item.id.to_owned(),
                    // In a menu, the dots say that the item asks for something first.
                    item.name.trim_end_matches('…').to_owned(),
                    item.shortcut.map(as_on_page),
                )
            })
            .collect();
        assert_eq!(menu, page);

        let contracts = include_str!("../../src/domain/contracts.ts");
        let [undo, redo] = HISTORY.map(|item| item.id);
        let ids = format!("export type HistoryId = '{undo}' | '{redo}'\n");
        assert!(contracts.contains(&ids));
        let ids = format!("| 'formatting-bar' | '{}'\n", NEW_DOCUMENT.id);
        assert!(contracts.contains(&ids));
    }

    #[test]
    fn reads_what_the_page_sends() {
        let sent = serde_json::json!({
            "bold": { "enabled": true, "state": "mixed", "tooltip": null },
            "quote": { "enabled": false, "state": "inactive", "tooltip": "Turn the list off." },
        });
        let read: MenuState = serde_json::from_value(sent).unwrap();
        assert_eq!(read["bold"], bold(FormattingState::Mixed)["bold"]);
        assert_eq!(read["quote"].tooltip.as_deref(), Some("Turn the list off."));
    }
}
