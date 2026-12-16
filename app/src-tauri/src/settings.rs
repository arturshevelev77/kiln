//! Настройки приложения: хранятся в JSON в папке конфигурации Tauri.

use std::path::PathBuf;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

pub const DEFAULT_SYSTEM_PROMPT: &str =
    "Ты помогаешь пользователю в приложении Kiln. Отвечай на языке пользователя.";

pub fn default_system_prompt() -> String {
    DEFAULT_SYSTEM_PROMPT.to_string()
}

fn default_temperature() -> f32 {
    0.7
}

fn default_theme() -> String {
    "dark".into()
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(default)]
pub struct Settings {
    /// Папка с моделями. None — выбирается автоматически.
    pub models_dir: Option<String>,
    /// Модель, которую запускает start_model по умолчанию (полный путь или имя файла).
    pub active_model: Option<String>,
    /// Ручная правка автоподбора: число слоёв на GPU (None — авто).
    pub n_gpu_layers: Option<i32>,
    /// Ручная правка автоподбора: размер контекста (None — авто).
    pub ctx_size: Option<u32>,
    /// Ручная правка автоподбора: число потоков CPU (None — авто).
    pub threads: Option<u32>,
    /// Температура сэмплирования.
    pub temperature: f32,
    /// Системный промпт.
    pub system_prompt: String,
    /// Тема интерфейса: dark, light или system.
    pub theme: String,
    /// Разрешить агенту вызывать инструменты.
    pub tools_enabled: bool,
    /// Разрешить веб-поиск (инструмент web_search).
    pub web_search_enabled: bool,
    /// Разрешить чтение веб-страниц (инструмент web_fetch).
    pub web_fetch_enabled: bool,
    /// Разрешить выполнение команд из allowlist (инструмент shell).
    pub shell_enabled: bool,
    /// Allowlist команд для shell-инструмента (первое слово команды).
    pub shell_allowlist: Vec<String>,
    /// Папка с бинарником llama-server. None — стандартная.
    pub llama_dir: Option<String>,
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            models_dir: None,
            active_model: None,
            n_gpu_layers: None,
            ctx_size: None,
            threads: None,
            temperature: default_temperature(),
            system_prompt: default_system_prompt(),
            theme: default_theme(),
            tools_enabled: false,
            web_search_enabled: true,
            web_fetch_enabled: true,
            shell_enabled: false,
            shell_allowlist: vec![
                "ls".into(),
                "pwd".into(),
                "uname".into(),
                "df".into(),
                "free".into(),
                "date".into(),
                "whoami".into(),
                "echo".into(),
                "cat".into(),
                "head".into(),
                "tail".into(),
                "wc".into(),
            ],
            llama_dir: None,
        }
    }
}

pub fn validate(s: &Settings) -> Result<(), String> {
    if !(0.0..=2.0).contains(&s.temperature) || !s.temperature.is_finite() {
        return Err("Температура должна быть от 0 до 2".into());
    }
    if let Some(ctx) = s.ctx_size {
        if !(256..=1_048_576).contains(&ctx) {
            return Err("Размер контекста должен быть от 256 до 1048576".into());
        }
    }
    if let Some(threads) = s.threads {
        if !(1..=256).contains(&threads) {
            return Err("Число потоков должно быть от 1 до 256".into());
        }
    }
    if let Some(layers) = s.n_gpu_layers {
        if !(0..=1000).contains(&layers) {
            return Err("Число слоёв GPU должно быть от 0 до 1000".into());
        }
    }
    if !matches!(s.theme.as_str(), "dark" | "light" | "system") {
        return Err("Неизвестная тема".into());
    }
    if s.system_prompt.len() > 32_000 {
        return Err("Системный промпт слишком длинный".into());
    }
    Ok(())
}

fn file(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|d| d.join("settings.json"))
        .map_err(|e| e.to_string())
}

pub fn load(app: &AppHandle) -> Settings {
    file(app)
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|s| serde_json::from_str(&s).ok())
        .map(|mut s: Settings| {
            // Пустая строка там, где ждём None, ведёт себя как «авто».
            if s.models_dir.as_deref() == Some("") {
                s.models_dir = None;
            }
            if s.active_model.as_deref() == Some("") {
                s.active_model = None;
            }
            if s.llama_dir.as_deref() == Some("") {
                s.llama_dir = None;
            }
            s
        })
        .unwrap_or_default()
}

pub fn save(app: &AppHandle, s: &Settings) -> Result<(), String> {
    validate(s)?;
    let p = file(app)?;
    if let Some(dir) = p.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    let json = serde_json::to_string_pretty(s).map_err(|e| e.to_string())?;
    // Пишем во временный файл и переименовываем, чтобы не получить полуфайл при сбое.
    let tmp = p.with_extension("json.tmp");
    std::fs::write(&tmp, json).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, &p).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_settings(app: AppHandle) -> Settings {
    load(&app)
}

#[tauri::command]
pub fn save_settings(app: AppHandle, settings: Settings) -> Result<Settings, String> {
    let mut s = settings;
    if s.models_dir.as_deref() == Some("") {
        s.models_dir = None;
    }
    if s.active_model.as_deref() == Some("") {
        s.active_model = None;
    }
    if s.llama_dir.as_deref() == Some("") {
        s.llama_dir = None;
    }
    if s.system_prompt.trim().is_empty() {
        s.system_prompt = default_system_prompt();
    }
    save(&app, &s)?;
    Ok(s)
}
