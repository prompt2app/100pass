//! Touch ID (macOS) / Windows Hello (Windows) as the gate for unlocking with the master key kept
//! in memory (see docs/design/13-指纹解锁.md). Nothing is stored with the system.

/// True when this computer can verify the user with a fingerprint (macOS) or Windows Hello.
pub fn available() -> bool {
    false
}
