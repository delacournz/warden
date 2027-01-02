//! The surface the picture is drawn on: a GTK drawing area *under* the webview, in the same window. The page leaves
//! a see-through hole where the screen is, so its own overlays (touches, prompts, menus) still land on the picture
//! and it keeps every pointer and key event.
//!
//! GTK is single-threaded: everything here runs on the main thread.

use super::screen::Screen;
use gtk::cairo;
use gtk::glib;
use gtk::prelude::*;
use std::cell::RefCell;
use std::collections::HashMap;
use std::f64::consts::FRAC_PI_2;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Weak};

/// Redraws with no new frame before the surface rests (an idle device sends about one frame a second).
const REST_AFTER: u32 = 30;

thread_local! {
    static AREAS: RefCell<HashMap<String, (gtk::DrawingArea, Weak<Screen>)>> = RefCell::default();
}

/// Put a drawing area under `window`'s webview, showing `screen`.
pub fn attach(window: &tauri::WebviewWindow, screen: &Arc<Screen>) -> Result<(), String> {
    let column = window.default_vbox().map_err(|e| e.to_string())?;
    let webview = column
        .children()
        .into_iter()
        .next_back()
        .ok_or("the window has no webview")?;
    let area = gtk::DrawingArea::new();
    let weak = Arc::downgrade(screen);
    area.connect_draw(move |_, cr| {
        if let Some(screen) = weak.upgrade() {
            if let Err(e) = draw(&screen, cr) {
                log::warn!("native view: draw: {e}");
            }
        }
        glib::Propagation::Proceed
    });
    let label = window.label().to_owned();
    area.connect_destroy(move |_| {
        AREAS.with(|a| a.borrow_mut().remove(&label));
    });

    column.remove(&webview);
    let stack = gtk::Overlay::new();
    stack.add(&area);
    stack.add_overlay(&webview);
    column.pack_start(&stack, true, true, 0);
    stack.show_all();
    webview.grab_focus();
    AREAS.with(|a| {
        a.borrow_mut()
            .insert(window.label().to_owned(), (area, Arc::downgrade(screen)))
    });
    Ok(())
}

/// Redraw `label`'s picture on the monitor's clock until no frames come. Any thread.
pub fn wake(label: &str) {
    let label = label.to_owned();
    glib::MainContext::default().invoke(move || {
        AREAS.with(|areas| {
            if let Some((area, screen)) = areas.borrow().get(&label) {
                tick(area, screen.clone());
            }
        });
    });
}

fn tick(area: &gtk::DrawingArea, screen: Weak<Screen>) {
    let still = std::cell::Cell::new(0);
    area.add_tick_callback(move |area, _| {
        let Some(screen) = screen.upgrade() else {
            return glib::ControlFlow::Break;
        };
        if screen.advance() {
            still.set(0);
            // all of it: asked for a part, WebKitGTK paints the page clipped to that part upside down
            area.queue_draw();
            return glib::ControlFlow::Continue;
        }
        still.set(still.get() + 1);
        if still.get() < REST_AFTER {
            return glib::ControlFlow::Continue;
        }
        screen.ticking.store(false, Ordering::Release);
        // a frame that came in between saw the surface still awake: nobody else will show it
        if screen.has_waiting() && !screen.ticking.swap(true, Ordering::AcqRel) {
            still.set(0);
            return glib::ControlFlow::Continue;
        }
        glib::ControlFlow::Break
    });
}

/// The page moved the hole: show the picture there now, not at the next frame. Main thread.
pub fn moved(label: &str) {
    AREAS.with(|areas| {
        if let Some((area, _)) = areas.borrow().get(label) {
            area.queue_draw();
        }
    });
}

fn draw(screen: &Screen, cr: &cairo::Context) -> Result<(), cairo::Error> {
    let (Some(place), Some(frame)) = (screen.place(), screen.current()) else {
        return Ok(());
    };
    let fit = place.fit((frame.width, frame.height));
    // SAFETY: cairo only reads the pixels, `frame` outlives the surface, and `finish` ends its use of them.
    let image = unsafe {
        cairo::ImageSurface::create_for_data_unsafe(
            frame.data.as_ptr().cast_mut(),
            cairo::Format::Rgb24,
            frame.width as i32,
            frame.height as i32,
            (frame.width * 4) as i32,
        )
    }?;
    let painted = (|| {
        cr.save()?;
        cr.rectangle(place.x, place.y, place.width, place.height);
        cr.clip();
        cr.translate(fit.centre.0, fit.centre.1);
        if place.turned {
            cr.rotate(-FRAC_PI_2);
        }
        cr.scale(fit.scale, fit.scale);
        cr.translate(-(frame.width as f64) / 2.0, -(frame.height as f64) / 2.0);
        cr.set_source_surface(&image, 0.0, 0.0)?;
        // cairo's default shrinks with a filter that costs 90 ms on a full-size frame
        cr.source().set_filter(cairo::Filter::Bilinear);
        cr.paint()?;
        // the context keeps the pattern, and with it the pixels, until its source changes
        cr.set_source_rgb(0.0, 0.0, 0.0);
        cr.restore()
    })();
    image.finish();
    painted
}
