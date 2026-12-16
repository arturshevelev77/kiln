//! Интеграционный тест: запускает llama-server с моделью и проверяет ответ на один запрос.
//! Нужны переменные окружения KILN_LLAMA_SERVER (путь к бинарнику llama-server)
//! и KILN_TEST_MODEL (файл .gguf). Без них тест пропускается, поэтому в CI он проходит всегда.

use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

#[test]
fn llama_server_answers_a_chat_request() {
    let (Ok(bin), Ok(model)) = (
        std::env::var("KILN_LLAMA_SERVER"),
        std::env::var("KILN_TEST_MODEL"),
    ) else {
        eprintln!("пропуск: задайте KILN_LLAMA_SERVER и KILN_TEST_MODEL");
        return;
    };

    let port = 18081;
    let mut child = Command::new(&bin)
        .args(["-m", &model, "--port", &port.to_string(), "-ngl", "0", "-c", "512"])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("не удалось запустить llama-server");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .expect("runtime");

    let result: Result<String, String> = rt.block_on(async {
        let client = reqwest::Client::new();
        let base = format!("http://127.0.0.1:{port}");

        let deadline = Instant::now() + Duration::from_secs(180);
        loop {
            if let Ok(r) = client.get(format!("{base}/health")).send().await {
                if r.status().is_success() {
                    break;
                }
            }
            if Instant::now() > deadline {
                return Err("llama-server не поднялся за 180 с".to_string());
            }
            tokio::time::sleep(Duration::from_millis(500)).await;
        }

        let body = serde_json::json!({
            "messages": [{ "role": "user", "content": "Ответь одним словом: привет" }],
            "max_tokens": 96,
            "temperature": 0
        });
        let resp: serde_json::Value = client
            .post(format!("{base}/v1/chat/completions"))
            .json(&body)
            .send()
            .await
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;

        // Qwen3 может сначала выдать рассуждение (reasoning_content) и не успеть до ответа.
        let msg = &resp["choices"][0]["message"];
        let text = msg["content"].as_str().unwrap_or("").trim();
        let reasoning = msg["reasoning_content"].as_str().unwrap_or("").trim();
        if !text.is_empty() {
            Ok(text.to_string())
        } else if !reasoning.is_empty() {
            Ok(reasoning.to_string())
        } else {
            Err(format!("пустой ответ: {resp}"))
        }
    });

    let _ = child.kill();
    let _ = child.wait();
    let text = result.expect("запрос к llama-server");
    assert!(!text.trim().is_empty());
}
