//! Инструменты агента: веб-поиск, чтение страниц и shell из allowlist.
//! Каждый вызов shell требует подтверждения пользователя в UI.

use std::process::Stdio;
use std::time::Duration;

use futures_util::StreamExt;
use serde_json::{json, Value};
use tauri::AppHandle;

use crate::llm::LlmState;
use crate::settings::Settings;

#[derive(Clone, Debug)]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: String,
}

/// Описания инструментов в формате OpenAI function calling.
pub fn definitions(s: &Settings) -> Vec<Value> {
    let mut defs = Vec::new();
    if s.web_search_enabled {
        defs.push(json!({
            "type": "function",
            "function": {
                "name": "web_search",
                "description": "Поиск в интернете. Возвращает заголовки, ссылки и краткие описания найденных страниц.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "query": { "type": "string", "description": "Поисковый запрос" }
                    },
                    "required": ["query"]
                }
            }
        }));
    }
    if s.web_fetch_enabled {
        defs.push(json!({
            "type": "function",
            "function": {
                "name": "web_fetch",
                "description": "Загрузить веб-страницу по http/https и вернуть её очищенный текст (до 20000 символов).",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "url": { "type": "string", "description": "Полный URL страницы" }
                    },
                    "required": ["url"]
                }
            }
        }));
    }
    if s.web_search_enabled {
        defs.push(json!({
            "type": "function",
            "function": {
                "name": "weather",
                "description": "Текущая погода и прогноз на 5 дней для города. Используй для вопросов о погоде.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "city": { "type": "string", "description": "Название города, например Токио или Berlin" }
                    },
                    "required": ["city"]
                }
            }
        }));
    }
    if s.shell_enabled {
        defs.push(json!({
            "type": "function",
            "function": {
                "name": "shell",
                "description": "Выполнить команду оболочки из белого списка (например ls, pwd, cat). Требует подтверждения пользователя. Не используй для изменения системы без необходимости.",
                "parameters": {
                    "type": "object",
                    "properties": {
                        "command": { "type": "string", "description": "Команда с аргументами, без пайпов и перенаправлений" }
                    },
                    "required": ["command"]
                }
            }
        }));
    }
    defs
}

fn parse_args(raw: &str) -> Result<Value, String> {
    let t = raw.trim();
    let v: Value = if t.is_empty() {
        json!({})
    } else {
        serde_json::from_str(t).map_err(|e| format!("аргументы должны быть корректным JSON: {e}"))?
    };
    if !v.is_object() {
        return Err("аргументы должны быть JSON-объектом".into());
    }
    Ok(v)
}

fn required_str(args: &Value, key: &str) -> Result<String, String> {
    let s = args
        .get(key)
        .and_then(|v| v.as_str())
        .map(|s| s.trim().to_string())
        .unwrap_or_default();
    if s.is_empty() {
        return Err(format!("не хватает строкового параметра `{key}`"));
    }
    Ok(s)
}

/// Выполняет вызов инструмента, возвращая текст наблюдения для модели.
pub async fn execute(
    app: &AppHandle,
    state: &LlmState,
    chat_id: &str,
    call: &ToolCall,
    settings: &Settings,
) -> Result<String, String> {
    let args = parse_args(&call.arguments)?;
    match call.name.as_str() {
        "web_search" if settings.web_search_enabled => {
            let query = required_str(&args, "query")?;
            web_search(&query).await
        }
        "weather" if settings.web_search_enabled => {
            let city = required_str(&args, "city")?;
            weather(&city).await
        }
        "weather" => Err("погода отключена: нужен веб-доступ в настройках".into()),
        "web_fetch" if settings.web_fetch_enabled => {
            let url = required_str(&args, "url")?;
            web_fetch(&url).await
        }
        "shell" if settings.shell_enabled => {
            let command = required_str(&args, "command")?;
            // Проверяем allowlist и синтаксис до подтверждения, чтобы не дёргать пользователя зря.
            let parts = split_command(&command)?;
            if !settings
                .shell_allowlist
                .iter()
                .any(|a| a.eq_ignore_ascii_case(&parts[0]))
            {
                return Err(format!(
                    "команда `{}` не входит в allowlist (разрешены: {})",
                    parts[0],
                    settings.shell_allowlist.join(", ")
                ));
            }
            let approved = state
                .ask_confirm(
                    app,
                    chat_id,
                    &command,
                    "Модель просит выполнить команду из allowlist.",
                )
                .await;
            if !approved {
                return Err("пользователь отклонил выполнение команды".into());
            }
            run_shell(&parts).await
        }
        "web_search" => Err("веб-поиск отключён в настройках".into()),
        "web_fetch" => Err("чтение веб-страниц отключено в настройках".into()),
        "shell" => Err("shell отключён в настройках".into()),
        other => Err(format!("неизвестный инструмент `{other}`")),
    }
}

fn http_client() -> reqwest::Client {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(20))
        .connect_timeout(Duration::from_secs(10))
        .user_agent("Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120 Safari/537.36")
        .build()
        .unwrap_or_default()
}

fn percent_encode(input: &str) -> String {
    let mut out = String::new();
    for b in input.as_bytes() {
        if b.is_ascii_alphanumeric() || matches!(*b, b'-' | b'_' | b'.' | b'~') {
            out.push(*b as char);
        } else {
            out.push_str(&format!("%{:02X}", b));
        }
    }
    out
}

fn decode_entities(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '&' {
            let mut ent = String::new();
            let mut found = false;
            while let Some(&nc) = chars.peek() {
                if nc == ';' {
                    chars.next();
                    found = true;
                    break;
                }
                if nc == '&' || nc == '<' || ent.len() > 12 {
                    break;
                }
                ent.push(nc);
                chars.next();
            }
            if found {
                let decoded = match ent.as_str() {
                    "amp" => Some("&".to_string()),
                    "lt" => Some("<".to_string()),
                    "gt" => Some(">".to_string()),
                    "quot" => Some("\"".to_string()),
                    "apos" | "#39" | "#x27" => Some("'".to_string()),
                    "nbsp" => Some(" ".to_string()),
                    "mdash" => Some("—".to_string()),
                    "ndash" => Some("–".to_string()),
                    "hellip" => Some("…".to_string()),
                    _ => {
                        if let Some(hex) = ent.strip_prefix("#x").or_else(|| ent.strip_prefix("#X")) {
                            u32::from_str_radix(hex, 16).ok().and_then(char::from_u32).map(|c| c.to_string())
                        } else if let Some(dec) = ent.strip_prefix('#') {
                            dec.parse::<u32>().ok().and_then(char::from_u32).map(|c| c.to_string())
                        } else {
                            None
                        }
                    }
                };
                if let Some(d) = decoded {
                    out.push_str(&d);
                } else {
                    out.push('&');
                    out.push_str(&ent);
                    out.push(';');
                }
            } else {
                out.push('&');
                out.push_str(&ent);
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn strip_tags(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut in_tag = false;
    for c in s.chars() {
        if c == '<' {
            in_tag = true;
        } else if c == '>' && in_tag {
            in_tag = false;
        } else if !in_tag {
            out.push(c);
        }
    }
    decode_entities(&out).split_whitespace().collect::<Vec<_>>().join(" ")
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max).collect();
    out.push('…');
    out
}

fn decode_b64_url(s: &str) -> Option<String> {
    let mut buf: Vec<u8> = Vec::new();
    let mut cur: u32 = 0;
    let mut bits = 0u32;
    for c in s.chars() {
        let v = match c {
            'A'..='Z' => c as u32 - 'A' as u32,
            'a'..='z' => c as u32 - 'a' as u32 + 26,
            '0'..='9' => c as u32 - '0' as u32 + 52,
            '-' | '+' => 62,
            '_' | '/' => 63,
            '=' => continue,
            _ => return None,
        };
        cur = (cur << 6) | v;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            buf.push((cur >> bits) as u8);
            cur &= (1 << bits) - 1;
        }
    }
    String::from_utf8(buf).ok()
}

fn decode_bing_url(href: &str) -> String {
    let url = decode_entities(href);
    if let Some(pos) = url.find("u=a1") {
        let tail = &url[pos + 4..];
        let b64: String = tail.chars().take_while(|c| *c != '&' && *c != '#').collect();
        if let Some(decoded) = decode_b64_url(&b64) {
            if decoded.starts_with("http://") || decoded.starts_with("https://") {
                return decoded;
            }
        }
    }
    url
}

fn find_ci(hay: &str, needle: &str) -> Option<usize> {
    hay.to_ascii_lowercase().find(needle)
}

struct SearchResult {
    title: String,
    url: String,
    snippet: String,
}

fn parse_bing_results(html: &str) -> Vec<SearchResult> {
    let mut results = Vec::new();
    let marker = "<li class=\"b_algo\"";
    let mut rest = html;
    while let Some(start) = rest.find(marker) {
        let after = &rest[start..];
        let next = after[marker.len()..]
            .find(marker)
            .map(|i| i + marker.len())
            .unwrap_or(after.len());
        let end = next.min(after.len()).min(15_000);
        let block = &after[..end];
        if let Some(res) = parse_bing_block(block) {
            results.push(res);
        }
        if end >= after.len() || results.len() >= 6 {
            break;
        }
        rest = &after[end..];
    }
    results
}

fn parse_bing_block(block: &str) -> Option<SearchResult> {
    let h2_start = find_ci(block, "<h2")?;
    let h2 = &block[h2_start..];
    let gt = h2.find('>')?;
    let end = find_ci(&h2[gt..], "</h2>")? + gt;
    let h2_inner = &h2[..end];
    let title = strip_tags(&h2_inner[gt + 1..]);
    if title.is_empty() {
        return None;
    }
    let href_pos = h2_inner.find("href=\"")?;
    let href_rest = &h2_inner[href_pos + 6..];
    let href_end = href_rest.find('"')?;
    let url = decode_bing_url(&href_rest[..href_end]);
    let snippet = if let Some(p) = find_ci(block, "<p") {
        let pr = &block[p..];
        if let Some(gt) = pr.find('>') {
            if let Some(e) = find_ci(&pr[gt..], "</p>") {
                strip_tags(&pr[gt + 1..gt + e])
            } else {
                String::new()
            }
        } else {
            String::new()
        }
    } else {
        String::new()
    };
    Some(SearchResult { title, url, snippet })
}

async fn web_search(query: &str) -> Result<String, String> {
    let client = http_client();
    let encoded = percent_encode(query);
    let bing_url = format!("https://www.bing.com/search?q={encoded}&setlang=ru");
    let mut results: Vec<SearchResult> = Vec::new();
    if let Ok(resp) = client.get(&bing_url).send().await {
        if resp.status().is_success() {
            if let Ok(html) = resp.text().await {
                results = parse_bing_results(&html);
            }
        }
    }
    if results.is_empty() {
        // Резервный вариант — официальный API мгновенных ответов DuckDuckGo.
        let ddg = format!(
            "https://api.duckduckgo.com/?q={encoded}&format=json&no_html=1&skip_disambig=1"
        );
        if let Ok(resp) = client.get(&ddg).send().await {
            if let Ok(v) = resp.json::<Value>().await {
                let abstract_text = v["AbstractText"].as_str().unwrap_or("").trim().to_string();
                let abstract_url = v["AbstractURL"].as_str().unwrap_or("").trim().to_string();
                if !abstract_text.is_empty() {
                    results.push(SearchResult {
                        title: v["Heading"].as_str().unwrap_or(query).to_string(),
                        url: abstract_url,
                        snippet: abstract_text,
                    });
                }
                if let Some(topics) = v["RelatedTopics"].as_array() {
                    for t in topics {
                        if results.len() >= 6 {
                            break;
                        }
                        if let (Some(text), Some(url)) = (t["Text"].as_str(), t["FirstURL"].as_str()) {
                            results.push(SearchResult {
                                title: truncate_chars(text, 90),
                                url: url.to_string(),
                                snippet: text.to_string(),
                            });
                        }
                    }
                }
            }
        }
    }
    if results.is_empty() {
        return Ok(format!("По запросу «{query}» ничего не найдено."));
    }
    let mut out = format!("Результаты поиска по запросу «{query}»:\n");
    for (i, r) in results.iter().enumerate() {
        out.push_str(&format!(
            "\n{}. {}\n   URL: {}\n   {}\n",
            i + 1,
            r.title,
            r.url,
            truncate_chars(&r.snippet, 300)
        ));
    }
    Ok(out)
}

fn remove_blocks(mut s: String, start_tag: &str, end_tag: &str) -> String {
    loop {
        let Some(start) = find_ci(&s, start_tag) else {
            break;
        };
        let Some(rel_end) = find_ci(&s[start + start_tag.len()..], end_tag) else {
            s.truncate(start);
            break;
        };
        let end = start + start_tag.len() + rel_end + end_tag.len();
        s.replace_range(start..end, " ");
    }
    s
}

fn html_to_text(html: &str) -> String {
    let mut s = html.to_string();
    s = remove_blocks(s, "<script", "</script>");
    s = remove_blocks(s, "<style", "</style>");
    s = remove_blocks(s, "<noscript", "</noscript>");
    s = remove_blocks(s, "<svg", "</svg>");
    let mut out = String::new();
    let mut chars = s.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '<' {
            let mut tag = String::new();
            while let Some(&nc) = chars.peek() {
                chars.next();
                if nc == '>' {
                    break;
                }
                if tag.len() < 16 {
                    tag.push(nc);
                }
            }
            let lower = tag.trim().to_ascii_lowercase();
            let tag_name = lower.trim_start_matches('/');
            let is_block = ["p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "section", "article", "header", "footer"]
                .iter()
                .any(|b| tag_name == *b || tag_name.starts_with(&format!("{b} ")) || tag_name.starts_with(&format!("{b}/")));
            if is_block {
                out.push('\n');
            }
        } else {
            out.push(c);
        }
    }
    let decoded = decode_entities(&out);
    let mut clean = String::new();
    let mut last_space = false;
    let mut newlines = 0;
    for c in decoded.chars() {
        if c == '\n' || c == '\r' {
            if newlines < 2 && !clean.is_empty() {
                clean.push('\n');
                newlines += 1;
            }
            last_space = false;
        } else if c.is_whitespace() {
            if !last_space && !clean.ends_with('\n') {
                clean.push(' ');
                last_space = true;
            }
        } else {
            clean.push(c);
            last_space = false;
            newlines = 0;
        }
    }
    clean.trim().to_string()
}

async fn web_fetch(url: &str) -> Result<String, String> {
    if !(url.starts_with("http://") || url.starts_with("https://")) {
        return Err("URL должен начинаться с http:// или https://".into());
    }
    let client = http_client();
    let resp = client
        .get(url)
        .send()
        .await
        .map_err(|e| format!("не удалось загрузить страницу: {e}"))?;
    let status = resp.status();
    if !status.is_success() {
        return Err(format!("страница ответила кодом {status}"));
    }
    let mut stream = resp.bytes_stream();
    let mut data: Vec<u8> = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("обрыв загрузки: {e}"))?;
        let need = 1_000_000usize.saturating_sub(data.len());
        if need == 0 {
            break;
        }
        data.extend_from_slice(&chunk[..chunk.len().min(need)]);
    }
    let html = String::from_utf8_lossy(&data);
    let text = html_to_text(&html);
    if text.is_empty() {
        return Ok(format!("Страница {url} не содержит текста."));
    }
    Ok(format!(
        "Содержимое {url}:\n{}",
        truncate_chars(&text, 20_000)
    ))
}

/// Разбирает команду на слова с поддержкой кавычек и запретом shell-метасимволов.
/// Код погоды WMO (как в Open-Meteo) → краткое описание по-русски.
fn wmo_text(code: i64) -> &'static str {
    match code {
        0 => "ясно",
        1 => "в основном ясно",
        2 => "переменная облачность",
        3 => "пасмурно",
        45 | 48 => "туман",
        51..=57 => "морось",
        61..=67 => "дождь",
        71..=77 => "снег",
        80..=82 => "ливень",
        85 | 86 => "снегопад",
        95..=99 => "гроза",
        _ => "без данных",
    }
}

/// Погода через Open-Meteo: геокодинг по названию города и прогноз на 5 дней. Ключ не нужен.
async fn weather(city: &str) -> Result<String, String> {
    let client = http_client();
    let geo_url = format!(
        "https://geocoding-api.open-meteo.com/v1/search?count=1&language=ru&format=json&name={}",
        percent_encode(city)
    );
    let geo: Value = client
        .get(&geo_url)
        .send()
        .await
        .map_err(|e| format!("геокодинг недоступен: {e}"))?
        .json()
        .await
        .map_err(|e| format!("геокодинг: неверный ответ: {e}"))?;
    let place = geo["results"]
        .get(0)
        .ok_or_else(|| format!("город «{city}» не найден"))?;
    let lat = place["latitude"].as_f64().ok_or("у города нет координат")?;
    let lon = place["longitude"].as_f64().ok_or("у города нет координат")?;
    let name = place["name"].as_str().unwrap_or(city);
    let country = place["country"].as_str().unwrap_or("");

    let fc_url = format!(
        "https://api.open-meteo.com/v1/forecast?latitude={lat}&longitude={lon}\
         &current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,precipitation\
         &daily=weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max\
         &timezone=auto&forecast_days=5"
    );
    let fc: Value = client
        .get(&fc_url)
        .send()
        .await
        .map_err(|e| format!("прогноз недоступен: {e}"))?
        .json()
        .await
        .map_err(|e| format!("прогноз: неверный ответ: {e}"))?;

    let cur = &fc["current"];
    let mut out = format!(
        "Погода в {name}{}: сейчас {:.0} °C (ощущается как {:.0} °C), {}, ветер {:.0} км/ч, осадки {:.1} мм.\n\nПрогноз:\n",
        if country.is_empty() { String::new() } else { format!(", {country}") },
        cur["temperature_2m"].as_f64().unwrap_or(f64::NAN),
        cur["apparent_temperature"].as_f64().unwrap_or(f64::NAN),
        wmo_text(cur["weather_code"].as_i64().unwrap_or(-1)),
        cur["wind_speed_10m"].as_f64().unwrap_or(f64::NAN),
        cur["precipitation"].as_f64().unwrap_or(0.0),
    );
    let daily = &fc["daily"];
    let dates = daily["time"].as_array().cloned().unwrap_or_default();
    for (i, date) in dates.iter().enumerate() {
        let code = daily["weather_code"][i].as_i64().unwrap_or(-1);
        let tmin = daily["temperature_2m_min"][i].as_f64().unwrap_or(f64::NAN);
        let tmax = daily["temperature_2m_max"][i].as_f64().unwrap_or(f64::NAN);
        let rain = daily["precipitation_probability_max"][i].as_f64().unwrap_or(0.0);
        out.push_str(&format!(
            "- {}: {}, {:.0}…{:.0} °C, вероятность осадков {:.0}%\n",
            date.as_str().unwrap_or("?"),
            wmo_text(code),
            tmin,
            tmax,
            rain
        ));
    }
    Ok(out.trim_end().to_string())
}

pub(crate) fn split_command(command: &str) -> Result<Vec<String>, String> {
    if command
        .chars()
        .any(|c| matches!(c, ';' | '|' | '&' | '>' | '<' | '$' | '`' | '\n' | '\r' | '\0'))
    {
        return Err("пайпы, перенаправления и подстановки запрещены".into());
    }
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut has_token = false;
    for c in command.chars() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            } else {
                cur.push(c);
            }
        } else if c == '\'' || c == '"' {
            quote = Some(c);
            has_token = true;
        } else if c.is_whitespace() {
            if has_token || !cur.is_empty() {
                parts.push(std::mem::take(&mut cur));
                has_token = false;
            }
        } else {
            cur.push(c);
            has_token = true;
        }
    }
    if quote.is_some() {
        return Err("незакрытая кавычка в команде".into());
    }
    if has_token || !cur.is_empty() {
        parts.push(cur);
    }
    if parts.is_empty() {
        return Err("пустая команда".into());
    }
    Ok(parts)
}

async fn run_shell(parts: &[String]) -> Result<String, String> {
    let mut cmd = tokio::process::Command::new(&parts[0]);
    cmd.args(&parts[1..])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    let child = cmd
        .spawn()
        .map_err(|e| format!("не удалось запустить `{}`: {e}", parts[0]))?;
    let output = tokio::time::timeout(Duration::from_secs(10), child.wait_with_output())
        .await
        .map_err(|_| "команда превысила таймаут 10 секунд".to_string())?
        .map_err(|e| format!("ошибка выполнения: {e}"))?;
    let stdout = String::from_utf8_lossy(&output.stdout);
    let stderr = String::from_utf8_lossy(&output.stderr);
    let mut out = String::new();
    if !stdout.trim().is_empty() {
        out.push_str(stdout.trim_end());
    }
    if !stderr.trim().is_empty() {
        if !out.is_empty() {
            out.push('\n');
        }
        out.push_str("stderr:\n");
        out.push_str(stderr.trim_end());
    }
    if out.is_empty() {
        out = "(пустой вывод)".into();
    }
    Ok(format!(
        "Код возврата: {}\n{}",
        output.status.code().unwrap_or(-1),
        truncate_chars(&out, 20_000)
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn command_tokenizer_handles_quotes_and_blocks_meta() {
        let parts = split_command("cat \"file with spaces.txt\"").unwrap();
        assert_eq!(parts, vec!["cat", "file with spaces.txt"]);
        assert!(split_command("ls; rm -rf /").is_err());
        assert!(split_command("ls | wc -l").is_err());
        assert!(split_command("cat $(whoami)").is_err());
        assert!(split_command("echo 'unclosed").is_err());
    }

    #[test]
    fn html_is_converted_to_text() {
        let html = "<html><head><style>body{}</style><script>alert(1)</script></head><body><h1>Hello &amp; world</h1><p>One&nbsp;two</p></body></html>";
        let text = html_to_text(html);
        assert!(text.contains("Hello & world"));
        assert!(text.contains("One two"));
        assert!(!text.contains("alert"));
    }

    #[test]
    fn parses_bing_redirect_base64() {
        // a1 + base64("https://example.com/page")
        let url = decode_bing_url("https://www.bing.com/ck/a?!&amp;&amp;u=a1aHR0cHM6Ly9leGFtcGxlLmNvbS9wYWdl&ntb=1");
        assert_eq!(url, "https://example.com/page");
    }

    #[test]
    fn required_args_are_validated() {
        let args = parse_args("{\"query\":\"rust\"}").unwrap();
        assert_eq!(required_str(&args, "query").unwrap(), "rust");
        assert!(required_str(&args, "url").is_err());
        assert!(parse_args("not json").is_err());
        assert!(parse_args("[]").is_err());
    }
}

#[cfg(test)]
mod weather_tests {
    use super::wmo_text;

    #[test]
    fn wmo_codes_map_to_russian_text() {
        assert_eq!(wmo_text(0), "ясно");
        assert_eq!(wmo_text(61), "дождь");
        assert_eq!(wmo_text(75), "снег");
        assert_eq!(wmo_text(95), "гроза");
        assert_eq!(wmo_text(999), "без данных");
    }
}
