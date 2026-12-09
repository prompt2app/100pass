//! Touch ID (macOS) / Windows Hello (Windows) as the gate for unlocking with the master key kept
//! in memory (see docs/design/13-指纹解锁.md). Nothing is stored with the system.

/// Why a check did not pass. `Cancelled` is the user's own choice and is not shown as an error.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum VerifyError {
    Cancelled,
    Failed,
    Unavailable,
    /// A system API error (Windows only; LocalAuthentication reports through `Failed`).
    #[cfg_attr(not(windows), allow(dead_code))]
    Other(String),
}

/// LocalAuthentication error codes (LAError) to an outcome.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn map_la_error(code: isize) -> VerifyError {
    match code {
        -2 | -3 | -4 | -9 => VerifyError::Cancelled,
        -7..=-5 => VerifyError::Unavailable,
        _ => VerifyError::Failed,
    }
}

/// UserConsentVerificationResult to an outcome.
#[cfg_attr(not(windows), allow(dead_code))]
fn map_hello(result: i32) -> Result<(), VerifyError> {
    match result {
        0 => Ok(()),
        6 => Err(VerifyError::Cancelled),
        1..=3 => Err(VerifyError::Unavailable),
        _ => Err(VerifyError::Failed),
    }
}

static CAPABLE: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

/// The last known answer of [`available`]. Locks and `status` read this instead of asking the
/// system: on Windows the system check waits on an async call, which must not run on the UI
/// thread or while the app state is locked, and a brief "busy" answer must not drop the key.
pub fn capable() -> bool {
    CAPABLE.load(std::sync::atomic::Ordering::Relaxed)
}

fn store_capable(v: bool) {
    CAPABLE.store(v, std::sync::atomic::Ordering::Relaxed);
}

/// Re-checks [`available`] on its own thread and updates [`capable`].
pub fn refresh_capable() {
    std::thread::spawn(|| store_capable(available()));
}

/// Is the set of enrolled fingerprints the same as when the master password was last entered?
/// macOS: compares LocalAuthentication's domain state, so a finger added later (by someone who
/// knows the Mac login password but not the master password) cannot open the vault.
/// Windows Hello has no such marker; it always passes there.
pub fn enrollment_unchanged(at_password_unlock: Option<&[u8]>, now: Option<&[u8]>) -> bool {
    if cfg!(target_os = "macos") {
        matches!((at_password_unlock, now), (Some(a), Some(b)) if a == b)
    } else {
        true
    }
}

/// "touch_id", "windows_hello", or "" where there is none; the UI picks its wording from it.
pub fn kind() -> &'static str {
    if cfg!(target_os = "macos") {
        "touch_id"
    } else if cfg!(windows) {
        "windows_hello"
    } else {
        ""
    }
}

#[cfg(target_os = "macos")]
mod imp {
    use super::{map_la_error, VerifyError};
    use objc2::runtime::Bool;
    use objc2_foundation::{NSError, NSString};
    use objc2_local_authentication::{LAContext, LAPolicy};

    const POLICY: LAPolicy = LAPolicy::DeviceOwnerAuthenticationWithBiometrics;

    pub fn available() -> bool {
        // SAFETY: a fresh context, used on this thread only.
        unsafe { LAContext::new().canEvaluatePolicy_error(POLICY).is_ok() }
    }

    /// The enrolled-fingerprints marker of a context that has evaluated (or checked) the policy.
    #[allow(deprecated)] // domainState needs macOS 15; this one works on every supported macOS.
    fn domain_of(ctx: &LAContext) -> Option<Vec<u8>> {
        // SAFETY: plain property read on a live context.
        unsafe { ctx.evaluatedPolicyDomainState() }.map(|d| d.to_vec())
    }

    pub fn domain_state() -> Option<Vec<u8>> {
        // SAFETY: a fresh context, used on this thread only.
        unsafe {
            let ctx = LAContext::new();
            ctx.canEvaluatePolicy_error(POLICY).ok()?;
            domain_of(&ctx)
        }
    }

    pub fn verify(reason: &str, _window: Option<isize>) -> Result<Option<Vec<u8>>, VerifyError> {
        let (tx, rx) = std::sync::mpsc::channel();
        let reply = block2::RcBlock::new(move |ok: Bool, err: *mut NSError| {
            let r = if ok.as_bool() {
                Ok(())
            } else if err.is_null() {
                Err(VerifyError::Failed)
            } else {
                // SAFETY: LocalAuthentication passes a valid NSError when it fails.
                Err(map_la_error(unsafe { (*err).code() }))
            };
            let _ = tx.send(r);
        });
        // SAFETY: the context lives until the reply arrives (we wait on `rx` below).
        unsafe {
            let ctx = LAContext::new();
            // Fingerprint only: no "Enter Password" button falling back to the Mac login password.
            ctx.setLocalizedFallbackTitle(Some(&NSString::from_str("")));
            ctx.evaluatePolicy_localizedReason_reply(POLICY, &NSString::from_str(reason), &reply);
            let r = rx.recv().unwrap_or(Err(VerifyError::Failed));
            let domain = domain_of(&ctx);
            drop(ctx);
            r.map(|()| domain)
        }
    }
}

#[cfg(windows)]
mod imp {
    use super::{map_hello, VerifyError};
    use windows::Security::Credentials::UI::{
        UserConsentVerificationResult, UserConsentVerifier, UserConsentVerifierAvailability,
    };
    use windows::Win32::Foundation::HWND;
    use windows::Win32::System::WinRT::IUserConsentVerifierInterop;
    use windows::core::HSTRING;
    use windows_future::IAsyncOperation;

    pub fn available() -> bool {
        UserConsentVerifier::CheckAvailabilityAsync()
            .and_then(|op| op.join())
            .is_ok_and(|a| a == UserConsentVerifierAvailability::Available)
    }

    pub fn domain_state() -> Option<Vec<u8>> {
        None
    }

    pub fn verify(reason: &str, window: Option<isize>) -> Result<Option<Vec<u8>>, VerifyError> {
        let other = |e: windows::core::Error| VerifyError::Other(e.message());
        let result = match window {
            // Tied to our window, so the Hello prompt comes up in front of it.
            Some(hwnd) => {
                let interop = windows::core::factory::<UserConsentVerifier, IUserConsentVerifierInterop>().map_err(other)?;
                // SAFETY: `hwnd` is the app's own live main window.
                let op: IAsyncOperation<UserConsentVerificationResult> =
                    unsafe { interop.RequestVerificationForWindowAsync(HWND(hwnd as *mut _), &HSTRING::from(reason)) }.map_err(other)?;
                op.join().map_err(other)?
            }
            None => UserConsentVerifier::RequestVerificationAsync(&HSTRING::from(reason))
                .and_then(|op| op.join())
                .map_err(other)?,
        };
        map_hello(result.0).map(|()| None)
    }
}

#[cfg(not(any(target_os = "macos", windows)))]
mod imp {
    use super::VerifyError;
    pub fn available() -> bool {
        false
    }
    pub fn domain_state() -> Option<Vec<u8>> {
        None
    }
    pub fn verify(_reason: &str, _window: Option<isize>) -> Result<Option<Vec<u8>>, VerifyError> {
        Err(VerifyError::Unavailable)
    }
}

/// True when this computer can verify the user with a fingerprint (macOS) or Windows Hello.
pub fn available() -> bool {
    imp::available()
}

/// The enrolled-fingerprints marker now (macOS), to compare against later; None elsewhere.
pub fn domain_state() -> Option<Vec<u8>> {
    imp::domain_state()
}

/// Asks the system to verify the user; blocks until they are done. Call it off the main thread
/// and without holding the app state lock. `window`: the main window's HWND (Windows only).
/// On success returns the enrolled-fingerprints marker seen by this check (macOS).
pub fn verify(reason: &str, window: Option<isize>) -> Result<Option<Vec<u8>>, VerifyError> {
    imp::verify(reason, window)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn capable_is_the_last_stored_answer() {
        store_capable(true);
        assert!(capable());
        store_capable(false);
        assert!(!capable());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn new_fingerprint_set_is_not_trusted_on_macos() {
        assert!(enrollment_unchanged(Some(b"abc"), Some(b"abc")));
        assert!(!enrollment_unchanged(Some(b"abc"), Some(b"abd")), "a finger was added or removed");
        assert!(!enrollment_unchanged(None, Some(b"abc")), "no baseline from the password unlock");
        assert!(!enrollment_unchanged(Some(b"abc"), None));
    }

    #[test]
    fn la_error_codes_map_to_outcomes() {
        // LAError: userCancel -2, userFallback -3, systemCancel -4, appCancel -9.
        for code in [-2, -3, -4, -9] {
            assert_eq!(map_la_error(code), VerifyError::Cancelled, "code {code}");
        }
        // passcodeNotSet -5, biometryNotAvailable -6, biometryNotEnrolled -7.
        for code in [-5, -6, -7] {
            assert_eq!(map_la_error(code), VerifyError::Unavailable, "code {code}");
        }
        // authenticationFailed -1, biometryLockout -8.
        assert_eq!(map_la_error(-1), VerifyError::Failed);
        assert_eq!(map_la_error(-8), VerifyError::Failed);
    }

    #[test]
    fn hello_results_map_to_outcomes() {
        // UserConsentVerificationResult: Verified 0, DeviceNotPresent 1, NotConfiguredForUser 2,
        // DisabledByPolicy 3, DeviceBusy 4, RetriesExhausted 5, Canceled 6.
        assert_eq!(map_hello(0), Ok(()));
        assert_eq!(map_hello(6), Err(VerifyError::Cancelled));
        for r in [1, 2, 3] {
            assert_eq!(map_hello(r), Err(VerifyError::Unavailable), "result {r}");
        }
        assert_eq!(map_hello(4), Err(VerifyError::Failed));
        assert_eq!(map_hello(5), Err(VerifyError::Failed));
    }
}
