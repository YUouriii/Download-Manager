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

// One shared HTTP client for everything: reuses connections and TLS sessions
// across range segments and downloads instead of building a fresh client (and
// fresh connection pool) per request. HTTP/1.1 is forced so parallel range
// segments get their own TCP connections instead of sharing one multiplexed
// HTTP/2 connection, which is faster for large range downloads.
static HTTP: LazyLock<reqwest::Client> = LazyLock::new(|| {
    reqwest::Client::builder()
        .http1_only()
        .tcp_nodelay(true)
        .pool_max_idle_per_host(64)
        .pool_idle_timeout(std::time::Duration::from_secs(300))
        .connect_timeout(std::time::Duration::from_secs(20))
        .build()
        .unwrap_or_else(|_| reqwest::Client::new())
});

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
    match HTTP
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

        let mut resp = match HTTP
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
        // Batch small network chunks into 64 KB writes: each write to a
        // tokio::fs::File hops to the blocking pool, so fewer, bigger writes
        // cut CPU overhead. Progress is only published after bytes are on
        // disk, so pausing/aborting never skips unwritten bytes.
        const WRITE_BUF: usize = 64 * 1024;
        let mut pending: Vec<u8> = Vec::with_capacity(WRITE_BUF);
        let start_time = std::time::Instant::now();
        let mut written: u64 = 0;
        let mut io_failed = false;
        loop {
            match resp.chunk().await {
                Ok(Some(chunk)) => {
                    let n = chunk.len() as u64;
                    if speed_limit > 0 {
                        let target = start_time
                            + std::time::Duration::from_secs_f64(
                                (written + pending.len() as u64 + n) as f64 / (speed_limit as f64),
                            );
                        let now = std::time::Instant::now();
                        if target > now {
                            tokio::time::sleep(target - now).await;
                        }
                    }
                    pending.extend_from_slice(&chunk);
                    if pending.len() >= WRITE_BUF {
                        if let Err(e) = file.write_all(&pending).await {
                            fail(format!("write failed: {}", e));
                            io_failed = true;
                            break;
                        }
                        written += pending.len() as u64;
                        pending.clear();
                        received_bg.store(written, Ordering::Relaxed);
                    }
                }
                Ok(None) => break,
                Err(e) => {
                    if written + (pending.len() as u64) < end.saturating_sub(start) {
                        fail(format!("stream error: {}", e));
                    }
                    break;
                }
            }
        }
        if !io_failed && !pending.is_empty() {
            if let Err(e) = file.write_all(&pending).await {
                fail(format!("write failed: {}", e));
            } else {
                written += pending.len() as u64;
                received_bg.store(written, Ordering::Relaxed);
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
    let mut tasks = TASKS.lock().unwrap();
    let progress = match tasks.get(&task_id) {
        Some(t) => TaskProgress {
            received: t.received.load(Ordering::Relaxed),
            done: t.done.load(Ordering::Relaxed),
            error: t.error.lock().unwrap().clone(),
        },
        None => TaskProgress { received: 0, done: true, error: None },
    };
    // Finished tasks are never queried again by the UI: drop the handle so the
    // registry does not grow for the lifetime of the app.
    if progress.done {
        tasks.remove(&task_id);
    }
    progress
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

// ---------- update checker (GitHub releases) ----------

const UPDATE_REPO: &str = "YUouriii/Download-Manager";

#[derive(serde::Serialize)]
struct UpdateInfo {
    available: bool,
    current: String,
    latest: String,
    url: String,
    notes: String,
    asset_url: Option<String>,
    asset_name: Option<String>,
}

fn version_tuple(v: &str) -> (u64, u64, u64) {
    let core = v.trim().trim_start_matches(['v', 'V']);
    let core = core.split(['-', '+']).next().unwrap_or("");
    let mut parts = core.split('.');
    let a = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let b = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    let c = parts.next().and_then(|s| s.parse::<u64>().ok()).unwrap_or(0);
    (a, b, c)
}

#[tauri::command]
fn dm_app_version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

#[tauri::command]
async fn dm_check_update(app: tauri::AppHandle) -> Result<UpdateInfo, String> {
    let current = app.package_info().version.to_string();
    let resp = HTTP
        .get(format!(
            "https://api.github.com/repos/{}/releases/latest",
            UPDATE_REPO
        ))
        .header("User-Agent", "DM-Updater")
        .header("Accept", "application/vnd.github+json")
        .send()
        .await
        .map_err(|e| format!("network error: {}", e))?;
    if !resp.status().is_success() {
        if resp.status().as_u16() == 404 {
            // no releases published yet: nothing to install
            return Ok(UpdateInfo {
                available: false,
                latest: current.clone(),
                current,
                url: String::new(),
                notes: String::new(),
                asset_url: None,
                asset_name: None,
            });
        }
        return Err(format!("GitHub returned {}", resp.status()));
    }
    let body = resp
        .text()
        .await
        .map_err(|e| format!("bad response: {}", e))?;
    let json: serde_json::Value =
        serde_json::from_str(&body).map_err(|e| format!("bad response: {}", e))?;
    let latest = json
        .get("tag_name")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .trim_start_matches(['v', 'V'])
        .to_string();
    let url = json
        .get("html_url")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let notes = json
        .get("body")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    let empty = Vec::new();
    let assets = json
        .get("assets")
        .and_then(|v| v.as_array())
        .unwrap_or(&empty);
    let name_of = |a: &serde_json::Value| {
        a.get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_ascii_lowercase()
    };
    let pick = assets
        .iter()
        .find(|a| name_of(a).ends_with("-setup.exe"))
        .or_else(|| assets.iter().find(|a| name_of(a).ends_with(".exe")))
        .or_else(|| assets.iter().find(|a| name_of(a).ends_with(".msi")));
    let mut asset_url = None;
    let mut asset_name = None;
    if let Some(a) = pick {
        asset_url = a
            .get("browser_download_url")
            .and_then(|v| v.as_str())
            .map(|s| s.to_string());
        asset_name = a.get("name").and_then(|v| v.as_str()).map(|s| s.to_string());
    }
    Ok(UpdateInfo {
        available: version_tuple(&latest) > version_tuple(&current),
        current,
        latest,
        url,
        notes,
        asset_url,
        asset_name,
    })
}

#[tauri::command(rename_all = "snake_case")]
async fn dm_download_update(url: String, name: Option<String>) -> Result<String, String> {
    if !url.starts_with("https://") {
        return Err("update URL must be https".to_string());
    }
    let mut resp = HTTP
        .get(&url)
        .header("User-Agent", "DM-Updater")
        .send()
        .await
        .map_err(|e| format!("network error: {}", e))?;
    if !resp.status().is_success() {
        return Err(format!("download failed: HTTP {}", resp.status()));
    }
    let dir = std::env::temp_dir().join("dm-update");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let file_name = name
        .filter(|n| !n.is_empty() && !n.contains('/') && !n.contains('\\'))
        .unwrap_or_else(|| "DM-update.exe".to_string());
    let path = dir.join(file_name);
    let mut file = tokio::fs::File::create(&path)
        .await
        .map_err(|e| e.to_string())?;
    while let Some(chunk) = resp.chunk().await.map_err(|e| e.to_string())? {
        file.write_all(&chunk).await.map_err(|e| e.to_string())?;
    }
    Ok(path.to_string_lossy().to_string())
}

#[tauri::command(rename_all = "snake_case")]
fn dm_install_update(app: tauri::AppHandle, path: String) -> Result<(), String> {
    if !std::path::Path::new(&path).exists() {
        return Err("installer not found".to_string());
    }
    #[cfg(target_os = "windows")]
    {
        if path.to_ascii_lowercase().ends_with(".msi") {
            std::process::Command::new("msiexec")
                .args(["/i", &path, "/qn", "/norestart"])
                .spawn()
                .map_err(|e| e.to_string())?;
        } else {
            std::process::Command::new(&path)
                .arg("/S")
                .spawn()
                .map_err(|e| e.to_string())?;
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = &path;
    }
    app.exit(0);
    Ok(())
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
                // short-lived handles: a small stack keeps idle RAM low
                let _ = std::thread::Builder::new()
                    .stack_size(128 * 1024)
                    .spawn(move || handle_bridge(&mut stream));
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
            dm_app_version,
            dm_check_update,
            dm_download_update,
            dm_install_update,
            default_download_dir
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
