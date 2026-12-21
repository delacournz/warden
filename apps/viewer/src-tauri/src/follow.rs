//! Keeps a docked Tools window glued to its device window while the device window moves, natively
//! and in the same frame, instead of chasing `Moved` events through the event loop (which lags a
//! drag). macOS makes it an AppKit child window: the window server moves children with their
//! parent. Windows moves it by the parent's delta from the parent's own `WM_WINDOWPOSCHANGED`.
//! Detached, the Tools window moves on its own (torn off). Best effort: a failure only means the
//! panel follows through `tools.rs`'s `Moved` handling instead.

use tauri::WebviewWindow;

#[cfg(target_os = "macos")]
mod imp {
    use objc2::msg_send;
    use objc2::runtime::AnyObject;

    /// `NSWindowAbove`.
    const ABOVE: isize = 1;

    pub fn native(window: &tauri::WebviewWindow) -> Option<usize> {
        window.ns_window().ok().map(|p| p as usize)
    }

    pub fn attach(parent: usize, child: usize) {
        let (parent, child) = (parent as *mut AnyObject, child as *mut AnyObject);
        // SAFETY: two live NSWindows, called on the main thread.
        unsafe {
            let _: () = msg_send![parent, addChildWindow: child, ordered: ABOVE];
        }
    }

    /// AppKit drops a closed child from its parent itself.
    pub fn forget(_parent: usize) {}

    pub fn detach(parent: usize, child: usize) {
        let (parent, child) = (parent as *mut AnyObject, child as *mut AnyObject);
        // SAFETY: as above; removing a window that is not a child is a no-op.
        unsafe {
            let _: () = msg_send![parent, removeChildWindow: child];
        }
    }
}

#[cfg(windows)]
mod imp {
    use std::collections::HashMap;
    use std::sync::{Mutex, MutexGuard};
    use windows::Win32::Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM};
    use windows::Win32::UI::Shell::{DefSubclassProc, SetWindowSubclass};
    use windows::Win32::UI::WindowsAndMessaging::{
        GetWindowRect, SetWindowPos, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOOWNERZORDER, SWP_NOSIZE,
        SWP_NOZORDER, WINDOWPOS, WM_NCDESTROY, WM_WINDOWPOSCHANGED,
    };

    const SUBCLASS_ID: usize = 0x5744_4e46; // "WDNF"

    struct Follower {
        child: usize,
        /// The parent's top-left (physical px) the child was last placed against.
        last: (i32, i32),
    }

    /// Parent HWND → its docked Tools window.
    static FOLLOWERS: Mutex<Option<HashMap<usize, Follower>>> = Mutex::new(None);

    fn followers() -> MutexGuard<'static, Option<HashMap<usize, Follower>>> {
        FOLLOWERS.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn native(window: &tauri::WebviewWindow) -> Option<usize> {
        window.hwnd().ok().map(|h| h.0 as usize)
    }

    /// The parent moved to `at`: move its follower by the same delta.
    fn follow(parent: usize, at: (i32, i32)) {
        let moved = followers().as_mut().and_then(|map| {
            let f = map.get_mut(&parent)?;
            let delta = (at.0 - f.last.0, at.1 - f.last.1);
            f.last = at;
            (delta != (0, 0)).then_some((f.child, delta))
        });
        let Some((child, (dx, dy))) = moved else {
            return;
        };
        let child = HWND(child as *mut _);
        let mut rect = RECT::default();
        // SAFETY: `tools.rs` forgets a follower before and after its window is destroyed; a handle
        // that no longer answers is dropped here rather than moved.
        unsafe {
            if GetWindowRect(child, &mut rect).is_err() {
                forget(parent);
                return;
            }
            let flags = SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER;
            let _ = SetWindowPos(child, None, rect.left + dx, rect.top + dy, 0, 0, flags);
        }
    }

    pub fn forget(parent: usize) {
        if let Some(map) = followers().as_mut() {
            map.remove(&parent);
        }
    }

    unsafe extern "system" fn proc(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if msg == WM_NCDESTROY {
            forget(hwnd.0 as usize);
        } else if msg == WM_WINDOWPOSCHANGED && lparam.0 != 0 {
            let pos = &*(lparam.0 as *const WINDOWPOS);
            if !pos.flags.contains(SWP_NOMOVE) {
                follow(hwnd.0 as usize, (pos.x, pos.y));
            }
        }
        DefSubclassProc(hwnd, msg, wparam, lparam)
    }

    pub fn attach(parent: usize, child: usize) {
        let mut rect = RECT::default();
        // SAFETY: live HWNDs owned by this thread; the subclass stays with the parent window.
        unsafe {
            let _ = GetWindowRect(HWND(parent as *mut _), &mut rect);
            followers().get_or_insert_with(HashMap::new).insert(
                parent,
                Follower {
                    child,
                    last: (rect.left, rect.top),
                },
            );
            let _ = SetWindowSubclass(HWND(parent as *mut _), Some(proc), SUBCLASS_ID, 0);
        }
    }

    pub fn detach(parent: usize, _child: usize) {
        forget(parent);
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    pub fn native(_window: &tauri::WebviewWindow) -> Option<usize> {
        None
    }
    pub fn attach(_parent: usize, _child: usize) {}
    pub fn detach(_parent: usize, _child: usize) {}
    pub fn forget(_parent: usize) {}
}

/// Glue `child` to `parent` (`true`) or let it go (`false`), on the main thread.
pub fn set(parent: &WebviewWindow, child: &WebviewWindow, attached: bool) {
    let (Some(p), Some(c)) = (imp::native(parent), imp::native(child)) else {
        return;
    };
    let run = move || {
        if attached {
            imp::attach(p, c);
        } else {
            imp::detach(p, c);
        }
    };
    if let Err(e) = parent.run_on_main_thread(run) {
        log::warn!(
            "tools: could not {} the panel: {e}",
            if attached { "attach" } else { "detach" }
        );
    }
}

/// Drop whatever `parent` was gluing (its panel is closing or gone), on the main thread.
pub fn forget(parent: &WebviewWindow) {
    let Some(p) = imp::native(parent) else {
        return;
    };
    if let Err(e) = parent.run_on_main_thread(move || imp::forget(p)) {
        log::warn!("tools: could not forget the panel: {e}");
    }
}
