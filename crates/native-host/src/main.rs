//! Native-messaging host started by the browser for the 100pass extension.
//! It only relays messages between the browser (stdin/stdout, length-prefixed JSON)
//! and the running desktop app (local socket, newline-delimited JSON). It holds no secrets.

use std::io::{self, BufRead, BufReader, Read, Write};

use interprocess::local_socket::{GenericFilePath, GenericNamespaced, Stream, prelude::*};
use serde_json::{Value, json};
use vault_core::ipc::{IpcName, ipc_name};

const MAX_MESSAGE: usize = 1024 * 1024;

fn read_message(input: &mut impl Read) -> io::Result<Option<Value>> {
    let mut len = [0u8; 4];
    match input.read_exact(&mut len) {
        Ok(()) => {}
        Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return Ok(None),
        Err(e) => return Err(e),
    }
    let len = u32::from_ne_bytes(len) as usize;
    if len > MAX_MESSAGE {
        return Err(io::Error::new(io::ErrorKind::InvalidData, "message too large"));
    }
    let mut buf = vec![0u8; len];
    input.read_exact(&mut buf)?;
    serde_json::from_slice(&buf).map(Some).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

fn write_message(out: &mut impl Write, v: &Value) -> io::Result<()> {
    let bytes = serde_json::to_vec(v)?;
    out.write_all(&(bytes.len() as u32).to_ne_bytes())?;
    out.write_all(&bytes)?;
    out.flush()
}

fn connect() -> io::Result<BufReader<Stream>> {
    let stream = match ipc_name() {
        IpcName::Path(p) => Stream::connect(p.to_fs_name::<GenericFilePath>()?)?,
        IpcName::Pipe(n) => Stream::connect(n.to_ns_name::<GenericNamespaced>()?)?,
    };
    Ok(BufReader::new(stream))
}

/// Ask the OS to start the desktop app (it then shows its unlock window).
fn launch_app() {
    #[cfg(target_os = "macos")]
    let _ = std::process::Command::new("open").args(["-b", vault_core::ipc::APP_ID]).spawn();
    #[cfg(windows)]
    if let Some(dir) = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())) {
        let _ = std::process::Command::new(dir.join("100pass.exe")).spawn();
    }
}

fn main() -> io::Result<()> {
    // Chrome passes the caller's origin, e.g. "chrome-extension://<id>/". The desktop app checks it.
    let origin = std::env::args().nth(1).unwrap_or_default();
    let mut stdin = io::stdin().lock();
    let mut stdout = io::stdout().lock();
    let mut conn: Option<BufReader<Stream>> = None;

    while let Some(mut msg) = read_message(&mut stdin)? {
        let id = msg.get("rid").cloned().unwrap_or(Value::Null);
        if let Some(obj) = msg.as_object_mut() {
            obj.insert("origin".into(), json!(origin));
        }
        let reply = (|| -> io::Result<Value> {
            if conn.is_none() {
                conn = Some(connect()?);
            }
            let c = conn.as_mut().unwrap();
            let mut line = serde_json::to_string(&msg)?;
            line.push('\n');
            c.get_mut().write_all(line.as_bytes())?;
            let mut resp = String::new();
            if c.read_line(&mut resp)? == 0 {
                return Err(io::Error::new(io::ErrorKind::BrokenPipe, "app closed"));
            }
            serde_json::from_str(&resp).map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
        })();
        let reply = match reply {
            Ok(v) => v,
            Err(_) => {
                conn = None;
                if msg.get("cmd").and_then(Value::as_str) == Some("show") {
                    launch_app();
                }
                json!({"rid": id, "ok": false, "error": "app_not_running"})
            }
        };
        write_message(&mut stdout, &reply)?;
    }
    Ok(())
}
