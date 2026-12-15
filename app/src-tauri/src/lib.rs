pub mod llm;

use serde::Serialize;
use std::process::Command;

#[derive(Serialize)]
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

#[tauri::command]
fn detect_hardware() -> Hardware {
    let (gpu_name, gpu_vram_mb) = nvidia_gpu();
    Hardware {
        cpu_model: cpu_model(),
        cpu_threads: std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1),
        ram_total_mb: ram_total_mb(),
        gpu_name,
        gpu_vram_mb,
    }
}

pub fn run() {
    // На Linux с NVIDIA + Wayland WebKitGTK часто рисует пустое белое окно из-за DMA-BUF рендера.
    // Отключаем его, если пользователь не задал переменную сам. Должно быть выставлено до старта webview.
    #[cfg(target_os = "linux")]
    {
        if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none() {
            std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
        }
    }

    let app = tauri::Builder::default()
        .manage(llm::LlmState::default())
        .invoke_handler(tauri::generate_handler![
            detect_hardware,
            llm::start_model,
            llm::stop_model,
            llm::stop_generation,
            llm::chat_stream
        ])
        .build(tauri::generate_context!())
        .expect("error while building Kiln");

    app.run(|handle, event| {
        if let tauri::RunEvent::Exit = event {
            llm::shutdown(handle);
        }
    });
}
