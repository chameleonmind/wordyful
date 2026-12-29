//! Calculates where windows go, from the remembered window placement and the screens there are.
//!
//! All of it is in logical pixels, because screens can have different scale factors.

use tauri::{window::Monitor, PhysicalPosition, PhysicalRect, PhysicalSize};

/// How far down and to the right a new window is from the one it was opened from.
const SHIFT: f64 = 32.0;

/// The size and position of a window or a part of the desktop.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Frame {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

/// How a window is arranged. The frame is the one it has while neither zoomed nor in full screen.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Placement {
    pub frame: Frame,
    pub zoomed: bool,
    pub full_screen: bool,
}

/// A connected screen.
#[derive(Clone, Copy, Debug)]
pub(crate) struct Screen {
    bounds: Frame,
    /// The part without the menu bar and the Dock.
    work_area: Frame,
}

impl From<&Monitor> for Screen {
    fn from(monitor: &Monitor) -> Self {
        Self::from_pixels(
            *monitor.position(),
            *monitor.size(),
            *monitor.work_area(),
            monitor.scale_factor(),
        )
    }
}

impl Screen {
    fn from_pixels(
        position: PhysicalPosition<i32>,
        size: PhysicalSize<u32>,
        work_area: PhysicalRect<i32, u32>,
        scale_factor: f64,
    ) -> Self {
        let logical = |position: PhysicalPosition<i32>, size: PhysicalSize<u32>| {
            let position = position.to_logical(scale_factor);
            let size = size.to_logical(scale_factor);
            Frame {
                x: position.x,
                y: position.y,
                width: size.width,
                height: size.height,
            }
        };
        Self {
            bounds: logical(position, size),
            work_area: logical(work_area.position, work_area.size),
        }
    }
}

/// The screens windows can be placed on.
pub(crate) struct Desktop {
    pub(crate) main: Screen,
    pub(crate) screens: Vec<Screen>,
    /// The size below which no window may get.
    pub(crate) minimum: (f64, f64),
}

impl Desktop {
    /// The placement for a window when none is remembered.
    pub(crate) fn first_placement(&self) -> Placement {
        let free = self.main.work_area;
        Placement {
            frame: self.centered(free.width * 0.8, free.height * 0.8),
            zoomed: false,
            full_screen: false,
        }
    }

    /// The remembered placement, changed only as far as the screens there are now require it.
    ///
    /// A window counts as being on the screen that has its middle. If there is none, that screen
    /// is no longer connected.
    pub(crate) fn restored(&self, remembered: Placement) -> Placement {
        let frame = remembered.frame;
        let frame = match self.screen_of(frame) {
            Some(screen) => self.fitted(frame, screen.work_area),
            None => self.centered(frame.width, frame.height),
        };
        Placement {
            frame,
            ..remembered
        }
    }

    /// The frame for a window that is opened from the one with the frame `opener`.
    ///
    /// It is shifted so that both can be seen. Where there is no room for that, it starts again
    /// at the top left of the screen.
    pub(crate) fn beside(&self, opener: Frame) -> Frame {
        let area = self.screen_of(opener).unwrap_or(self.main).work_area;
        let (width, height) = self.limited(opener.width, opener.height, area);
        let (x, y) = (opener.x + SHIFT, opener.y + SHIFT);
        let has_room = x >= area.x
            && y >= area.y
            && x + width <= area.x + area.width
            && y + height <= area.y + area.height;
        Frame {
            x: if has_room { x } else { area.x },
            y: if has_room { y } else { area.y },
            width,
            height,
        }
    }

    fn screen_of(&self, frame: Frame) -> Option<Screen> {
        let (x, y) = (frame.x + frame.width / 2.0, frame.y + frame.height / 2.0);
        let has_middle = |screen: &&Screen| {
            let Frame {
                x: left,
                y: top,
                width,
                height,
            } = screen.bounds;
            (left..left + width).contains(&x) && (top..top + height).contains(&y)
        };
        self.screens.iter().find(has_middle).copied()
    }

    /// A frame in the middle of the main screen, no larger than fits there.
    fn centered(&self, width: f64, height: f64) -> Frame {
        let free = self.main.work_area;
        let (width, height) = self.limited(width.round(), height.round(), free);
        Frame {
            x: (free.x + (free.width - width).max(0.0) / 2.0).round(),
            y: (free.y + (free.height - height).max(0.0) / 2.0).round(),
            width,
            height,
        }
    }

    /// Shrinks a frame that is larger than `area`, and moves it only where it did not fit or its
    /// title bar would be out of reach.
    fn fitted(&self, frame: Frame, area: Frame) -> Frame {
        let (width, height) = self.limited(frame.width, frame.height, area);
        Frame {
            x: if frame.width > area.width {
                area.x
            } else {
                frame.x
            },
            y: if frame.height > area.height {
                area.y
            } else {
                frame.y.max(area.y)
            },
            width,
            height,
        }
    }

    /// A size that fits into `area`, unless that is smaller than the minimum.
    fn limited(&self, width: f64, height: f64, area: Frame) -> (f64, f64) {
        let (min_width, min_height) = self.minimum;
        (
            width.min(area.width).max(min_width),
            height.min(area.height).max(min_height),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(x: f64, y: f64, width: f64, height: f64) -> Frame {
        Frame {
            x,
            y,
            width,
            height,
        }
    }

    /// A screen with a menu bar 25 pixels high and a Dock 75 pixels high.
    fn screen(x: f64, y: f64, width: f64, height: f64) -> Screen {
        Screen {
            bounds: frame(x, y, width, height),
            work_area: frame(x, y + 25.0, width, height - 100.0),
        }
    }

    /// The first screen is the main one.
    fn desktop(screens: &[Screen]) -> Desktop {
        Desktop {
            main: screens[0],
            screens: screens.to_vec(),
            minimum: (640.0, 480.0),
        }
    }

    #[test]
    fn the_first_window_takes_80_percent_of_the_free_screen_and_is_centered_there() {
        let placement = desktop(&[screen(0.0, 0.0, 2000.0, 1100.0)]).first_placement();
        assert_eq!(placement.frame, frame(200.0, 125.0, 1600.0, 800.0));
        assert!(!placement.zoomed && !placement.full_screen);
    }

    fn placed(frame: Frame) -> Placement {
        Placement {
            frame,
            zoomed: false,
            full_screen: false,
        }
    }

    #[test]
    fn a_window_comes_back_as_it_was_on_any_connected_screen() {
        let desktop = desktop(&[
            screen(0.0, 0.0, 2000.0, 1100.0),
            screen(-1600.0, 200.0, 1600.0, 900.0),
            screen(300.0, -1200.0, 1920.0, 1200.0),
        ]);
        for frame in [
            frame(100.0, 150.0, 900.0, 700.0),
            // Left of the main screen and above it.
            frame(-1500.0, 300.0, 900.0, 700.0),
            frame(400.0, -1100.0, 900.0, 700.0),
            // Partly off the screen, or on two of them, because the user put it there.
            frame(1400.0, 600.0, 900.0, 700.0),
            frame(-300.0, 250.0, 900.0, 700.0),
        ] {
            for (zoomed, full_screen) in [(false, false), (true, false), (false, true)] {
                let remembered = Placement {
                    frame,
                    zoomed,
                    full_screen,
                };
                assert_eq!(desktop.restored(remembered), remembered);
            }
        }
    }

    #[test]
    fn a_window_whose_screen_is_missing_is_centered_on_the_main_one() {
        let desktop = desktop(&[
            screen(0.0, 0.0, 2000.0, 1100.0),
            screen(-1600.0, 0.0, 1600.0, 900.0),
        ]);
        let centered = placed(frame(500.0, 125.0, 1000.0, 800.0));
        assert_eq!(
            desktop.restored(placed(frame(2400.0, 200.0, 1000.0, 800.0))),
            centered
        );
        // A corner that reaches onto a connected screen does not count.
        assert_eq!(
            desktop.restored(placed(frame(1900.0, 200.0, 1000.0, 800.0))),
            centered
        );
        // It is still zoomed or in full screen, and larger than the screen it now is on.
        let zoomed = Placement {
            zoomed: true,
            ..placed(frame(2400.0, 200.0, 2560.0, 1300.0))
        };
        let restored = desktop.restored(zoomed);
        assert_eq!(restored.frame, frame(0.0, 25.0, 2000.0, 1000.0));
        assert!(restored.zoomed);
    }

    #[test]
    fn a_window_larger_than_its_screen_shrinks_to_fit() {
        let desktop = desktop(&[screen(0.0, 0.0, 1200.0, 800.0)]);
        // Only in the direction in which it is too large.
        assert_eq!(
            desktop.restored(placed(frame(-100.0, 60.0, 1500.0, 500.0))),
            placed(frame(0.0, 60.0, 1200.0, 500.0))
        );
        assert_eq!(
            desktop.restored(placed(frame(100.0, 60.0, 900.0, 900.0))),
            placed(frame(100.0, 25.0, 900.0, 700.0))
        );
    }

    #[test]
    fn a_title_bar_is_never_above_the_free_screen() {
        let desktop = desktop(&[screen(0.0, 0.0, 2000.0, 1100.0)]);
        // The menu bar was hidden, or there was another screen above this one.
        for y in [0.0, -300.0] {
            assert_eq!(
                desktop.restored(placed(frame(100.0, y, 900.0, 700.0))),
                placed(frame(100.0, 25.0, 900.0, 700.0))
            );
        }
    }

    #[test]
    fn a_window_never_gets_smaller_than_the_minimum() {
        let desktop = desktop(&[screen(0.0, 0.0, 600.0, 500.0)]);
        let smallest = placed(frame(0.0, 25.0, 640.0, 480.0));
        assert_eq!(desktop.first_placement(), smallest);
        for remembered in [
            frame(20.0, 30.0, 1000.0, 800.0),
            // On a screen that is gone.
            frame(5000.0, 30.0, 1000.0, 800.0),
        ] {
            assert_eq!(desktop.restored(placed(remembered)), smallest);
        }
        assert_eq!(
            desktop.restored(placed(frame(20.0, 30.0, 10.0, 10.0))),
            placed(frame(20.0, 30.0, 640.0, 480.0))
        );
    }

    #[test]
    fn screens_are_compared_in_logical_pixels() {
        // A Retina screen of 1728 x 1117, and right of it one with one pixel per point. macOS
        // reports each with its own scale factor, so in pixels they overlap.
        let retina = Screen::from_pixels(
            PhysicalPosition::new(0, 0),
            PhysicalSize::new(3456, 2234),
            PhysicalRect {
                position: PhysicalPosition::new(0, 66),
                size: PhysicalSize::new(3456, 2012),
            },
            2.0,
        );
        let external = Screen::from_pixels(
            PhysicalPosition::new(1728, 0),
            PhysicalSize::new(1920, 1080),
            PhysicalRect {
                position: PhysicalPosition::new(1728, 25),
                size: PhysicalSize::new(1920, 1055),
            },
            1.0,
        );
        let both = desktop(&[retina, external]);
        let first = both.first_placement().frame;
        assert_eq!(first, frame(173.0, 134.0, 1382.0, 805.0));

        let on_external = placed(frame(1800.0, 100.0, 1000.0, 1055.0));
        assert_eq!(both.restored(on_external), on_external);
        let without_external = desktop(&[retina]).restored(on_external);
        assert_eq!(without_external.frame, frame(364.0, 33.0, 1000.0, 1006.0));
    }

    #[test]
    fn a_new_window_is_shifted_so_that_the_one_it_was_opened_from_can_be_seen() {
        let desktop = desktop(&[
            screen(0.0, 0.0, 2000.0, 1100.0),
            screen(-1600.0, 200.0, 1600.0, 900.0),
        ]);
        assert_eq!(
            desktop.beside(frame(100.0, 150.0, 900.0, 700.0)),
            frame(132.0, 182.0, 900.0, 700.0)
        );
        assert_eq!(
            desktop.beside(frame(-1500.0, 250.0, 900.0, 700.0)),
            frame(-1468.0, 282.0, 900.0, 700.0)
        );
    }

    #[test]
    fn a_new_window_that_would_leave_the_screen_starts_at_its_top_left() {
        let desktop = desktop(&[
            screen(0.0, 0.0, 2000.0, 1100.0),
            screen(-1600.0, 200.0, 1600.0, 900.0),
        ]);
        for (opener, x, y) in [
            // At the right edge, at the Dock, and at the right edge of the screen on the left.
            (frame(1080.0, 150.0, 900.0, 700.0), 0.0, 25.0),
            (frame(100.0, 310.0, 900.0, 700.0), 0.0, 25.0),
            (frame(-920.0, 300.0, 900.0, 700.0), -1600.0, 225.0),
            // Partly beyond the left edge already.
            (frame(-1700.0, 300.0, 900.0, 700.0), -1600.0, 225.0),
        ] {
            assert_eq!(desktop.beside(opener), frame(x, y, 900.0, 700.0));
        }
    }

    #[test]
    fn a_new_window_fits_on_the_screen() {
        let desktop = desktop(&[screen(0.0, 0.0, 1200.0, 800.0)]);
        assert_eq!(
            desktop.beside(frame(-50.0, 30.0, 1300.0, 750.0)),
            frame(0.0, 25.0, 1200.0, 700.0)
        );
        // Opened from a window that is off the screen.
        assert_eq!(
            desktop.beside(frame(100.0, 700.0, 900.0, 600.0)),
            frame(0.0, 25.0, 900.0, 600.0)
        );
    }
}
