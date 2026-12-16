//! MCP-клиент (Model Context Protocol) поверх stdio: запускает серверы из каталога,
//! получает список инструментов и вызывает их. Протокол JSON-RPC, одно сообщение на строку.

use std::collections::HashMap;
use std::process::Stdio;
use std::time::Duration;

use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::Mutex;

const PROTOCOL_VERSION: &str = "2024-11-05";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_RESULT_CHARS: usize = 20_000;

/// Сервер из каталога: имя (для интерфейса) и команда запуска.
#[derive(Deserialize, Clone, Debug)]
pub struct McpSpec {
    pub name: String,
    pub command: String,
}

/// Инструмент сервера, открытый модели под безопасным именем.
#[derive(Clone, Debug)]
pub struct McpTool {
    pub exposed: String,
    pub server: String,
    pub tool: String,
    pub description: String,
    pub schema: Value,
}

struct Client {
    // Держим дескриптор процесса: при сбросе клиента процесс завершается (kill_on_drop).
    #[allow(dead_code)]
    child: Child,
    stdin: ChildStdin,
    stdout: BufReader<ChildStdout>,
    next_id: u64,
    tools: Vec<(String, String, Value)>,
}

/// Запущенные MCP-серверы, по имени из каталога.
#[derive(Default)]
pub struct McpRegistry {
    clients: Mutex<HashMap<String, Client>>,
}

impl Client {
    async fn start(command: &str) -> Result<Self, String> {
        let parts = crate::tools::split_command(command)?;
        let mut cmd = Command::new(&parts[0]);
        cmd.args(&parts[1..])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let mut child = cmd
            .spawn()
            .map_err(|e| format!("не удалось запустить `{}`: {e}", parts[0]))?;
        let stdin = child.stdin.take().ok_or("нет доступа к stdin сервера")?;
        let stdout = BufReader::new(child.stdout.take().ok_or("нет доступа к stdout сервера")?);
        Ok(Self {
            child,
            stdin,
            stdout,
            next_id: 1,
            tools: Vec::new(),
        })
    }

    async fn send(&mut self, msg: &Value) -> Result<(), String> {
        let mut line = msg.to_string();
        line.push('\n');
        self.stdin
            .write_all(line.as_bytes())
            .await
            .map_err(|e| format!("запись: {e}"))?;
        self.stdin.flush().await.map_err(|e| format!("запись: {e}"))
    }

    async fn request(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        self.send(&json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params }))
            .await?;
        let stdout = &mut self.stdout;
        let read = async move {
            loop {
                let mut line = String::new();
                let n = stdout
                    .read_line(&mut line)
                    .await
                    .map_err(|e| format!("чтение: {e}"))?;
                if n == 0 {
                    return Err("сервер закрыл соединение".to_string());
                }
                let Ok(msg) = serde_json::from_str::<Value>(line.trim()) else {
                    continue;
                };
                // Уведомления и ответы на чужие запросы пропускаем.
                if msg.get("id").and_then(Value::as_u64) != Some(id) {
                    continue;
                }
                if let Some(err) = msg.get("error") {
                    let text = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("ошибка сервера");
                    return Err(text.to_string());
                }
                return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
            }
        };
        tokio::time::timeout(REQUEST_TIMEOUT, read).await.map_err(|_| {
            format!(
                "сервер не ответил на `{method}` за {} с",
                REQUEST_TIMEOUT.as_secs()
            )
        })?
    }

    async fn init(&mut self) -> Result<(), String> {
        self.request(
            "initialize",
            json!({
                "protocolVersion": PROTOCOL_VERSION,
                "capabilities": {},
                "clientInfo": { "name": "kiln", "version": env!("CARGO_PKG_VERSION") }
            }),
        )
        .await?;
        self.send(&json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }))
            .await?;
        let res = self.request("tools/list", json!({})).await?;
        self.tools = res
            .get("tools")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|t| {
                        let name = t.get("name")?.as_str()?.to_string();
                        let desc = t
                            .get("description")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let schema = t
                            .get("inputSchema")
                            .cloned()
                            .filter(Value::is_object)
                            .unwrap_or_else(|| json!({ "type": "object", "properties": {} }));
                        Some((name, desc, schema))
                    })
                    .collect()
            })
            .unwrap_or_default();
        Ok(())
    }

    async fn call(&mut self, tool: &str, args: Value) -> Result<String, String> {
        let res = self
            .request("tools/call", json!({ "name": tool, "arguments": args }))
            .await?;
        let is_error = res.get("isError").and_then(Value::as_bool).unwrap_or(false);
        let text = res
            .get("content")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|i| i.get("text").and_then(Value::as_str))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default();
        let text = if text.is_empty() { res.to_string() } else { text };
        let text = truncate(&text);
        if is_error {
            Err(text)
        } else {
            Ok(text)
        }
    }
}

fn truncate(s: &str) -> String {
    if s.chars().count() <= MAX_RESULT_CHARS {
        return s.to_string();
    }
    let mut out: String = s.chars().take(MAX_RESULT_CHARS).collect();
    out.push_str("\n…(обрезано)");
    out
}

fn sanitize(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// Имя инструмента для модели: только латиница, цифры, `_` и `-`, не длиннее 64 символов.
pub fn exposed_name(server: &str, tool: &str) -> String {
    let mut n = format!("mcp_{}_{}", sanitize(server), sanitize(tool));
    n.truncate(64);
    n
}

/// Описания инструментов в формате OpenAI function calling.
pub fn definitions(tools: &[McpTool]) -> Vec<Value> {
    tools
        .iter()
        .map(|t| {
            json!({
                "type": "function",
                "function": {
                    "name": t.exposed,
                    "description": format!("[{}] {}", t.server, t.description),
                    "parameters": t.schema,
                }
            })
        })
        .collect()
}

impl McpRegistry {
    /// Приводит запущенные серверы в соответствие со списком: запускает новые, останавливает лишние.
    /// Возвращает инструменты и заметки об ошибках запуска.
    pub async fn tools_for(&self, specs: &[McpSpec]) -> (Vec<McpTool>, Vec<String>) {
        let mut tools = Vec::new();
        let mut notes = Vec::new();
        let mut map = self.clients.lock().await;
        map.retain(|name, _| specs.iter().any(|s| &s.name == name));
        for spec in specs {
            if !map.contains_key(&spec.name) {
                let mut client = match Client::start(&spec.command).await {
                    Ok(c) => c,
                    Err(e) => {
                        notes.push(format!("MCP-сервер «{}» не запустился: {e}", spec.name));
                        continue;
                    }
                };
                if let Err(e) = client.init().await {
                    notes.push(format!("MCP-сервер «{}» не ответил: {e}", spec.name));
                    continue;
                }
                map.insert(spec.name.clone(), client);
            }
            if let Some(client) = map.get(&spec.name) {
                for (name, description, schema) in &client.tools {
                    tools.push(McpTool {
                        exposed: exposed_name(&spec.name, name),
                        server: spec.name.clone(),
                        tool: name.clone(),
                        description: description.clone(),
                        schema: schema.clone(),
                    });
                }
            }
        }
        (tools, notes)
    }

    pub async fn call(&self, server: &str, tool: &str, args: Value) -> Result<String, String> {
        let mut map = self.clients.lock().await;
        let client = map
            .get_mut(server)
            .ok_or_else(|| format!("сервер `{server}` не запущен"))?;
        client.call(tool, args).await
    }

    /// Останавливает все серверы (при выходе из приложения).
    pub fn shutdown_now(&self) {
        if let Ok(mut map) = self.clients.try_lock() {
            map.clear();
        }
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    const FAKE_SERVER: &str = r#"
import json, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    method = msg["method"]
    if method == "initialize":
        result = {"protocolVersion": "2024-11-05", "capabilities": {}, "serverInfo": {"name": "fake", "version": "0"}}
    elif method == "tools/list":
        result = {"tools": [{"name": "echo", "description": "Повторяет текст", "inputSchema": {"type": "object", "properties": {"text": {"type": "string"}}}}]}
    elif method == "tools/call":
        text = msg["params"]["arguments"].get("text", "")
        result = {"content": [{"type": "text", "text": "echo: " + text}]}
    else:
        result = {}
    sys.stdout.write(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}) + "\n")
    sys.stdout.flush()
"#;

    #[test]
    fn names_are_safe_for_models() {
        assert_eq!(exposed_name("my server", "read.file"), "mcp_my_server_read_file");
        assert!(exposed_name(&"x".repeat(100), "y").len() <= 64);
    }

    #[test]
    fn talks_to_stdio_server() {
        let path = std::env::temp_dir().join(format!("kiln_fake_mcp_{}.py", std::process::id()));
        std::fs::write(&path, FAKE_SERVER).unwrap();
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let reg = McpRegistry::default();
            let specs = vec![McpSpec {
                name: "fake".into(),
                command: format!("python3 \"{}\"", path.display()),
            }];
            let (tools, notes) = reg.tools_for(&specs).await;
            assert!(notes.is_empty(), "{notes:?}");
            assert_eq!(tools.len(), 1);
            assert_eq!(tools[0].exposed, "mcp_fake_echo");
            let out = reg.call("fake", "echo", json!({ "text": "привет" })).await.unwrap();
            assert_eq!(out, "echo: привет");
            // Пустой список останавливает серверы.
            let (_, notes) = reg.tools_for(&[]).await;
            assert!(notes.is_empty());
            assert!(reg.call("fake", "echo", json!({})).await.is_err());
        });
        let _ = std::fs::remove_file(&path);
    }
}
