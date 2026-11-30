//! Where the desktop app listens for the browser extension's native-messaging host.
//! Shared by the desktop app (server) and `pass100-native-host` (client).

/// Reverse-DNS app identifier; also the app-data folder name.
pub const APP_ID: &str = "com.pass100.desktop";
/// Native-messaging host name registered with browsers.
pub const NATIVE_HOST_NAME: &str = "com.pass100.native";

pub enum IpcName {
    /// Unix domain socket file (macOS / Linux), inside a 0700 app-data folder.
    Path(std::path::PathBuf),
    /// Windows named pipe name (without the `\\.\pipe\` prefix).
    Pipe(String),
}

pub fn ipc_name() -> IpcName {
    if cfg!(windows) {
        let user = std::env::var("USERNAME").unwrap_or_else(|_| "user".into());
        IpcName::Pipe(format!("pass100-ipc-{user}"))
    } else {
        let home = std::env::var_os("HOME").map(std::path::PathBuf::from).unwrap_or_default();
        let dir = if cfg!(target_os = "macos") {
            home.join("Library/Application Support").join(APP_ID)
        } else {
            std::env::var_os("XDG_DATA_HOME").map(std::path::PathBuf::from).unwrap_or(home.join(".local/share")).join(APP_ID)
        };
        IpcName::Path(dir.join("ipc.sock"))
    }
}
