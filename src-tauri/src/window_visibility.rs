// Windows can retain desktop coordinates from a disconnected display (including RDP).
// Check only on activation, never during dragging, and leave all visible placements alone.
use tauri::{PhysicalPosition, PhysicalSize};

type Area = (PhysicalPosition<i32>, PhysicalSize<u32>);

fn recovery_position((position, size): Area, work_areas: &[Area]) -> Option<PhysicalPosition<i32>> {
    if size.width == 0 || size.height == 0 {
        return None;
    }
    let mut fallback = None;
    for &(origin, area) in work_areas {
        if area.width == 0 || area.height == 0 {
            continue;
        }
        let x = i64::from(position.x) - i64::from(origin.x);
        let y = i64::from(position.y) - i64::from(origin.y);
        // The title bar needs a usable strip to drag the window back.
        let width = (x + i64::from(size.width)).min(area.width.into()) - x.max(0);
        let height = (y + 32).min(area.height.into()) - y.max(0);
        if width >= 64 && height >= 12 {
            return None;
        }
        fallback.get_or_insert(PhysicalPosition::new(
            origin
                .x
                .saturating_add((area.width.saturating_sub(size.width) / 2) as i32),
            origin
                .y
                .saturating_add((area.height.saturating_sub(size.height) / 2) as i32),
        ));
    }
    fallback
}

pub(super) fn restore(window: &tauri::Window) -> tauri::Result<()> {
    if window.label() != "main"
        || window.is_minimized()?
        || window.is_maximized()?
        || window.is_fullscreen()?
    {
        return Ok(());
    }
    let window_area = (window.outer_position()?, window.outer_size()?);
    let monitors = window.available_monitors()?;
    let areas: Vec<_> = monitors
        .iter()
        .map(|m| (m.work_area().position, m.work_area().size))
        .collect();
    if let Some(position) = recovery_position(window_area, &areas) {
        window.set_position(position)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn area(x: i32, y: i32, w: u32, h: u32) -> Area {
        (PhysicalPosition::new(x, y), PhysicalSize::new(w, h))
    }

    #[test]
    fn keeps_window_on_either_display_including_negative_coordinates() {
        let screens = [area(0, 0, 1920, 1040), area(-2560, -400, 2560, 1440)];
        for origin in [(-2450, -360), (-600, 25), (1800, 0), (0, -8)] {
            assert_eq!(
                recovery_position(area(origin.0, origin.1, 1360, 860), &screens),
                None
            );
        }
    }

    #[test]
    fn only_returns_window_when_header_is_unreachable() {
        let screen = [area(0, 40, 1920, 1040)];
        for origin in [(-2100, 100), (1921, 200), (0, -200), (0, 1500)] {
            assert_eq!(
                recovery_position(area(origin.0, origin.1, 1360, 860), &screen),
                Some(PhysicalPosition::new(280, 130))
            );
        }
        assert_eq!(
            recovery_position(area(2000, 0, 2560, 1440), &screen),
            Some(PhysicalPosition::new(0, 40))
        );
    }

    #[test]
    fn ignores_incomplete_display_data() {
        let window = area(2200, 100, 900, 600);
        assert_eq!(recovery_position(window, &[]), None);
        assert_eq!(recovery_position(window, &[area(0, 0, 0, 0)]), None);
        assert_eq!(recovery_position(area(0, 0, 0, 0), &[window]), None);
    }
}
