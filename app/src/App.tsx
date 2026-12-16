import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import "@fontsource/gruppo/400.css";
import "./App.css";
import { registerVisit, saveStats, type Stats } from "./stats";
import {
  DEFAULT_SETTINGS,
  shortModelName,
  type ChatResult,
  type Hardware,
  type Paths,
  type Settings,
} from "./types";
import ModelsPage from "./pages/ModelsPage";
import SettingsPage from "./pages/SettingsPage";
import StatsPage from "./pages/StatsPage";
import ToolsPage from "./pages/ToolsPage";

type Meta = { tokens: number; seconds: number; tps: number; model: string };

type ConfirmReq = {
  id: string;
  request_id: string;
  command: string;
  description: string;
};

type Msg = {
  id: number;
  role: "user" | "assistant";
  text: string;
  reasoning?: string;
  steps?: string[];
  done: boolean;
  error?: boolean;
  cancelled?: boolean;
  meta?: Meta;
};

type Page = "chat" | "models" | "tools" | "stats" | "settings";

const PAGES: { id: Page; label: string }[] = [
  { id: "chat", label: "Чат" },
  { id: "models", label: "Модели" },
  { id: "tools", label: "Инструменты" },
  { id: "stats", label: "Статистика" },
];

const LAUNCH_KEYS: (keyof Settings)[] = [
  "active_model",
  "models_dir",
  "llama_dir",
  "n_gpu_layers",
  "ctx_size",
  "threads",
];

function ThinkingDots() {
  return (
    <span className="dots" aria-label="думаю">
      <i />
      <i />
      <i />
    </span>
  );
}

function Brand() {
  return (
    <div className="brand">
      <img src="/logo.svg" alt="" className="avatar" />
      <span className="wordmark">Kiln</span>
    </div>
  );
}

function App() {
  const [page, setPage] = useState<Page>("chat");
  const [hw, setHw] = useState<Hardware | null>(null);
  const [settings, setSettings] = useState<Settings>(DEFAULT_SETTINGS);
  const [paths, setPaths] = useState<Paths | null>(null);
  const [stats, setStats] = useState<Stats>(() => registerVisit());
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [live, setLive] = useState<{ tokens: number; tps: number } | null>(null);
  const [confirmations, setConfirmations] = useState<ConfirmReq[]>([]);
  const accountRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(1);
  const scroller = useRef<HTMLDivElement>(null);
  const acc = useRef<Record<string, { text: string; tokens: number; started: number }>>({});

  useEffect(() => {
    invoke<Hardware>("detect_hardware").then(setHw).catch(() => setHw(null));
    invoke<Settings>("get_settings").then(setSettings).catch(() => setSettings(DEFAULT_SETTINGS));
    invoke<Paths>("get_paths").then(setPaths).catch(() => setPaths(null));
  }, []);

  useEffect(() => {
    const theme = settings.theme ?? "dark";
    const mq = window.matchMedia("(prefers-color-scheme: light)");
    const apply = () => {
      const effective = theme === "system" ? (mq.matches ? "light" : "dark") : theme;
      document.documentElement.dataset.theme = effective;
    };
    apply();
    if (theme !== "system") return;
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, [settings.theme]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [messages]);

  function updateStats(fn: (prev: Stats) => Partial<Stats>) {
    setStats((prev) => {
      const next = { ...prev, ...fn(prev), lastSeen: new Date().toISOString() };
      saveStats(next);
      return next;
    });
  }

  function handleSettingsSaved(saved: Settings) {
    const launchChanged = LAUNCH_KEYS.some(
      (k) => JSON.stringify(settings[k]) !== JSON.stringify(saved[k]),
    );
    setSettings(saved);
    invoke<Paths>("get_paths").then(setPaths).catch(() => {});
    if (launchChanged) {
      invoke("stop_model").catch(() => {});
    }
  }

  useEffect(() => {
    function onDown(e: MouseEvent) {
      if (accountRef.current && !accountRef.current.contains(e.target as Node)) setMenuOpen(false);
    }
    function onKey(e: KeyboardEvent) {
      if (e.key === "Escape") setMenuOpen(false);
      if (e.ctrlKey && e.key === ",") {
        e.preventDefault();
        setPage("settings");
        setMenuOpen(false);
      }
    }
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, []);

  // Токены, размышления, завершение и ошибки приходят событиями из Rust (src-tauri/src/llm.rs).
  useEffect(() => {
    let disposed = false;
    const fns: UnlistenFn[] = [];
    const track = (p: Promise<UnlistenFn>) => p.then((f) => (disposed ? f() : fns.push(f)));

    track(
      listen<{ id: string; delta: string }>("chat-token", (e) => {
        const { id, delta } = e.payload;
        const a = (acc.current[id] ??= { text: "", tokens: 0, started: 0 });
        a.text += delta;
        a.tokens += 1;
        if (!a.started) a.started = performance.now();
        const elapsed = Math.max((performance.now() - a.started) / 1000, 0.001);
        setLive({ tokens: a.tokens, tps: a.tokens / elapsed });
        setMessages((m) =>
          m.map((x) => (String(x.id) === id ? { ...x, text: x.text + delta } : x)),
        );
      }),
    );
    track(
      listen<{ id: string; delta: string }>("chat-reasoning", (e) => {
        const { id, delta } = e.payload;
        const a = (acc.current[id] ??= { text: "", tokens: 0, started: 0 });
        a.tokens += 1;
        if (!a.started) a.started = performance.now();
        const elapsed = Math.max((performance.now() - a.started) / 1000, 0.001);
        setLive({ tokens: a.tokens, tps: a.tokens / elapsed });
        setMessages((m) =>
          m.map((x) =>
            String(x.id) === id ? { ...x, reasoning: (x.reasoning ?? "") + delta } : x,
          ),
        );
      }),
    );
    track(
      listen<{ id: string; step: string }>("agent-step", (e) => {
        const { id, step } = e.payload;
        setMessages((m) =>
          m.map((x) =>
            String(x.id) === id ? { ...x, steps: [...(x.steps ?? []), step] } : x,
          ),
        );
      }),
    );
    track(
      listen<ConfirmReq>("tool-confirm", (e) => {
        setConfirmations((prev) =>
          prev.some((c) => c.request_id === e.payload.request_id) ? prev : [...prev, e.payload],
        );
      }),
    );
    track(
      listen<{ request_id: string }>("tool-confirm-closed", (e) => {
        setConfirmations((prev) => prev.filter((c) => c.request_id !== e.payload.request_id));
      }),
    );
    track(
      listen<{ id: string; cancelled: boolean }>("chat-done", (e) => {
        const { id } = e.payload;
        setMessages((m) => m.map((x) => (String(x.id) === id ? { ...x, done: true } : x)));
        setConfirmations([]);
        setBusy(false);
        setLive(null);
      }),
    );
    track(
      listen<{ id: string; message: string }>("chat-error", (e) => {
        const { id, message } = e.payload;
        setMessages((m) =>
          m.map((x) =>
            String(x.id) === id
              ? {
                  ...x,
                  text: x.text || `Ошибка: ${message}`,
                  error: !x.text,
                  done: true,
                }
              : x,
          ),
        );
        setConfirmations([]);
        setBusy(false);
        setLive(null);
      }),
    );
    return () => {
      disposed = true;
      fns.forEach((f) => f());
    };
  }, []);

  async function runAssistant(history: { role: string; content: string }[], botId: number) {
    const key = String(botId);
    acc.current[key] = { text: "", tokens: 0, started: 0 };
    setLive({ tokens: 0, tps: 0 });
    try {
      const systemContent = (settings.system_prompt || DEFAULT_SETTINGS.system_prompt).trim();
      // Первый запрос грузит модель (десятки секунд); повторные вызовы сразу возвращаются.
      await invoke("start_model");
      const result = await invoke<ChatResult>("chat_stream", {
        id: key,
        messages: [{ role: "system", content: systemContent }, ...history],
      });
      const full = acc.current[key]?.text ?? "";
      const modelPath = result.model || settings.active_model || "";
      setMessages((prev) =>
        prev.map((x) =>
          x.id === botId
            ? {
                ...x,
                done: true,
                cancelled: result.cancelled,
                meta: {
                  tokens: result.tokens,
                  seconds: result.seconds,
                  tps: result.tokens_per_second,
                  model: modelPath,
                },
              }
            : x,
        ),
      );
      if (!result.cancelled) {
        updateStats((prev) => ({
          repliesGenerated: prev.repliesGenerated + 1,
          charsGenerated: prev.charsGenerated + full.length,
          secondsGenerating: prev.secondsGenerating + result.seconds,
          tokensGenerated: prev.tokensGenerated + result.tokens,
          lastTokensPerSecond: result.tokens_per_second,
          lastModel: shortModelName(modelPath),
        }));
      }
    } catch (err) {
      const msg = String(err);
      setMessages((prev) =>
        prev.map((x) =>
          x.id === botId
            ? { ...x, done: true, error: !x.text, text: x.text || `Ошибка: ${msg}` }
            : x,
        ),
      );
    } finally {
      delete acc.current[key];
      setLive(null);
      setBusy(false);
    }
  }

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    setBusy(true);
    const userMsg: Msg = { id: nextId.current++, role: "user", text, done: true };
    const botId = nextId.current++;
    setMessages((m) => [...m, userMsg, { id: botId, role: "assistant", text: "", done: false }]);
    updateStats((prev) => ({ messagesSent: prev.messagesSent + 1 }));

    const history = [...messages, userMsg].map((m) => ({ role: m.role, content: m.text }));
    await runAssistant(history, botId);
  }

  async function regenerate(index: number) {
    if (busy) return;
    const target = messages[index];
    if (!target || target.role !== "assistant") return;
    let userIdx = -1;
    for (let i = index - 1; i >= 0; i -= 1) {
      if (messages[i].role === "user") {
        userIdx = i;
        break;
      }
    }
    if (userIdx < 0) return;
    const kept = messages.slice(0, userIdx + 1);
    const botId = nextId.current++;
    setBusy(true);
    setMessages([...kept, { id: botId, role: "assistant", text: "", done: false }]);
    const history = kept.map((m) => ({ role: m.role, content: m.text }));
    await runAssistant(history, botId);
  }

  function stop() {
    invoke("stop_generation").catch(() => {});
  }

  async function respondConfirm(req: ConfirmReq, approved: boolean) {
    setConfirmations((prev) => prev.filter((c) => c.request_id !== req.request_id));
    try {
      await invoke("confirm_tool", { requestId: req.request_id, approved });
    } catch {
      /* запрос уже закрыт — например, генерацию остановили */
    }
  }

  async function copyAnswer(id: number, text: string) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      try {
        document.execCommand("copy");
      } catch {
        /* clipboard unavailable */
      }
      document.body.removeChild(ta);
    }
    setCopiedId(id);
    window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1600);
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <Brand />
        <nav className="nav">
          {PAGES.map((p) => (
            <button
              key={p.id}
              className={`nav-item ${page === p.id ? "active" : ""}`}
              onClick={() => setPage(p.id)}
            >
              {p.label}
            </button>
          ))}
        </nav>
        <div className="account" ref={accountRef}>
          {menuOpen && (
            <div className="menu" role="menu">
              <div className="menu-head">Локальный профиль</div>
              <button
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  setPage("settings");
                  setMenuOpen(false);
                }}
              >
                <svg
                  viewBox="0 0 24 24"
                  width="18"
                  height="18"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <circle cx="12" cy="12" r="3" />
                  <path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3h0a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5h0a1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8v0a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z" />
                </svg>
                <span>Настройки</span>
                <kbd>Ctrl+,</kbd>
              </button>
            </div>
          )}
          <button
            className={`account-btn ${page === "settings" || menuOpen ? "active" : ""}`}
            onClick={() => setMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
          >
            <span className="account-avatar">K</span>
            <span className="account-text">
              <span className="account-name">Локально</span>
              <span className="account-sub">{stats.visits} заход.</span>
            </span>
            <svg
              className="account-chev"
              viewBox="0 0 24 24"
              width="14"
              height="14"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="m6 15 6-6 6 6" />
            </svg>
          </button>
        </div>
      </aside>

      <main className="main">
        {page === "chat" && (
          <section className="chat">
            <div className="thread" ref={scroller}>
              {messages.length === 0 && (
                <div className="empty fade-in">
                  <img src="/logo.svg" alt="" className="hero-avatar" />
                  <h1>С чего начнём?</h1>
                  <p>Модель работает на твоём ПК. Ничего не уходит в облако.</p>
                </div>
              )}
              {messages.map((m, idx) => (
                <div key={m.id} className={`row ${m.role} fade-in`}>
                  {m.role === "assistant" && (
                    <>
                      <div className="who">
                        <img src="/logo.svg" alt="" className="mini" />
                        {(m.reasoning || (m.steps && m.steps.length > 0)) && (
                          <details className="steps" open={!m.done}>
                            <summary>{m.done ? "Ход работы" : "Работаю…"}</summary>
                            {m.steps && m.steps.length > 0 && (
                              <ul className="step-list">
                                {m.steps.map((st, i) => (
                                  <li key={i} className="step-in">
                                    {st}
                                  </li>
                                ))}
                              </ul>
                            )}
                            {m.reasoning && <div className="reasoning">{m.reasoning}</div>}
                          </details>
                        )}
                      </div>
                      <div className={`bubble assistant ${m.error ? "error" : ""}`}>
                        {!m.text && !m.done ? <ThinkingDots /> : m.text}
                        {!m.done && m.text && <span className="caret" />}
                      </div>
                      {m.done && m.text && (
                        <div className="msg-foot">
                          <span className="msg-meta">
                            {[
                              m.cancelled ? "остановлено" : "",
                              m.meta ? `${m.meta.tokens} ток.` : "",
                              m.meta ? `${m.meta.tps.toFixed(1)} ток/с` : "",
                              m.meta ? `${m.meta.seconds.toFixed(1)} с` : "",
                              m.meta?.model ? shortModelName(m.meta.model) : "",
                            ]
                              .filter(Boolean)
                              .join(" · ")}
                          </span>
                          <span className="msg-actions">
                            <button
                              className="icon-btn"
                              title={copiedId === m.id ? "Скопировано" : "Копировать"}
                              aria-label="Копировать"
                              onClick={() => copyAnswer(m.id, m.text)}
                            >
                              {copiedId === m.id ? (
                                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m5 12 4 4 10-10" /></svg>
                              ) : (
                                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15V5a2 2 0 0 1 2-2h10" /></svg>
                              )}
                            </button>
                            <button
                              className="icon-btn"
                              title="Перегенерировать"
                              aria-label="Перегенерировать"
                              disabled={busy}
                              onClick={() => regenerate(idx)}
                            >
                              <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M21 12a9 9 0 1 1-2.6-6.3" /><path d="M21 4v5h-5" /></svg>
                            </button>
                          </span>
                        </div>
                      )}
                    </>
                  )}
                  {m.role === "user" && <div className="bubble user">{m.text}</div>}
                </div>
              ))}
            </div>
            {confirmations.length > 0 && (
              <div className="confirm-box">
                {confirmations.map((c) => (
                  <div className="confirm-row" key={c.request_id}>
                    <div className="confirm-text">
                      <strong>Подтверждение действия</strong>
                      <span className="muted small">{c.description}</span>
                      <code>{c.command}</code>
                    </div>
                    <div className="confirm-actions">
                      <button className="btn primary small-btn" onClick={() => respondConfirm(c, true)}>
                        Разрешить
                      </button>
                      <button className="btn ghost danger small-btn" onClick={() => respondConfirm(c, false)}>
                        Отклонить
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
            <div className="genbar">
              {busy ? (
                <>
                  <span className="gen-dot" />
                  <span>
                    {live && live.tokens > 0
                      ? `${live.tps.toFixed(1)} ток/с · ${live.tokens} ток.`
                      : "Загрузка модели / ожидание первого токена…"}
                  </span>
                </>
              ) : stats.lastTokensPerSecond > 0 ? (
                <span className="muted">
                  Последняя скорость: {stats.lastTokensPerSecond.toFixed(1)} ток/с
                  {stats.lastModel ? ` · ${stats.lastModel}` : ""}
                </span>
              ) : (
                <span className="muted">Готово к генерации</span>
              )}
            </div>
            <form
              className="composer"
              onSubmit={(e) => {
                e.preventDefault();
                send();
              }}
            >
              <textarea
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    send();
                  }
                }}
                placeholder="Напиши сообщение"
                rows={1}
              />
              {busy ? (
                <button type="button" className="send" onClick={stop} aria-label="Остановить">
                  ■
                </button>
              ) : (
                <button type="submit" disabled={!input.trim()} className="send">
                  ↑
                </button>
              )}
            </form>
          </section>
        )}

        {page === "models" && (
          <ModelsPage settings={settings} paths={paths} hw={hw} onSaved={handleSettingsSaved} />
        )}

        {page === "tools" && <ToolsPage settings={settings} onSaved={handleSettingsSaved} />}

        {page === "stats" && <StatsPage stats={stats} />}

        {page === "settings" && (
          <SettingsPage settings={settings} paths={paths} onSaved={handleSettingsSaved} />
        )}
      </main>
    </div>
  );
}

export default App;
