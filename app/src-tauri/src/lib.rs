pub mod autotune;
pub mod gguf;
pub mod llm;
pub mod mcp;
pub mod models;
pub mod settings;
pub mod sha256;
pub mod tools;

use serde::Serialize;
use std::process::Command;

#[derive(Serialize, Clone, Debug)]
pub struct Hardware {
    pub cpu_model: String,
    pub cpu_threads: usize,
    pub ram_total_mb: u64,
    pub gpu_name: Option<String>,
    pub gpu_vram_mb: Option<u64>,
}

fn cpu_model() -> String {
    std::fs::read_to_string("/proc/cpuinfo")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("model name"))
                .and_then(|l| l.split(':').nth(1))
                .map(|v| v.trim().to_string())
        })
        .unwrap_or_else(|| "unknown".into())
}

fn ram_total_mb() -> u64 {
    std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|s| {
            s.lines()
                .find(|l| l.starts_with("MemTotal"))
                .and_then(|l| l.split_whitespace().nth(1))
                .and_then(|v| v.parse::<u64>().ok())
        })
        .map(|kb| kb / 1024)
        .unwrap_or(0)
}

fn nvidia_gpu() -> (Option<String>, Option<u64>) {
    let out = Command::new("nvidia-smi")
        .args(["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"])
        .output();
    match out {
        Ok(o) if o.status.success() => {
            let text = String::from_utf8_lossy(&o.stdout);
            let line = text.lines().next().unwrap_or("");
            let mut parts = line.split(',').map(|p| p.trim());
            let name = parts.next().map(|s| s.to_string());
            let vram = parts.next().and_then(|v| v.parse::<u64>().ok());
            (name, vram)
        }
        _ => (None, None),
    }
}

pub fn detect_hardware_data() -> Hardware {
    let (gpu_name, gpu_vram_mb) = nvidia_gpu();
    Hardware {
        cpu_model: cpu_model(),
        cpu_threads: std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
        ram_total_mb: ram_total_mb(),
        gpu_name,
        gpu_vram_mb,
    }
}

#[tauri::command]
fn detect_hardware() -> Hardware {
    detect_hardware_data()
}

// Читает навык: путь к папке (берётся SKILL.md) или к файлу. Ограничен по размеру.
#[tauri::command]
fn read_skill(path: String) -> Result<String, String> {
    let expanded = match path.strip_prefix("~/") {
        Some(rest) => match std::env::var_os("HOME") {
            Some(home) => std::path::PathBuf::from(home).join(rest),
            None => std::path::PathBuf::from(&path),
        },
        None => std::path::PathBuf::from(&path),
    };
    let file = if expanded.is_dir() { expanded.join("SKILL.md") } else { expanded };
    let text = std::fs::read_to_string(&file).map_err(|e| format!("{}: {}", file.display(), e))?;
    const LIMIT: usize = 40_000;
    if text.chars().count() > LIMIT {
        let cut: String = text.chars().take(LIMIT).collect();
        Ok(format!("{cut}\n…(обрезано)"))
    } else {
        Ok(text)
    }
}

pub fn run() {
    // На Linux с NVIDIA + Wayland WebKitGTK часто рисует пустое белое окно:
    // DMA-BUF рендерер и аппаратная композиция конфликтуют с проприетарным драйвером.
    // Отключаем оба, если пользователь не задал переменные сам. Должно быть выставлено до старта webview.
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
        if std::env::var_os("WEBKIT_DISABLE_COMPOSITING_MODE").is_none() {
            std::env::set_var("WEBKIT_DISABLE_COMPOSITING_MODE", "1");
        }
    }

    let app = tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .manage(llm::LlmState::default())
        .manage(mcp::McpRegistry::default())
        .manage(models::DownloadState::default())
        .invoke_handler(tauri::generate_handler![
            detect_hardware,
            read_skill,
            settings::get_settings,
            settings::save_settings,
            models::get_paths,
            models::list_models,
            models::delete_model,
            models::verify_model,
            models::start_download,
            models::pause_download,
            models::cancel_download,
            llm::autotune_preview,
            llm::quant_advice,
            llm::start_model,
            llm::stop_model,
            llm::server_status,
            llm::stop_generation,
            llm::confirm_tool,
            llm::chat_stream
        ])
        .on_window_event(|window, event| {
            // Закрытие окна выгружает модель: llama-server, который запустил Kiln, останавливается.
            if let tauri::WindowEvent::CloseRequested { .. } = event {
                use tauri::Manager;
                if let Some(state) = window.app_handle().try_state::<llm::LlmState>() {
                    llm::stop_child(&state);
                }
            }
        })
        .build(tauri::generate_context!())
        .expect("error while building Kiln");

    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            llm::shutdown(handle);
        }
    });
}
