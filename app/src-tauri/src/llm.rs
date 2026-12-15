//! Инференс через llama-server (llama.cpp) как дочерний процесс.
//! Команды: start_model, stop_model, chat_stream, stop_generation.
//! Токены уходят в UI событиями `chat-token`, завершение — `chat-done`, ошибка — `chat-error`.

use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::process::{Child, Command};

pub const PORT: u16 = 8080;
const MODEL_ALIAS: &str = "kiln";

#[derive(Default)]
pub struct LlmState {
    child: Mutex<Option<Child>>,
    cancel: Arc<AtomicBool>,
}

#[derive(Deserialize, Serialize, Clone, Debug)]
pub struct ChatMsg {
    pub role: String,
    pub content: String,
}

#[derive(Serialize, Clone)]
struct TokenEvent {
    id: String,
    delta: String,
}

#[derive(Serialize, Clone)]
struct DoneEvent {
    id: String,
    cancelled: bool,
}

#[derive(Serialize, Clone)]
struct ErrorEvent {
    id: String,
    message: String,
}

fn llama_dir() -> PathBuf {
    if let Some(p) = std::env::var_os("KILN_LLAMA_DIR") {
        return PathBuf::from(p);
    }
    let home = std::env::var_os("HOME").unwrap_or_default();
    PathBuf::from(home).join("Applications/llama.cpp/bin")
}

fn default_model() -> PathBuf {
    if let Some(p) = std::env::var_os("KILN_MODEL") {
        return PathBuf::from(p);
    }
    let home = std::env::var_os("HOME").unwrap_or_default();
    PathBuf::from(home).join("models/Qwen3-8B-Q4_K_M.gguf")
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .build()
        .unwrap_or_default()
}

async fn health_ok() -> bool {
    let url = format!("http://127.0.0.1:{PORT}/health");
    match reqwest::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
    {
        Ok(c) => c.get(url).send().await.map(|r| r.status().is_success()).unwrap_or(false),
        Err(_) => false,
    }
}

/// Запускает llama-server, если он ещё не работает, и ждёт готовности модели.
#[tauri::command]
pub async fn start_model(state: State<'_, LlmState>, model_path: Option<String>) -> Result<(), String> {
    if health_ok().await {
        return Ok(());
    }

    let model = model_path.map(PathBuf::from).unwrap_or_else(default_model);
    if !model.exists() {
        return Err(format!("Файл модели не найден: {}", model.display()));
    }

    let dir = llama_dir();
    let bin = dir.join("llama-server");
    if !bin.exists() {
        return Err(format!("llama-server не найден: {}", bin.display()));
    }
    let ld = match std::env::var("LD_LIBRARY_PATH") {
        Ok(old) if !old.is_empty() => format!("{}:{}", dir.display(), old),
        _ => dir.display().to_string(),
    };

    let child = Command::new(&bin)
        .env("LD_LIBRARY_PATH", ld)
        .args([
            "--model",
            model.to_str().unwrap_or_default(),
            "--alias",
            MODEL_ALIAS,
            "--host",
            "127.0.0.1",
            "--port",
            &PORT.to_string(),
            "--n-gpu-layers",
            "99",
            "--ctx-size",
            "8192",
            "--flash-attn",
            "on",
            "--jinja",
        ])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Не удалось запустить llama-server: {e}"))?;

    *state.child.lock().map_err(|e| e.to_string())? = Some(child);

    // Загрузка 8B-модели занимает десятки секунд: ждём до 3 минут.
    for _ in 0..360 {
        if health_ok().await {
            return Ok(());
        }
        {
            let mut guard = state.child.lock().map_err(|e| e.to_string())?;
            if let Some(c) = guard.as_mut() {
                if let Ok(Some(status)) = c.try_wait() {
                    *guard = None;
                    return Err(format!("llama-server завершился сразу: {status}"));
                }
            }
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    Err("Модель не ответила за 3 минуты".into())
}

#[tauri::command]
pub async fn stop_model(state: State<'_, LlmState>) -> Result<(), String> {
    let child = state.child.lock().map_err(|e| e.to_string())?.take();
    if let Some(mut c) = child {
        let _ = c.kill().await;
    }
    Ok(())
}

#[tauri::command]
pub fn stop_generation(state: State<'_, LlmState>) {
    state.cancel.store(true, Ordering::SeqCst);
}

/// Стримит ответ модели. Возвращается после завершения; текст приходит событиями.
#[tauri::command]
pub async fn chat_stream(
    app: AppHandle,
    state: State<'_, LlmState>,
    id: String,
    messages: Vec<ChatMsg>,
) -> Result<(), String> {
    state.cancel.store(false, Ordering::SeqCst);
    let cancel = state.cancel.clone();

    let resp = match client()
        .post(format!("http://127.0.0.1:{PORT}/v1/chat/completions"))
        .json(&json!({
            "model": MODEL_ALIAS,
            "messages": messages,
            "stream": true,
            "temperature": 0.7,
        }))
        .send()
        .await
    {
        Ok(r) => r,
        Err(e) => {
            let msg = format!("Нет связи с моделью: {e}");
            let _ = app.emit("chat-error", ErrorEvent { id, message: msg.clone() });
            return Err(msg);
        }
    };
    if !resp.status().is_success() {
        let msg = format!("Модель ответила кодом {}", resp.status());
        let _ = app.emit("chat-error", ErrorEvent { id, message: msg.clone() });
        return Err(msg);
    }

    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();

    while let Some(chunk) = stream.next().await {
        if cancel.load(Ordering::SeqCst) {
            let _ = app.emit("chat-done", DoneEvent { id, cancelled: true });
            return Ok(());
        }
        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("Обрыв потока: {e}");
                let _ = app.emit("chat-error", ErrorEvent { id, message: msg.clone() });
                return Err(msg);
            }
        };
        buf.extend_from_slice(&chunk);

        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line);
            let Some(data) = line.trim().strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data == "[DONE]" {
                let _ = app.emit("chat-done", DoneEvent { id, cancelled: false });
                return Ok(());
            }
            let Ok(v) = serde_json::from_str::<serde_json::Value>(data) else {
                continue;
            };
            if let Some(delta) = v["choices"][0]["delta"]["content"].as_str() {
                if !delta.is_empty() {
                    let _ = app.emit("chat-token", TokenEvent { id: id.clone(), delta: delta.to_string() });
                }
            }
        }
    }

    let _ = app.emit("chat-done", DoneEvent { id, cancelled: false });
    Ok(())
}

/// Останавливает llama-server при выходе из приложения.
pub fn shutdown(app: &AppHandle) {
    let state = app.state::<LlmState>();
    let mut guard = match state.child.lock() {
        Ok(g) => g,
        Err(_) => return,
    };
    if let Some(c) = guard.as_mut() {
        let _ = c.start_kill();
    }
    *guard = None;
}
