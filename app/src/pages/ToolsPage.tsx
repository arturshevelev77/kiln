import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import type { Settings } from "../types";

type Props = {
  settings: Settings;
  onSaved: (s: Settings) => void;
};

const DEFAULT_ALLOW = "ls, pwd, uname, df, free, date, whoami, echo, cat, head, tail, wc";

export default function ToolsPage({ settings, onSaved }: Props) {
  const [toolsEnabled, setToolsEnabled] = useState(settings.tools_enabled);
  const [webSearch, setWebSearch] = useState(settings.web_search_enabled);
  const [webFetch, setWebFetch] = useState(settings.web_fetch_enabled);
  const [shell, setShell] = useState(settings.shell_enabled);
  const [allowRaw, setAllowRaw] = useState(settings.shell_allowlist.join(", "));
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setToolsEnabled(settings.tools_enabled);
    setWebSearch(settings.web_search_enabled);
    setWebFetch(settings.web_fetch_enabled);
    setShell(settings.shell_enabled);
    setAllowRaw(settings.shell_allowlist.join(", "));
  }, [settings]);

  async function save() {
    setSaving(true);
    setSaved(false);
    setError("");
    const allowlist = allowRaw
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    try {
      const savedSettings = await invoke<Settings>("save_settings", {
        settings: {
          ...settings,
          tools_enabled: toolsEnabled,
          web_search_enabled: webSearch,
          web_fetch_enabled: webFetch,
          shell_enabled: shell,
          shell_allowlist: allowlist,
        },
      });
      onSaved(savedSettings);
      setSaved(true);
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="page fade-in tools-page">
      <div className="page-head">
        <div>
          <h1>Инструменты</h1>
          <p className="muted">
            Агент вызывает инструменты сам, показывает шаги и источники. Действия shell требуют подтверждения в чате.
          </p>
        </div>
        <div className="head-actions">
          {saved && <span className="saved-tag">Сохранено</span>}
          <button className="btn primary" onClick={save} disabled={saving}>
            {saving ? "Сохраняю…" : "Сохранить"}
          </button>
        </div>
      </div>

      {error && <div className="alert error">{error}</div>}

      <div className="settings-grid">
        <div className="panel">
          <h2>Агент</h2>
          <label className="toggle">
            <input type="checkbox" checked={toolsEnabled} onChange={(e) => setToolsEnabled(e.target.checked)} />
            <span>
              Включить инструменты
              <small className="muted">
                Модель сможет вызывать инструменты в цикле (до 8 шагов) и объяснять, что делает.
              </small>
            </span>
          </label>
        </div>

        <div className="panel">
          <h2>Веб</h2>
          <label className="toggle">
            <input type="checkbox" checked={webSearch} onChange={(e) => setWebSearch(e.target.checked)} />
            <span>
              web_search — поиск в интернете
              <small className="muted">DuckDuckGo (без API-ключа), возвращает заголовки, ссылки и сниппеты.</small>
            </span>
          </label>
          <label className="toggle">
            <input type="checkbox" checked={webFetch} onChange={(e) => setWebFetch(e.target.checked)} />
            <span>
              web_fetch — чтение страницы
              <small className="muted">Загружает http/https страницу и отдаёт очищенный текст (до 20 000 символов).</small>
            </span>
          </label>
        </div>

        <div className="panel">
          <h2>Shell</h2>
          <label className="toggle">
            <input type="checkbox" checked={shell} onChange={(e) => setShell(e.target.checked)} />
            <span>
              shell — команды из allowlist
              <small className="muted">
                Только перечисленные команды, таймаут 10 с, вывод ограничен. Каждый вызов подтверждается в чате.
              </small>
            </span>
          </label>
          <label className="field">
            <span>Allowlist команд (через запятую или пробел)</span>
            <textarea
              rows={3}
              value={allowRaw}
              placeholder={DEFAULT_ALLOW}
              onChange={(e) => setAllowRaw(e.target.value)}
              disabled={!shell}
            />
          </label>
          <p className="muted small">
            Опасные команды (rm, sudo, dd, mkfs и т. п.) не входят в allowlist и блокируются. Всё, что меняет систему,
            требует подтверждения пользователя.
          </p>
        </div>
      </div>
    </section>
  );
}
