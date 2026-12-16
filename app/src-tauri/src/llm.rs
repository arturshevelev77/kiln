//! Инференс через llama-server (llama.cpp) как дочерний процесс.
//! Команды: start_model, stop_model, server_status, chat_stream, stop_generation.
//! Токены уходят в UI событиями `chat-token`, размышления — `chat-reasoning`,
//! завершение — `chat-done`, ошибка — `chat-error`.

use std::collections::HashMap;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use futures_util::StreamExt;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tokio::process::{Child, Command};

use crate::autotune;
use crate::gguf;
use crate::settings;
use crate::tools::ToolCall;

pub const PORT: u16 = 8080;
const MODEL_ALIAS: &str = "kiln";
const MAX_AGENT_STEPS: usize = 8;

#[derive(Default)]
pub struct LlmState {
    child: Mutex<Option<Child>>,
    running: Mutex<Option<RunningConfig>>,
    cancel: Arc<AtomicBool>,
    pending: Mutex<HashMap<String, tokio::sync::oneshot::Sender<bool>>>,
}

#[derive(Clone, Debug, PartialEq)]
struct RunningConfig {
    model: PathBuf,
    n_gpu_layers: i32,
    ctx_size: u32,
    threads: u32,
    flash_attn: bool,
    kv_type: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct ServerStatus {
    pub running: bool,
    pub owned: bool,
    pub model: Option<String>,
    pub port: u16,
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
struct ReasoningEvent {
    id: String,
    delta: String,
}

#[derive(Serialize, Clone)]
struct DoneEvent {
    id: String,
    cancelled: bool,
    tokens: u64,
    seconds: f64,
    tokens_per_second: f64,
    model: String,
}

#[derive(Serialize, Clone)]
struct ErrorEvent {
    id: String,
    message: String,
}

#[derive(Serialize, Clone)]
struct AgentStepEvent {
    id: String,
    step: String,
}

#[derive(Serialize, Clone)]
struct ConfirmEvent {
    id: String,
    request_id: String,
    command: String,
    description: String,
}

#[derive(Serialize, Clone)]
struct ConfirmClosedEvent {
    request_id: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct ChatResult {
    pub cancelled: bool,
    pub tokens: u64,
    pub seconds: f64,
    pub tokens_per_second: f64,
    pub model: String,
}

fn resolve_llama_dir(app: &AppHandle) -> PathBuf {
    crate::models::llama_dir(app)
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
        Ok(c) => c
            .get(url)
            .send()
            .await
            .map(|r| r.status().is_success())
            .unwrap_or(false),
        Err(_) => false,
    }
}

fn find_model(app: &AppHandle, requested: &str) -> Result<PathBuf, String> {
    let p = PathBuf::from(requested);
    if p.is_absolute() {
        return if p.exists() {
            Ok(p)
        } else {
            Err(format!("Файл модели не найден: {}", p.display()))
        };
    }
    let dir = crate::models::models_dir(app);
    let joined = dir.join(requested);
    if joined.exists() {
        return Ok(joined);
    }
    if p.exists() {
        return Ok(p);
    }
    Err(format!("Файл модели не найден: {}", joined.display()))
}

fn resolve_model(app: &AppHandle, s: &settings::Settings, explicit: Option<String>) -> Result<PathBuf, String> {
    if let Some(m) = explicit.filter(|m| !m.trim().is_empty()) {
        return find_model(app, m.trim());
    }
    if let Some(m) = s.active_model.as_ref().filter(|m| !m.trim().is_empty()) {
        return find_model(app, m.trim());
    }
    if let Some(m) = std::env::var("KILN_MODEL").ok().filter(|m| !m.trim().is_empty()) {
        let p = PathBuf::from(&m);
        if p.exists() {
            return Ok(p);
        }
    }
    let home = std::env::var_os("HOME").unwrap_or_default();
    let legacy = PathBuf::from(home).join("models/Qwen3-8B-Q4_K_M.gguf");
    if legacy.exists() {
        return Ok(legacy);
    }
    // Последний шанс — первая модель в папке моделей.
    let dir = crate::models::models_dir(app);
    if let Ok(rd) = std::fs::read_dir(&dir) {
        let mut files: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| {
                p.is_file()
                    && p.extension()
                        .and_then(|e| e.to_str())
                        .map(|e| e.eq_ignore_ascii_case("gguf"))
                        .unwrap_or(false)
            })
            .collect();
        files.sort();
        if let Some(p) = files.into_iter().next() {
            return Ok(p);
        }
    }
    Err(format!(
        "Модель не выбрана. Открой раздел «Модели» и выбери GGUF-файл (папка: {}).",
        dir.display()
    ))
}

fn effective_config(
    _app: &AppHandle,
    s: &settings::Settings,
    model: PathBuf,
) -> Result<RunningConfig, String> {
    let info = gguf::read_info(&model)?;
    let hw = crate::detect_hardware_data();
    let tune_hw = autotune::Hw {
        ram_mb: hw.ram_total_mb,
        vram_mb: hw.gpu_vram_mb,
        threads: hw.cpu_threads,
    };
    let facts = autotune::ModelFacts::from_gguf(&info);
    let plan = autotune::plan(&tune_hw, &facts);

    let n_gpu_layers = s.n_gpu_layers.unwrap_or(plan.n_gpu_layers);
    let ctx_size = s.ctx_size.unwrap_or(plan.ctx_size).clamp(256, 1_048_576);
    let threads = s.threads.unwrap_or(plan.threads).clamp(1, 256);
    let flash_attn = n_gpu_layers > 0 && plan.flash_attn;
    let kv_type = if flash_attn {
        plan.kv_type.clone()
    } else {
        "f16".to_string()
    };

    Ok(RunningConfig {
        model,
        n_gpu_layers,
        ctx_size,
        threads,
        flash_attn,
        kv_type,
    })
}

#[derive(Serialize, Clone, Debug)]
pub struct AutotunePreview {
    pub model: String,
    pub info: gguf::GgufInfo,
    pub plan: autotune::Plan,
    pub effective_n_gpu_layers: i32,
    pub effective_ctx_size: u32,
    pub effective_threads: u32,
    pub overridden: bool,
}

#[tauri::command]
pub fn autotune_preview(app: AppHandle, model_path: Option<String>) -> Result<AutotunePreview, String> {
    let s = settings::load(&app);
    let model = resolve_model(&app, &s, model_path)?;
    let info = gguf::read_info(&model)?;
    let hw = crate::detect_hardware_data();
    let tune_hw = autotune::Hw {
        ram_mb: hw.ram_total_mb,
        vram_mb: hw.gpu_vram_mb,
        threads: hw.cpu_threads,
    };
    let facts = autotune::ModelFacts::from_gguf(&info);
    let plan = autotune::plan(&tune_hw, &facts);
    let effective_n_gpu_layers = s.n_gpu_layers.unwrap_or(plan.n_gpu_layers);
    let effective_ctx_size = s.ctx_size.unwrap_or(plan.ctx_size).clamp(256, 1_048_576);
    let effective_threads = s.threads.unwrap_or(plan.threads).clamp(1, 256);
    let overridden = s.n_gpu_layers.is_some() || s.ctx_size.is_some() || s.threads.is_some();
    Ok(AutotunePreview {
        model: model.display().to_string(),
        info,
        plan,
        effective_n_gpu_layers,
        effective_ctx_size,
        effective_threads,
        overridden,
    })
}

#[tauri::command]
pub fn quant_advice(_app: AppHandle, params_b: f64) -> Result<autotune::QuantAdvice, String> {
    if !(0.1..=1000.0).contains(&params_b) || !params_b.is_finite() {
        return Err("Размер модели должен быть от 0.1 до 1000 млрд параметров".into());
    }
    let hw = crate::detect_hardware_data();
    let tune_hw = autotune::Hw {
        ram_mb: hw.ram_total_mb,
        vram_mb: hw.gpu_vram_mb,
        threads: hw.cpu_threads,
    };
    Ok(autotune::recommend_quant(&tune_hw, params_b))
}

/// Запускает llama-server, если он ещё не работает, и ждёт готовности модели.
#[tauri::command]
pub async fn start_model(
    app: AppHandle,
    state: State<'_, LlmState>,
    model_path: Option<String>,
) -> Result<ServerStatus, String> {
    let s = settings::load(&app);
    let model = resolve_model(&app, &s, model_path)?;
    let desired = effective_config(&app, &s, model.clone())?;

    // Проверяем, жив ли наш дочерний процесс.
    {
        let mut guard = state.child.lock().map_err(|e| e.to_string())?;
        let mut dead = false;
        if let Some(c) = guard.as_mut() {
            match c.try_wait() {
                Ok(None) => {}
                _ => dead = true,
            }
        }
        if dead {
            *guard = None;
        }
        if guard.is_none() {
            if let Ok(mut r) = state.running.lock() {
                *r = None;
            }
        }
    }

    let current = state.running.lock().map_err(|e| e.to_string())?.clone();
    if let Some(cfg) = current {
        if cfg == desired {
            return Ok(ServerStatus {
                running: true,
                owned: true,
                model: Some(cfg.model.display().to_string()),
                port: PORT,
            });
        }
        // Настройки или модель изменились — перезапускаем наш сервер.
        kill_child(&state).await?;
    }

    // Чужой (внешний) llama-server на этом порту не трогаем, просто используем.
    if health_ok().await {
        return Ok(ServerStatus {
            running: true,
            owned: false,
            model: Some(model.display().to_string()),
            port: PORT,
        });
    }

    let dir = resolve_llama_dir(&app);
    let bin = dir.join(if cfg!(windows) { "llama-server.exe" } else { "llama-server" });
    if !bin.exists() {
        return Err(format!("llama-server не найден: {}", bin.display()));
    }

    let mut args: Vec<String> = vec![
        "--model".into(),
        desired.model.display().to_string(),
        "--alias".into(),
        MODEL_ALIAS.into(),
        "--host".into(),
        "127.0.0.1".into(),
        "--port".into(),
        PORT.to_string(),
        "--n-gpu-layers".into(),
        desired.n_gpu_layers.to_string(),
        "--ctx-size".into(),
        desired.ctx_size.to_string(),
        "--threads".into(),
        desired.threads.to_string(),
        "--flash-attn".into(),
        if desired.flash_attn { "on".to_string() } else { "off".to_string() },
        "--jinja".into(),
    ];
    if desired.kv_type == "q8_0" {
        args.extend([
            "--cache-type-k".into(),
            "q8_0".into(),
            "--cache-type-v".into(),
            "q8_0".into(),
        ]);
    }

    let mut cmd = Command::new(&bin);
    if cfg!(target_os = "linux") {
        let ld = match std::env::var("LD_LIBRARY_PATH") {
            Ok(old) if !old.is_empty() => format!("{}:{}", dir.display(), old),
            _ => dir.display().to_string(),
        };
        cmd.env("LD_LIBRARY_PATH", ld);
    }
    let child = cmd
        .args(&args)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| format!("Не удалось запустить llama-server: {e}"))?;

    *state.child.lock().map_err(|e| e.to_string())? = Some(child);

    // Загрузка 8B-модели занимает десятки секунд: ждём до 3 минут.
    for _ in 0..360 {
        {
            let mut guard = state.child.lock().map_err(|e| e.to_string())?;
            if let Some(c) = guard.as_mut() {
                if let Ok(Some(status)) = c.try_wait() {
                    *guard = None;
                    return Err(format!("llama-server завершился сразу: {status}"));
                }
            }
        }
        if health_ok().await {
            *state.running.lock().map_err(|e| e.to_string())? = Some(desired.clone());
            return Ok(ServerStatus {
                running: true,
                owned: true,
                model: Some(desired.model.display().to_string()),
                port: PORT,
            });
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    // Не дождались — гасим процесс, чтобы не висел в памяти.
    stop_child(&state);
    Err("Модель не ответила за 3 минуты".into())
}

#[tauri::command]
pub async fn server_status(state: State<'_, LlmState>) -> Result<ServerStatus, String> {
    let owned = {
        let mut guard = state.child.lock().map_err(|e| e.to_string())?;
        let mut alive = false;
        if let Some(c) = guard.as_mut() {
            if let Ok(None) = c.try_wait() {
                alive = true;
            } else {
                *guard = None;
            }
        }
        alive
    };
    let model = state
        .running
        .lock()
        .map_err(|e| e.to_string())?
        .as_ref()
        .map(|c| c.model.display().to_string());
    Ok(ServerStatus {
        running: health_ok().await,
        owned,
        model,
        port: PORT,
    })
}

/// Синхронно останавливает дочерний llama-server (используется при выходе и удалении модели).
pub fn stop_child(state: &LlmState) {
    if let Ok(mut guard) = state.child.lock() {
        if let Some(c) = guard.as_mut() {
            let _ = c.start_kill();
        }
        *guard = None;
    }
    if let Ok(mut r) = state.running.lock() {
        *r = None;
    }
}

async fn kill_child(state: &LlmState) -> Result<(), String> {
    let child = state.child.lock().map_err(|e| e.to_string())?.take();
    if let Some(mut c) = child {
        let _ = c.kill().await;
    }
    *state.running.lock().map_err(|e| e.to_string())? = None;
    Ok(())
}

#[tauri::command]
pub async fn stop_model(state: State<'_, LlmState>) -> Result<(), String> {
    kill_child(&state).await
}

#[tauri::command]
pub fn stop_generation(state: State<'_, LlmState>) {
    state.cancel.store(true, Ordering::SeqCst);
}

#[tauri::command]
pub fn confirm_tool(
    state: State<'_, LlmState>,
    request_id: String,
    approved: bool,
) -> Result<(), String> {
    let tx = state
        .pending
        .lock()
        .map_err(|e| e.to_string())?
        .remove(&request_id);
    match tx {
        Some(tx) => tx
            .send(approved)
            .map_err(|_| "Запрос уже закрыт".to_string()),
        None => Err("Запрос не найден или уже обработан".to_string()),
    }
}

impl LlmState {
    /// Просит пользователя подтвердить действие в UI и ждёт ответа.
    pub(crate) async fn ask_confirm(
        &self,
        app: &AppHandle,
        chat_id: &str,
        command: &str,
        description: &str,
    ) -> bool {
        let request_id = format!(
            "confirm-{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let (tx, mut rx) = tokio::sync::oneshot::channel();
        match self.pending.lock() {
            Ok(mut map) => {
                map.insert(request_id.clone(), tx);
            }
            Err(_) => return false,
        }
        let _ = app.emit(
            "tool-confirm",
            ConfirmEvent {
                id: chat_id.to_string(),
                request_id: request_id.clone(),
                command: command.to_string(),
                description: description.to_string(),
            },
        );
        let mut approved = false;
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            if self.cancel.load(Ordering::SeqCst) || Instant::now() >= deadline {
                break;
            }
            match tokio::time::timeout(Duration::from_millis(150), &mut rx).await {
                Ok(Ok(v)) => {
                    approved = v;
                    break;
                }
                Ok(Err(_)) => break,
                Err(_) => continue,
            }
        }
        if let Ok(mut map) = self.pending.lock() {
            map.remove(&request_id);
        }
        let _ = app.emit("tool-confirm-closed", ConfirmClosedEvent { request_id });
        approved
    }
}

fn current_model_name(state: &LlmState, app: &AppHandle) -> String {
    if let Ok(r) = state.running.lock() {
        if let Some(c) = r.as_ref() {
            return c.model.display().to_string();
        }
    }
    if let Some(m) = settings::load(app).active_model {
        return m;
    }
    MODEL_ALIAS.to_string()
}

fn short(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

struct ToolCallAcc {
    id: String,
    name: String,
    arguments: String,
}

struct StreamOutcome {
    content: String,
    tool_calls: Vec<ToolCall>,
    tokens: u64,
    seconds: f64,
    cancelled: bool,
}

fn finalize_calls(calls: Vec<ToolCallAcc>) -> Vec<ToolCall> {
    calls
        .into_iter()
        .enumerate()
        .filter(|(_, c)| !c.name.trim().is_empty())
        .map(|(i, c)| ToolCall {
            id: if c.id.is_empty() {
                format!("call_{i}")
            } else {
                c.id
            },
            name: c.name.trim().to_string(),
            arguments: c.arguments,
        })
        .collect()
}

fn elapsed_seconds(tokens: u64, first_token: Option<Instant>, started: Instant) -> f64 {
    if tokens > 1 {
        first_token
            .map(|t| t.elapsed().as_secs_f64())
            .unwrap_or(0.0)
    } else if tokens == 1 {
        started.elapsed().as_secs_f64()
    } else {
        0.0
    }
}

/// Один запрос к llama-server со стримингом. Умеет собирать и текстовый ответ,
/// и потоковые tool_calls (OpenAI-совместимый формат).
async fn stream_attempt(
    app: &AppHandle,
    id: &str,
    messages: Vec<Value>,
    tools: Option<&Vec<Value>>,
    temperature: f32,
    cancel: &AtomicBool,
) -> Result<StreamOutcome, String> {
    let started = Instant::now();
    let mut body = json!({
        "model": MODEL_ALIAS,
        "messages": messages,
        "stream": true,
        "temperature": temperature,
    });
    if let Some(t) = tools {
        body["tools"] = Value::Array(t.clone());
        body["tool_choice"] = json!("auto");
    }

    let resp = client()
        .post(format!("http://127.0.0.1:{PORT}/v1/chat/completions"))
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("Нет связи с моделью: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!("Модель ответила кодом {}", resp.status()));
    }

    let mut stream = resp.bytes_stream();
    let mut buf: Vec<u8> = Vec::new();
    let mut tokens: u64 = 0;
    let mut first_token: Option<Instant> = None;
    let mut content = String::new();
    let mut calls: Vec<ToolCallAcc> = Vec::new();

    'outer: loop {
        if cancel.load(Ordering::SeqCst) {
            return Ok(StreamOutcome {
                content,
                tool_calls: finalize_calls(calls),
                tokens,
                seconds: elapsed_seconds(tokens, first_token, started),
                cancelled: true,
            });
        }
        let next = match tokio::time::timeout(Duration::from_millis(80), stream.next()).await {
            Err(_) => continue,
            Ok(n) => n,
        };
        let Some(chunk) = next else {
            break;
        };
        let chunk = chunk.map_err(|e| format!("Обрыв потока: {e}"))?;
        buf.extend_from_slice(&chunk);

        while let Some(pos) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=pos).collect();
            let line = String::from_utf8_lossy(&line);
            let Some(data) = line.trim().strip_prefix("data:") else {
                continue;
            };
            let data = data.trim();
            if data == "[DONE]" {
                break 'outer;
            }
            let Ok(v) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            let delta = &v["choices"][0]["delta"];
            if let Some(r) = delta["reasoning_content"].as_str() {
                if !r.is_empty() {
                    if first_token.is_none() {
                        first_token = Some(Instant::now());
                    }
                    tokens += 1;
                    let _ = app.emit(
                        "chat-reasoning",
                        ReasoningEvent {
                            id: id.to_string(),
                            delta: r.to_string(),
                        },
                    );
                }
            }
            if let Some(c) = delta["content"].as_str() {
                if !c.is_empty() {
                    if first_token.is_none() {
                        first_token = Some(Instant::now());
                    }
                    tokens += 1;
                    content.push_str(c);
                    let _ = app.emit(
                        "chat-token",
                        TokenEvent {
                            id: id.to_string(),
                            delta: c.to_string(),
                        },
                    );
                }
            }
            if let Some(arr) = delta["tool_calls"].as_array() {
                for item in arr {
                    let idx = item["index"].as_u64().unwrap_or(0) as usize;
                    while calls.len() <= idx {
                        calls.push(ToolCallAcc {
                            id: String::new(),
                            name: String::new(),
                            arguments: String::new(),
                        });
                    }
                    let call = &mut calls[idx];
                    if let Some(cid) = item["id"].as_str() {
                        if !cid.is_empty() && call.id.is_empty() {
                            call.id = cid.to_string();
                        }
                    }
                    if let Some(name) = item["function"]["name"].as_str() {
                        if !name.is_empty() {
                            if call.name.is_empty() {
                                call.name = name.to_string();
                            } else if call.name != name && !call.name.contains(name) {
                                call.name.push_str(name);
                            }
                            if first_token.is_none() {
                                first_token = Some(Instant::now());
                            }
                            tokens += 1;
                        }
                    }
                    if let Some(args) = item["function"]["arguments"].as_str() {
                        if !args.is_empty() {
                            call.arguments.push_str(args);
                            if first_token.is_none() {
                                first_token = Some(Instant::now());
                            }
                            tokens += 1;
                        }
                    }
                }
            }
        }
    }

    Ok(StreamOutcome {
        content,
        tool_calls: finalize_calls(calls),
        tokens,
        seconds: elapsed_seconds(tokens, first_token, started),
        cancelled: false,
    })
}

/// Стримит ответ модели. Если включены инструменты — запускает цикл агента:
/// рассуждение → вызов инструмента → наблюдение → повтор (до 8 шагов).
#[tauri::command]
pub async fn chat_stream(
    app: AppHandle,
    state: State<'_, LlmState>,
    id: String,
    messages: Vec<ChatMsg>,
    mcp_servers: Option<Vec<crate::mcp::McpSpec>>,
    mcp: State<'_, crate::mcp::McpRegistry>,
) -> Result<ChatResult, String> {
    state.cancel.store(false, Ordering::SeqCst);
    let cancel = state.cancel.clone();
    let s = settings::load(&app);
    let model_name = current_model_name(&state, &app);

    let mut history: Vec<Value> = messages
        .iter()
        .map(|m| json!({ "role": m.role, "content": m.content }))
        .collect();
    // Без списка серверов (например, генерация названия чата) инструменты не даём.
    let plain = mcp_servers.is_none();
    let mut tools = if !plain && s.tools_enabled {
        crate::tools::definitions(&s)
    } else {
        Vec::new()
    };
    let (mcp_tools, mcp_notes) = match &mcp_servers {
        Some(specs) => mcp.tools_for(specs).await,
        None => (Vec::new(), Vec::new()),
    };
    for note in &mcp_notes {
        let _ = app.emit(
            "agent-step",
            AgentStepEvent {
                id: id.clone(),
                step: note.clone(),
            },
        );
    }
    tools.extend(crate::mcp::definitions(&mcp_tools));

    let fail = |app: &AppHandle, id: &str, msg: String| {
        let _ = app.emit(
            "chat-error",
            ErrorEvent {
                id: id.to_string(),
                message: msg.clone(),
            },
        );
    };

    let mut total_tokens: u64 = 0;
    let mut total_seconds: f64 = 0.0;
    let mut cancelled = false;

    if tools.is_empty() {
        match stream_attempt(&app, &id, history, None, s.temperature, &cancel).await {
            Ok(out) => {
                total_tokens = out.tokens;
                total_seconds = out.seconds;
                cancelled = out.cancelled;
            }
            Err(msg) => {
                fail(&app, &id, msg.clone());
                return Err(msg);
            }
        }
    } else {
        let mut limit_hit = false;
        for step in 0..MAX_AGENT_STEPS {
            if cancel.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            let out = match stream_attempt(
                &app,
                &id,
                history.clone(),
                Some(&tools),
                s.temperature,
                &cancel,
            )
            .await
            {
                Ok(o) => o,
                Err(msg) => {
                    fail(&app, &id, msg.clone());
                    return Err(msg);
                }
            };
            total_tokens += out.tokens;
            total_seconds += out.seconds;
            if out.cancelled || cancel.load(Ordering::SeqCst) {
                cancelled = true;
                break;
            }
            if out.tool_calls.is_empty() {
                break;
            }

            let calls_json: Vec<Value> = out
                .tool_calls
                .iter()
                .map(|tc| {
                    json!({
                        "id": tc.id,
                        "type": "function",
                        "function": { "name": tc.name, "arguments": tc.arguments }
                    })
                })
                .collect();
            let assistant_content = if out.content.is_empty() {
                Value::Null
            } else {
                Value::String(out.content.clone())
            };
            history.push(json!({
                "role": "assistant",
                "content": assistant_content,
                "tool_calls": calls_json
            }));

            for tc in &out.tool_calls {
                if cancel.load(Ordering::SeqCst) {
                    cancelled = true;
                    break;
                }
                let _ = app.emit(
                    "agent-step",
                    AgentStepEvent {
                        id: id.clone(),
                        step: format!(
                            "Вызов инструмента {}({})",
                            tc.name,
                            short(tc.arguments.trim(), 300)
                        ),
                    },
                );
                let observation_res = match mcp_tools.iter().find(|t| t.exposed == tc.name) {
                    Some(t) => run_mcp_tool(&app, &state, &mcp, &id, t, &tc.arguments).await,
                    None => crate::tools::execute(&app, &state, &id, tc, &s).await,
                };
                let observation = match observation_res {
                    Ok(text) => text,
                    Err(e) => format!(
                        "Ошибка инструмента: {e}. Исправь аргументы и попробуй снова, либо ответь без инструмента."
                    ),
                };
                if cancel.load(Ordering::SeqCst) {
                    cancelled = true;
                    break;
                }
                let _ = app.emit(
                    "agent-step",
                    AgentStepEvent {
                        id: id.clone(),
                        step: format!("Наблюдение: {}", short(&observation, 500)),
                    },
                );
                history.push(json!({
                    "role": "tool",
                    "tool_call_id": tc.id,
                    "content": observation
                }));
            }
            if cancelled {
                break;
            }
            if step + 1 == MAX_AGENT_STEPS {
                limit_hit = true;
            }
        }
        if limit_hit && !cancelled {
            let msg = format!("Лимит шагов агента ({MAX_AGENT_STEPS}) исчерпан");
            let _ = app.emit(
                "agent-step",
                AgentStepEvent {
                    id: id.clone(),
                    step: msg.clone(),
                },
            );
            fail(&app, &id, msg.clone());
            return Err(msg);
        }
    }

    let tokens_per_second = if total_seconds > 0.0 {
        total_tokens as f64 / total_seconds
    } else {
        0.0
    };
    let res = ChatResult {
        cancelled,
        tokens: total_tokens,
        seconds: total_seconds,
        tokens_per_second,
        model: model_name,
    };
    let _ = app.emit(
        "chat-done",
        DoneEvent {
            id,
            cancelled,
            tokens: res.tokens,
            seconds: res.seconds,
            tokens_per_second: res.tokens_per_second,
            model: res.model.clone(),
        },
    );
    Ok(res)
}

/// Вызов инструмента MCP-сервера: требует подтверждения пользователя.
async fn run_mcp_tool(
    app: &AppHandle,
    state: &LlmState,
    mcp: &crate::mcp::McpRegistry,
    chat_id: &str,
    tool: &crate::mcp::McpTool,
    raw_args: &str,
) -> Result<String, String> {
    let args: Value = if raw_args.trim().is_empty() {
        json!({})
    } else {
        serde_json::from_str(raw_args).map_err(|e| format!("аргументы должны быть JSON: {e}"))?
    };
    let approved = state
        .ask_confirm(
            app,
            chat_id,
            &format!("{}: {} {}", tool.server, tool.tool, short(raw_args.trim(), 300)),
            "Модель вызывает инструмент подключённого MCP-сервера.",
        )
        .await;
    if !approved {
        return Err("пользователь отклонил вызов инструмента".into());
    }
    mcp.call(&tool.server, &tool.tool, args).await
}

/// Останавливает llama-server при выходе из приложения.
pub fn shutdown(app: &AppHandle) {
    if let Some(state) = app.try_state::<LlmState>() {
        stop_child(&state);
    }
    if let Some(reg) = app.try_state::<crate::mcp::McpRegistry>() {
        reg.shutdown_now();
    }
}
