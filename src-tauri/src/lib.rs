use std::collections::HashMap;
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use tokio::io::{AsyncSeekExt, AsyncWriteExt};

struct TaskHandle {
    abort: tokio::task::AbortHandle,
    received: Arc<AtomicU64>,
    done: Arc<AtomicBool>,
    error: Arc<Mutex<Option<String>>>,
}

static TASKS: LazyLock<Mutex<HashMap<String, TaskHandle>>> = LazyLock::new(|| Mutex::new(HashMap::new()));

const BRIDGE_ADDR: &str = "127.0.0.1:8910";

#[derive(serde::Serialize, serde::Deserialize, Clone)]
struct PendingItem {
    url: String,
    #[serde(default)]
    filename: Option<String>,
}

static PENDING: LazyLock<Mutex<Vec<PendingItem>>> = LazyLock::new(|| Mutex::new(Vec::new()));

#[derive(serde::Serialize)]
struct ProbeResult {
    size: Option<u64>,
    range_ok: bool,
    filename: Option<String>,
}

fn hex_val(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            if let (Some(h), Some(l)) = (hex_val(bytes[i + 1]), hex_val(bytes[i + 2])) {
                out.push((h << 4) | l);
                i += 3;
                continue;
            }
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).to_string()
}

// Pull a file name out of a Content-Disposition header (filename* or filename).
fn filename_from_disposition(header: &str) -> Option<String> {
    let lower = header.to_ascii_lowercase();
    if let Some(pos) = lower.find("filename*=") {
        let rest = header[pos + 10..].trim_start();
        let val = rest.split(';').next().unwrap_or("").trim().trim_matches('"');
        let mut parts = val.splitn(3, '\'');
        let _charset = parts.next();
        let _lang = parts.next();
        if let Some(enc) = parts.next() {
            let decoded = percent_decode(enc).trim().to_string();
            if !decoded.is_empty() {
                return Some(decoded);
            }
        }
    }
    if let Some(pos) = lower.find("filename=") {
        let rest = header[pos + 9..].trim_start();
        if let Some(inner) = rest.strip_prefix('"') {
            let mut out = String::new();
            let mut chars = inner.chars();
            while let Some(c) = chars.next() {
                if c == '\\' {
                    if let Some(n) = chars.next() {
                        out.push(n);
                    }
                } else if c == '"' {
                    break;
                } else {
                    out.push(c);
                }
            }
            if !out.trim().is_empty() {
                return Some(out);
            }
        } else {
            let val = rest.split(';').next().unwrap_or("").trim();
            if !val.is_empty() {
                return Some(val.to_string());
            }
        }
    }
    None
}

#[derive(serde::Serialize)]
struct TaskProgress {
    received: u64,
    done: bool,
    error: Option<String>,
}

#[tauri::command]
async fn dm_probe(url: String) -> ProbeResult {
    let client = reqwest::Client::new();
    match client
        .get(&url)
        .header("Range", "bytes=0-0")
        .send()
        .await
    {
        Ok(resp) => {
            let filename = resp
                .headers()
                .get(reqwest::header::CONTENT_DISPOSITION)
                .and_then(|h| h.to_str().ok())
                .and_then(filename_from_disposition);
            if resp.status() == 206 {
                if let Some(header) = resp.headers().get("content-range") {
                    if let Ok(value) = header.to_str() {
                        if let Some(total) = value.rsplit('/').next() {
                            if let Ok(size) = total.trim().parse::<u64>() {
                                return ProbeResult { size: Some(size), range_ok: true, filename };
                            }
                        }
                    }
                }
            } else if resp.status() == 200 {
                if let Some(header) = resp.headers().get("content-length") {
                    if let Ok(value) = header.to_str() {
                        if let Ok(size) = value.trim().parse::<u64>() {
                            return ProbeResult { size: Some(size), range_ok: false, filename };
                        }
                    }
                }
            }
            ProbeResult { size: None, range_ok: false, filename }
        }
        Err(_) => ProbeResult { size: None, range_ok: false, filename: None },
    }
}

#[tauri::command(rename_all = "snake_case")]
async fn dm_start_task(
    url: String,
    start: u64,
    end: u64,
    file_path: String,
    speed_limit: u64,
) -> String {
    let task_id = format!("{}-{}-{}", start, end, rand_suffix());
    let received = Arc::new(AtomicU64::new(0));
    let done = Arc::new(AtomicBool::new(false));
    let error: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));

    let received_bg = received.clone();
    let done_bg = done.clone();
    let error_bg = error.clone();
    let log_id = task_id.clone();

    let fut = async move {
        let fail = |msg: String| {
            eprintln!("dm task {}: {}", log_id, msg);
            if let Ok(mut slot) = error_bg.lock() {
                *slot = Some(msg);
            }
        };

        let client = reqwest::Client::new();
        let mut resp = match client
            .get(&url)
            .header("Range", format!("bytes={}-{}", start, end.saturating_sub(1)))
            .send()
            .await
        {
            Ok(resp) => resp,
            Err(e) => {
                fail(format!("request failed: {}", e));
                done_bg.store(true, Ordering::Relaxed);
                return;
            }
        };
        if resp.status() != 206 {
            fail("server does not support ranges".to_string());
            done_bg.store(true, Ordering::Relaxed);
            return;
        }
        let mut file = match tokio::fs::OpenOptions::new()
            .create(true)
            .read(true)
            .write(true)
            .open(&file_path)
            .await
        {
            Ok(file) => file,
            Err(e) => {
                fail(format!("open file failed: {}", e));
                done_bg.store(true, Ordering::Relaxed);
                return;
            }
        };
        if let Err(e) = file.seek(std::io::SeekFrom::Start(start)).await {
            fail(format!("seek failed: {}", e));
            done_bg.store(true, Ordering::Relaxed);
            return;
        }
        let start_time = std::time::Instant::now();
        let mut written: u64 = 0;
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    let n = chunk.len() as u64;
                    if speed_limit > 0 {
                        let target = start_time
                            + std::time::Duration::from_secs_f64((written + n) as f64 / (speed_limit as f64));
                        let now = std::time::Instant::now();
                        if target > now {
                            tokio::time::sleep(target - now).await;
                        }
                    }
                    if let Err(e) = file.write_all(&chunk).await {
                        fail(format!("write failed: {}", e));
                        break;
                    }
                    written += n;
                    received_bg.store(written, Ordering::Relaxed);
                }
                Ok(None) => break,
                Err(e) => {
                    if written < end.saturating_sub(start) {
                        fail(format!("stream error: {}", e));
                    }
                    break;
                }
            }
        }
        done_bg.store(true, Ordering::Relaxed);
    };

    let join = tokio::spawn(fut);
    let abort_handle = join.abort_handle();
    TASKS.lock().unwrap().insert(
        task_id.clone(),
        TaskHandle { abort: abort_handle, received, done, error },
    );
    task_id
}

#[tauri::command(rename_all = "snake_case")]
fn dm_task_progress(task_id: String) -> TaskProgress {
    let tasks = TASKS.lock().unwrap();
    match tasks.get(&task_id) {
        Some(t) => TaskProgress {
            received: t.received.load(Ordering::Relaxed),
            done: t.done.load(Ordering::Relaxed),
            error: t.error.lock().unwrap().clone(),
        },
        None => TaskProgress { received: 0, done: true, error: None },
    }
}

#[tauri::command(rename_all = "snake_case")]
fn dm_cancel_task(task_id: String) {
    let mut tasks = TASKS.lock().unwrap();
    if let Some(t) = tasks.get(&task_id) {
        t.done.store(true, Ordering::Relaxed);
        t.abort.abort();
    }
    tasks.remove(&task_id);
}

#[tauri::command]
fn dm_file_size(path: String) -> u64 {
    std::fs::metadata(&path)
        .map(|m| m.len())
        .unwrap_or(0)
}

#[tauri::command]
fn default_download_dir() -> String {
    std::env::var("USERPROFILE")
        .map(|p| format!("{p}\\Downloads"))
        .unwrap_or_else(|_| ".".to_string())
}

#[tauri::command]
async fn dm_pick_folder(app: tauri::AppHandle) -> Option<String> {
    use tauri_plugin_dialog::DialogExt;
    let (tx, rx) = tokio::sync::oneshot::channel();
    app.dialog().file().pick_folder(move |folder| {
        let picked = folder.and_then(|f| f.into_path().ok()).map(|p| p.to_string_lossy().to_string());
        let _ = tx.send(picked);
    });
    rx.await.ok().flatten()
}

fn rand_suffix() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u64(0xA11CE ^ std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos() as u64).unwrap_or(0));
    h.finish()
}

#[tauri::command]
fn dm_open_install(app: tauri::AppHandle) -> String {
    use tauri_plugin_opener::OpenerExt;
    let url = format!("http://{}/install", BRIDGE_ADDR);
    let _ = app.opener().open_url(url.clone(), None::<&str>);
    url
}

// ---------- local bridge for the browser extension (http://127.0.0.1:8910) ----------

const CORS: &str = "Access-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: content-type\r\nAccess-Control-Allow-Private-Network: true\r\n";

static LAST_HELLO: LazyLock<Mutex<Option<(String, std::time::Instant)>>> =
    LazyLock::new(|| Mutex::new(None));
static RECENT: LazyLock<Mutex<Vec<(String, std::time::Instant)>>> =
    LazyLock::new(|| Mutex::new(Vec::new()));
static EXT_DIR: LazyLock<String> = LazyLock::new(ensure_extension_dir);

// Write the extension files bundled in the app to a stable folder the user can
// pick in the browser's "Load unpacked" dialog.
fn ensure_extension_dir() -> String {
    let base = std::env::var("LOCALAPPDATA")
        .map(|p| std::path::PathBuf::from(p).join("DM").join("extension"))
        .unwrap_or_else(|_| std::env::temp_dir().join("dm-extension"));
    let _ = std::fs::create_dir_all(&base);
    let files: [(&str, &str); 4] = [
        ("manifest.json", include_str!("../../extension/manifest.json")),
        ("background.js", include_str!("../../extension/background.js")),
        ("popup.html", include_str!("../../extension/popup.html")),
        ("popup.js", include_str!("../../extension/popup.js")),
    ];
    for (name, content) in files.iter() {
        let _ = std::fs::write(base.join(name), content);
    }
    base.to_string_lossy().to_string()
}

// Returns true when the same URL was handed over moments ago (two copies of the
// extension, or a double click); such duplicates are dropped.
fn is_recent_duplicate(url: &str) -> bool {
    let mut recent = RECENT.lock().unwrap();
    let now = std::time::Instant::now();
    recent.retain(|(_, t)| now.duration_since(*t).as_secs() < 60);
    if recent
        .iter()
        .any(|(u, t)| u == url && now.duration_since(*t).as_secs() < 10)
    {
        return true;
    }
    recent.push((url.to_string(), now));
    false
}

fn bridge_respond_raw(stream: &mut std::net::TcpStream, status: &str, content_type: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {}\r\nContent-Type: {}\r\nContent-Length: {}\r\n{}Connection: close\r\n\r\n{}",
        status,
        content_type,
        body.len(),
        CORS,
        body
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

fn bridge_respond(stream: &mut std::net::TcpStream, status: &str, body: &str) {
    bridge_respond_raw(stream, status, "application/json; charset=utf-8", body);
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn handle_bridge(stream: &mut std::net::TcpStream) {
    let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(5)));
    let _ = stream.set_write_timeout(Some(std::time::Duration::from_secs(5)));
    let mut buf: Vec<u8> = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut header_end: Option<usize> = None;
    let mut content_length: usize = 0;

    loop {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if header_end.is_none() {
                    if let Some(pos) = find_header_end(&buf) {
                        header_end = Some(pos + 4);
                        let head = String::from_utf8_lossy(&buf[..pos]).to_ascii_lowercase();
                        for line in head.lines() {
                            if let Some(v) = line.strip_prefix("content-length:") {
                                content_length = v.trim().parse().unwrap_or(0);
                            }
                        }
                    }
                }
                if let Some(end) = header_end {
                    if buf.len() >= end + content_length {
                        break;
                    }
                }
                if buf.len() > 2_000_000 {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    let end = match header_end {
        Some(e) => e,
        None => return,
    };
    let head = String::from_utf8_lossy(&buf[..end - 4]).to_string();
    let mut first = head.lines().next().unwrap_or("").split_whitespace();
    let method = first.next().unwrap_or("").to_ascii_uppercase();
    let path = first.next().unwrap_or("/").split('?').next().unwrap_or("/").to_string();
    let body = &buf[end..];

    if method == "OPTIONS" {
        bridge_respond(stream, "204 No Content", "");
        return;
    }
    if method == "GET" && path == "/health" {
        let count = PENDING.lock().unwrap().len();
        let ext = LAST_HELLO.lock().unwrap().clone().map(|(v, at)| {
            serde_json::json!({ "version": v, "seenAgoMs": at.elapsed().as_millis() as u64 })
        });
        let payload = serde_json::json!({
            "ok": true,
            "app": "DM",
            "pending": count,
            "extensionDir": EXT_DIR.clone(),
            "extension": ext,
        });
        bridge_respond(stream, "200 OK", &payload.to_string());
        return;
    }
    if method == "GET" && path == "/install" {
        bridge_respond_raw(stream, "200 OK", "text/html; charset=utf-8", include_str!("../../src/install.html"));
        return;
    }
    if method == "POST" && path == "/hello" {
        let version = serde_json::from_slice::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v.get("version").and_then(|s| s.as_str()).map(|s| s.to_string()))
            .unwrap_or_default();
        *LAST_HELLO.lock().unwrap() = Some((version, std::time::Instant::now()));
        bridge_respond(stream, "200 OK", "{\"ok\":true}");
        return;
    }
    if method == "GET" && path == "/pending" {
        let items: Vec<PendingItem> = {
            let mut q = PENDING.lock().unwrap();
            std::mem::take(&mut *q)
        };
        let json = serde_json::to_string(&items).unwrap_or_else(|_| "[]".to_string());
        bridge_respond(stream, "200 OK", &json);
        return;
    }
    if method == "POST" && path == "/enqueue" {
        #[derive(serde::Deserialize)]
        struct EnqueueReq {
            url: Option<String>,
            filename: Option<String>,
            urls: Option<Vec<String>>,
        }
        let parsed: Result<EnqueueReq, _> = serde_json::from_slice(body);
        match parsed {
            Ok(req) => {
                let mut added = 0usize;
                let mut q = PENDING.lock().unwrap();
                if let Some(u) = req.url {
                    if (u.starts_with("http://") || u.starts_with("https://")) && !is_recent_duplicate(&u) {
                        q.push(PendingItem { url: u, filename: req.filename });
                        added += 1;
                    }
                }
                if let Some(list) = req.urls {
                    for u in list {
                        if (u.starts_with("http://") || u.starts_with("https://")) && !is_recent_duplicate(&u) {
                            q.push(PendingItem { url: u, filename: None });
                            added += 1;
                        }
                    }
                }
                bridge_respond(stream, "200 OK", &format!("{{\"ok\":true,\"added\":{}}}", added));
            }
            Err(_) => bridge_respond(stream, "400 Bad Request", "{\"ok\":false,\"error\":\"bad json\"}"),
        }
        return;
    }
    bridge_respond(stream, "404 Not Found", "{\"ok\":false,\"error\":\"not found\"}");
}

fn start_bridge() {
    let _ = EXT_DIR.as_str(); // materialise the extension folder at startup
    std::thread::spawn(|| {
        let listener = match std::net::TcpListener::bind(BRIDGE_ADDR) {
            Ok(l) => l,
            Err(e) => {
                eprintln!("dm bridge: cannot bind {}: {}", BRIDGE_ADDR, e);
                return;
            }
        };
        for stream in listener.incoming() {
            if let Ok(mut stream) = stream {
                std::thread::spawn(move || handle_bridge(&mut stream));
            }
        }
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    start_bridge();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            dm_probe,
            dm_start_task,
            dm_task_progress,
            dm_cancel_task,
            dm_file_size,
            dm_pick_folder,
            dm_open_install,
            default_download_dir
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
