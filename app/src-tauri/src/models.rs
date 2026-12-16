//! Управление моделями GGUF: список в папке моделей, скачивание с Hugging Face
//! с прогрессом / паузой / возобновлением, проверка целостности и удаление.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::io::AsyncWriteExt;

use crate::gguf;
use crate::llm::LlmState;
use crate::settings;
use crate::sha256;

#[derive(Serialize, Clone, Debug)]
pub struct ModelInfo {
    pub name: String,
    pub path: String,
    pub size_bytes: u64,
    pub arch: Option<String>,
    pub n_layers: Option<u32>,
    pub ctx_train: Option<u32>,
    pub n_embd: Option<u32>,
    pub n_head: Option<u32>,
    pub n_head_kv: Option<u32>,
    pub modified: Option<u64>,
    pub valid: bool,
    pub error: Option<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct Paths {
    pub models_dir: String,
    pub models_dir_auto: bool,
    pub llama_dir: String,
    pub llama_server_found: bool,
}

/// Папка моделей по умолчанию: реальный диск с наибольшим свободным местом,
/// отличный от системного, иначе `~/models`.
pub fn default_models_dir() -> PathBuf {
    let home = std::env::var_os("HOME")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    let fallback = home.join("models");

    let Ok(out) = Command::new("df").arg("-Pk").output() else {
        return fallback;
    };
    if !out.status.success() {
        return fallback;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    let mut lines = text.lines();
    let _header = lines.next();
    let mut rows: Vec<(String, String, u64)> = Vec::new();
    for line in lines {
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.len() < 6 {
            continue;
        }
        let fs = parts[0].to_string();
        let avail = parts[3].parse::<u64>().unwrap_or(0);
        let mount = parts[5..].join(" ");
        rows.push((fs, mount, avail));
    }
    let root_fs = rows
        .iter()
        .find(|(_, mount, _)| mount == "/")
        .map(|(fs, _, _)| fs.clone())
        .unwrap_or_default();

    let mut best: Option<(u64, PathBuf)> = None;
    for (fs, mount, avail) in rows {
        if !fs.starts_with("/dev/") || fs == root_fs {
            continue;
        }
        if mount == "/boot"
            || mount.starts_with("/boot/")
            || mount.starts_with("/snap")
            || mount.starts_with("/run")
            || mount.starts_with("/tmp")
            || mount.starts_with("/var/")
        {
            continue;
        }
        if avail < 1024 * 1024 {
            continue; // меньше 1 ГБ свободно — не интересно
        }
        if best.as_ref().map(|(a, _)| avail > *a).unwrap_or(true) {
            best = Some((avail, PathBuf::from(&mount).join("kiln-models")));
        }
    }
    best.map(|(_, p)| p).unwrap_or(fallback)
}

pub fn llama_dir(app: &AppHandle) -> PathBuf {
    if let Some(p) = settings::load(app)
        .llama_dir
        .filter(|s| !s.trim().is_empty())
    {
        return PathBuf::from(p);
    }
    if let Some(p) = std::env::var_os("KILN_LLAMA_DIR") {
        return PathBuf::from(p);
    }
    let home = std::env::var_os("HOME").unwrap_or_default();
    PathBuf::from(home).join("Applications/llama.cpp/bin")
}

pub fn models_dir(app: &AppHandle) -> PathBuf {
    settings::load(app)
        .models_dir
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(default_models_dir)
}

#[tauri::command]
pub fn get_paths(app: AppHandle) -> Paths {
    let s = settings::load(&app);
    let auto = s.models_dir.as_deref().map(|v| v.trim().is_empty()).unwrap_or(true);
    let dir = models_dir(&app);
    let ldir = llama_dir(&app);
    let server = ldir.join(if cfg!(windows) { "llama-server.exe" } else { "llama-server" });
    Paths {
        models_dir: dir.display().to_string(),
        models_dir_auto: auto,
        llama_dir: ldir.display().to_string(),
        llama_server_found: server.exists(),
    }
}

fn modified_secs(path: &Path) -> Option<u64> {
    std::fs::metadata(path)
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_secs())
}

fn collect_gguf(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    let Ok(rd) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in rd.flatten() {
        let path = entry.path();
        let Ok(ft) = entry.file_type() else {
            continue;
        };
        if ft.is_dir() && depth > 0 {
            collect_gguf(&path, depth - 1, out);
        } else if ft.is_file()
            && path
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.eq_ignore_ascii_case("gguf"))
                .unwrap_or(false)
        {
            out.push(path);
        }
    }
}

#[tauri::command]
pub fn list_models(app: AppHandle) -> Vec<ModelInfo> {
    let dir = models_dir(&app);
    let mut files = Vec::new();
    collect_gguf(&dir, 2, &mut files);
    let mut list: Vec<ModelInfo> = files
        .into_iter()
        .map(|path| {
            let size_bytes = std::fs::metadata(&path).map(|m| m.len()).unwrap_or(0);
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("model.gguf")
                .to_string();
            match gguf::read_info(&path) {
                Ok(i) => ModelInfo {
                    name,
                    path: path.display().to_string(),
                    size_bytes: i.file_size.max(size_bytes),
                    arch: Some(i.arch),
                    n_layers: i.n_layers,
                    ctx_train: i.ctx_train,
                    n_embd: i.n_embd,
                    n_head: i.n_head,
                    n_head_kv: i.n_head_kv,
                    modified: modified_secs(&path),
                    valid: true,
                    error: None,
                },
                Err(e) => ModelInfo {
                    name,
                    path: path.display().to_string(),
                    size_bytes,
                    arch: None,
                    n_layers: None,
                    ctx_train: None,
                    n_embd: None,
                    n_head: None,
                    n_head_kv: None,
                    modified: modified_secs(&path),
                    valid: false,
                    error: Some(e),
                },
            }
        })
        .collect();
    list.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    list
}

fn check_inside_models(app: &AppHandle, path: &str) -> Result<PathBuf, String> {
    let dir = models_dir(app)
        .canonicalize()
        .map_err(|e| format!("Папка моделей недоступна: {e}"))?;
    let p = PathBuf::from(path)
        .canonicalize()
        .map_err(|e| format!("Файл модели не найден: {e}"))?;
    if !p.starts_with(&dir) {
        return Err("Файл находится вне папки моделей".into());
    }
    Ok(p)
}

#[tauri::command]
pub async fn delete_model(
    app: AppHandle,
    llm: State<'_, LlmState>,
    path: String,
) -> Result<(), String> {
    let p = check_inside_models(&app, &path)?;
    if !p
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.eq_ignore_ascii_case("gguf"))
        .unwrap_or(false)
    {
        return Err("Удалять можно только .gguf файлы".into());
    }
    // Если это активная модель — останавливаем сервер и сбрасываем выбор.
    let mut s = settings::load(&app);
    let path_str = p.display().to_string();
    let name = p.file_name().and_then(|n| n.to_str()).unwrap_or("");
    if s.active_model.as_deref() == Some(path_str.as_str())
        || s.active_model.as_deref() == Some(name)
    {
        s.active_model = None;
        let _ = settings::save(&app, &s);
        crate::llm::stop_child(&llm);
    }
    std::fs::remove_file(&p).map_err(|e| format!("Не удалось удалить файл: {e}"))
}

#[derive(Serialize, Clone, Debug)]
pub struct VerifyResult {
    pub path: String,
    pub size_bytes: u64,
    pub sha256: String,
}

#[tauri::command]
pub async fn verify_model(app: AppHandle, path: String) -> Result<VerifyResult, String> {
    let p = check_inside_models(&app, &path)?;
    let p2 = p.clone();
    let hash = tokio::task::spawn_blocking(move || sha256::file_hex(&p2))
        .await
        .map_err(|e| format!("Проверка прервана: {e}"))?
        .map_err(|e| format!("Не удалось прочитать файл: {e}"))?;
    let size_bytes = std::fs::metadata(&p).map(|m| m.len()).unwrap_or(0);
    Ok(VerifyResult {
        path: p.display().to_string(),
        size_bytes,
        sha256: hash,
    })
}

#[derive(Default)]
pub struct DownloadState {
    controls: Mutex<HashMap<String, Arc<DownloadControl>>>,
}

struct DownloadControl {
    paused: AtomicBool,
    cancelled: AtomicBool,
}

#[derive(Serialize, Clone, Debug)]
struct DownloadProgress {
    id: String,
    filename: String,
    downloaded: u64,
    total: Option<u64>,
    speed: f64,
    status: String,
    message: Option<String>,
    sha256: Option<String>,
}

fn emit_download(app: &AppHandle, p: &DownloadProgress) {
    let _ = app.emit("download-progress", p.clone());
}

fn safe_filename(input: &str) -> Result<String, String> {
    let name = input.trim();
    if name.is_empty()
        || name == "."
        || name == ".."
        || name.contains('/')
        || name.contains('\\')
        || name.contains('\0')
    {
        return Err("Недопустимое имя файла".into());
    }
    Ok(name.to_string())
}

fn filename_from_url(url: &str) -> Result<String, String> {
    let no_query = url.split(['?', '#']).next().unwrap_or(url);
    let last = no_query.rsplit('/').next().unwrap_or("");
    let decoded = last.replace("%20", " ");
    if decoded.is_empty() {
        return Err("Не удалось определить имя файла из URL — укажи его вручную".into());
    }
    safe_filename(&decoded)
}

fn clean_etag(v: &str) -> Option<String> {
    let s = v.trim().trim_start_matches("W/").trim_matches('"').to_lowercase();
    if s.len() == 64 && s.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(s)
    } else {
        None
    }
}

/// Запускает скачивание GGUF-файла. Прогресс приходит событиями `download-progress`.
#[tauri::command]
pub fn start_download(
    app: AppHandle,
    state: State<'_, DownloadState>,
    url: String,
    filename: Option<String>,
    sha256: Option<String>,
) -> Result<String, String> {
    let url = url.trim().to_string();
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("Ссылка должна начинаться с http:// или https://".into());
    }
    let filename = match filename.filter(|s| !s.trim().is_empty()) {
        Some(f) => safe_filename(&f)?,
        None => filename_from_url(&url)?,
    };
    if !filename.to_lowercase().ends_with(".gguf") {
        return Err("Имя файла должно заканчиваться на .gguf".into());
    }
    let expected_sha = sha256
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty());
    if let Some(ref h) = expected_sha {
        if h.len() != 64 || !h.chars().all(|c| c.is_ascii_hexdigit()) {
            return Err("SHA-256 должен состоять из 64 шестнадцатеричных символов".into());
        }
    }

    let dir = models_dir(&app);
    std::fs::create_dir_all(&dir).map_err(|e| format!("Не удалось создать папку моделей: {e}"))?;
    let final_path = dir.join(&filename);
    if final_path.exists() {
        return Err(format!("Файл уже существует: {}", final_path.display()));
    }

    let id = format!(
        "dl-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    );
    let control = Arc::new(DownloadControl {
        paused: AtomicBool::new(false),
        cancelled: AtomicBool::new(false),
    });
    state
        .controls
        .lock()
        .map_err(|e| e.to_string())?
        .insert(id.clone(), control.clone());

    let app2 = app.clone();
    let id2 = id.clone();
    tauri::async_runtime::spawn(async move {
        let result = download_task(
            &app2,
            &id2,
            &url,
            &dir,
            &final_path,
            &filename,
            expected_sha,
            control.clone(),
        )
        .await;
        if let Err(msg) = result {
            emit_download(
                &app2,
                &DownloadProgress {
                    id: id2.clone(),
                    filename: filename.clone(),
                    downloaded: 0,
                    total: None,
                    speed: 0.0,
                    status: "error".into(),
                    message: Some(msg),
                    sha256: None,
                },
            );
        }
        // Убираем управление только для завершённых/отменённых/ошибочных загрузок.
        if let Ok(mut map) = app2.state::<DownloadState>().controls.lock() {
            map.remove(&id2);
        }
    });

    Ok(id)
}

async fn download_task(
    app: &AppHandle,
    id: &str,
    url: &str,
    dir: &Path,
    final_path: &Path,
    filename: &str,
    expected_sha: Option<String>,
    control: Arc<DownloadControl>,
) -> Result<(), String> {
    let part_path = final_path.with_extension("gguf.part");
    let mut existing = tokio::fs::metadata(&part_path)
        .await
        .map(|m| m.len())
        .unwrap_or(0);

    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .build()
        .map_err(|e| format!("HTTP-клиент: {e}"))?;
    let mut req = client.get(url);
    if existing > 0 {
        req = req.header(reqwest::header::RANGE, format!("bytes={existing}-"));
    }
    let resp = req
        .send()
        .await
        .map_err(|e| format!("Не удалось подключиться: {e}"))?;
    let status = resp.status();
    if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE && existing > 0 {
        // Файл уже скачан целиком (или .part не меньше итога) — проверим и переименуем.
    } else if !(status.is_success() || status == reqwest::StatusCode::PARTIAL_CONTENT) {
        return Err(format!("Сервер ответил кодом {status}"));
    }

    let mut total: Option<u64> = None;
    let mut file;
    if status == reqwest::StatusCode::PARTIAL_CONTENT {
        let len = resp.content_length().unwrap_or(0);
        total = if len > 0 { Some(existing + len) } else { None };
        file = tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&part_path)
            .await
            .map_err(|e| format!("Не удалось открыть файл: {e}"))?;
    } else if status == reqwest::StatusCode::RANGE_NOT_SATISFIABLE {
        file = tokio::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&part_path)
            .await
            .map_err(|e| format!("Не удалось открыть файл: {e}"))?;
    } else {
        existing = 0;
        total = resp.content_length();
        file = tokio::fs::File::create(&part_path)
            .await
            .map_err(|e| format!("Не удалось создать файл: {e}"))?;
    }

    // Хэш из метаданных Hugging Face (LFS ETag), если пользователь не указал свой.
    let mut expected = expected_sha;
    if expected.is_none() {
        for h in ["x-linked-etag", "etag"] {
            if let Some(v) = resp.headers().get(h).and_then(|v| v.to_str().ok()) {
                if let Some(sha) = clean_etag(v) {
                    expected = Some(sha);
                    break;
                }
            }
        }
    }

    let mut downloaded = existing;
    let mut last_emit = Instant::now() - Duration::from_secs(1);
    let mut speed_window_start = Instant::now();
    let mut speed_window_bytes = downloaded;
    let mut speed = 0.0f64;
    let mut paused_emitted = false;
    let mut last_save_emit = Instant::now();

    emit_download(
        app,
        &DownloadProgress {
            id: id.to_string(),
            filename: filename.to_string(),
            downloaded,
            total,
            speed: 0.0,
            status: "downloading".into(),
            message: None,
            sha256: None,
        },
    );

    let mut stream = resp.bytes_stream();
    loop {
        if control.cancelled.load(Ordering::SeqCst) {
            drop(file);
            let _ = tokio::fs::remove_file(&part_path).await;
            emit_download(
                app,
                &DownloadProgress {
                    id: id.to_string(),
                    filename: filename.to_string(),
                    downloaded,
                    total,
                    speed: 0.0,
                    status: "cancelled".into(),
                    message: Some("Загрузка отменена".into()),
                    sha256: None,
                },
            );
            return Ok(());
        }
        if control.paused.load(Ordering::SeqCst) {
            if !paused_emitted {
                let _ = file.flush().await;
                emit_download(
                    app,
                    &DownloadProgress {
                        id: id.to_string(),
                        filename: filename.to_string(),
                        downloaded,
                        total,
                        speed: 0.0,
                        status: "paused".into(),
                        message: None,
                        sha256: None,
                    },
                );
                paused_emitted = true;
            }
            tokio::time::sleep(Duration::from_millis(150)).await;
            continue;
        }
        if paused_emitted {
            paused_emitted = false;
            speed_window_start = Instant::now();
            speed_window_bytes = downloaded;
            emit_download(
                app,
                &DownloadProgress {
                    id: id.to_string(),
                    filename: filename.to_string(),
                    downloaded,
                    total,
                    speed: 0.0,
                    status: "downloading".into(),
                    message: None,
                    sha256: None,
                },
            );
        }

        let next = match tokio::time::timeout(Duration::from_millis(150), stream.next()).await {
            Err(_) => continue,
            Ok(n) => n,
        };
        let Some(chunk) = next else {
            break;
        };
        let chunk = chunk.map_err(|e| format!("Обрыв загрузки: {e}"))?;
        file.write_all(&chunk)
            .await
            .map_err(|e| format!("Ошибка записи файла: {e}"))?;
        downloaded += chunk.len() as u64;

        let now = Instant::now();
        if now.duration_since(speed_window_start).as_secs_f64() >= 0.5 {
            let dt = now.duration_since(speed_window_start).as_secs_f64();
            speed = (downloaded.saturating_sub(speed_window_bytes)) as f64 / dt.max(0.001);
            speed_window_start = now;
            speed_window_bytes = downloaded;
        }
        if now.duration_since(last_emit) >= Duration::from_millis(150)
            || now.duration_since(last_save_emit) >= Duration::from_secs(5)
        {
            last_emit = now;
            last_save_emit = now;
            emit_download(
                app,
                &DownloadProgress {
                    id: id.to_string(),
                    filename: filename.to_string(),
                    downloaded,
                    total,
                    speed,
                    status: "downloading".into(),
                    message: None,
                    sha256: None,
                },
            );
        }
    }
    file.flush().await.map_err(|e| format!("Ошибка записи файла: {e}"))?;
    drop(file);

    if let Some(t) = total {
        if downloaded < t {
            return Err(format!(
                "Скачано {} из {} байт — соединение оборвалось, можно нажать «Продолжить»",
                downloaded, t
            ));
        }
    }

    let actual_sha = if expected.is_some() {
        emit_download(
            app,
            &DownloadProgress {
                id: id.to_string(),
                filename: filename.to_string(),
                downloaded,
                total,
                speed: 0.0,
                status: "verifying".into(),
                message: Some("Проверяю SHA-256…".into()),
                sha256: None,
            },
        );
        // Проверка хэша — тяжёлая операция, уводим с async-потоков.
        let p = part_path.clone();
        match tokio::task::spawn_blocking(move || sha256::file_hex(&p)).await {
            Ok(Ok(h)) => Some(h),
            Ok(Err(e)) => return Err(format!("Не удалось прочитать файл для проверки: {e}")),
            Err(e) => return Err(format!("Проверка прервана: {e}")),
        }
    } else {
        None
    };

    if let (Some(want), Some(got)) = (&expected, &actual_sha) {
        if !want.eq_ignore_ascii_case(got) {
            let _ = tokio::fs::remove_file(&part_path).await;
            return Err(format!(
                "SHA-256 не совпадает (ожидалось {want}, получилось {got}). Файл удалён."
            ));
        }
    }

    tokio::fs::rename(&part_path, final_path)
        .await
        .map_err(|e| format!("Не удалось переименовать файл: {e}"))?;

    let _ = dir;
    emit_download(
        app,
        &DownloadProgress {
            id: id.to_string(),
            filename: filename.to_string(),
            downloaded,
            total,
            speed: 0.0,
            status: "done".into(),
            message: Some("Загрузка завершена".into()),
            sha256: actual_sha.or(expected),
        },
    );
    Ok(())
}

#[tauri::command]
pub fn pause_download(
    state: State<'_, DownloadState>,
    id: String,
    paused: bool,
) -> Result<(), String> {
    let map = state.controls.lock().map_err(|e| e.to_string())?;
    let c = map
        .get(&id)
        .ok_or_else(|| "Загрузка не найдена".to_string())?;
    c.paused.store(paused, Ordering::SeqCst);
    Ok(())
}

#[tauri::command]
pub fn cancel_download(state: State<'_, DownloadState>, id: String) -> Result<(), String> {
    let map = state.controls.lock().map_err(|e| e.to_string())?;
    let c = map
        .get(&id)
        .ok_or_else(|| "Загрузка не найдена".to_string())?;
    c.paused.store(false, Ordering::SeqCst);
    c.cancelled.store(true, Ordering::SeqCst);
    Ok(())
}
