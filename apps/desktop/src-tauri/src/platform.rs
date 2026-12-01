//! Platform queries for the auto-lock loop. Sleep is detected in `lib.rs` from the wall-clock
//! jump (Instant does not advance during sleep on macOS), so this only covers the screen lock.

/// True while the user session is showing the lock screen.
#[cfg(target_os = "macos")]
pub fn screen_locked() -> bool {
    use std::ffi::{CString, c_char, c_void};

    #[link(name = "CoreGraphics", kind = "framework")]
    unsafe extern "C" {
        fn CGSessionCopyCurrentDictionary() -> *const c_void;
    }
    #[link(name = "CoreFoundation", kind = "framework")]
    unsafe extern "C" {
        fn CFRelease(cf: *const c_void);
        fn CFDictionaryContainsKey(dict: *const c_void, key: *const c_void) -> bool;
        fn CFStringCreateWithCString(
            alloc: *const c_void,
            s: *const c_char,
            encoding: u32,
        ) -> *const c_void;
    }
    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;

    let Ok(key_name) = CString::new("CGSSessionScreenIsLocked") else {
        return false;
    };
    // SAFETY: every CF object we obtain is released exactly once; the key string is created
    // from a valid NUL-terminated C string.
    unsafe {
        let dict = CGSessionCopyCurrentDictionary();
        if dict.is_null() {
            return false;
        }
        let key = CFStringCreateWithCString(
            std::ptr::null(),
            key_name.as_ptr(),
            K_CF_STRING_ENCODING_UTF8,
        );
        let locked = !key.is_null() && CFDictionaryContainsKey(dict, key);
        if !key.is_null() {
            CFRelease(key);
        }
        CFRelease(dict);
        locked
    }
}

/// Windows: the input desktop cannot be opened while the workstation is locked.
#[cfg(windows)]
pub fn screen_locked() -> bool {
    use windows_sys::Win32::System::StationsAndDesktops::{
        CloseDesktop, DESKTOP_SWITCHDESKTOP, OpenInputDesktop,
    };
    // SAFETY: the handle is closed again immediately when it was opened.
    unsafe {
        let desktop = OpenInputDesktop(0, 0, DESKTOP_SWITCHDESKTOP);
        if desktop.is_null() {
            return true;
        }
        CloseDesktop(desktop);
        false
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
pub fn screen_locked() -> bool {
    false
}
