import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import "@fontsource/gruppo/400.css";
import "./App.css";
import { registerVisit, saveStats, type Stats } from "./stats";

type Hardware = {
  cpu_model: string;
  cpu_threads: number;
  ram_total_mb: number;
  gpu_name: string | null;
  gpu_vram_mb: number | null;
};

type Msg = { id: number; role: "user" | "assistant"; text: string; steps?: string[]; done: boolean };

type Page = "chat" | "models" | "tools" | "stats" | "settings";

const PAGES: { id: Page; label: string }[] = [
  { id: "chat", label: "Чат" },
  { id: "models", label: "Модели" },
  { id: "tools", label: "Инструменты" },
  { id: "stats", label: "Статистика" },
  { id: "settings", label: "Настройки" },
];

function ThinkingDots() {
  return (
    <span className="dots" aria-label="думаю">
      <i /><i /><i />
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
  const [stats, setStats] = useState<Stats>(() => registerVisit());
  const [messages, setMessages] = useState<Msg[]>([]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const accountRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(1);
  const scroller = useRef<HTMLDivElement>(null);

  useEffect(() => {
    invoke<Hardware>("detect_hardware").then(setHw).catch(() => setHw(null));
  }, []);

  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [messages]);

  function bump(patch: Partial<Stats>) {
    setStats((prev) => {
      const next = { ...prev, ...patch, lastSeen: new Date().toISOString() };
      saveStats(next);
      return next;
    });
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

  // Токены, завершение и ошибки приходят событиями из Rust (src-tauri/src/llm.rs).
  const acc = useRef<Record<string, string>>({});
  useEffect(() => {
    let disposed = false;
    const fns: UnlistenFn[] = [];
    const track = (p: Promise<UnlistenFn>) => p.then((f) => (disposed ? f() : fns.push(f)));

    track(
      listen<{ id: string; delta: string }>("chat-token", (e) => {
        const { id, delta } = e.payload;
        acc.current[id] = (acc.current[id] ?? "") + delta;
        setMessages((m) => m.map((x) => (String(x.id) === id ? { ...x, text: x.text + delta } : x)));
      }),
    );
    track(
      listen<{ id: string; cancelled: boolean }>("chat-done", (e) => {
        const { id } = e.payload;
        setMessages((m) => m.map((x) => (String(x.id) === id ? { ...x, done: true } : x)));
        setBusy(false);
      }),
    );
    track(
      listen<{ id: string; message: string }>("chat-error", (e) => {
        const { id, message } = e.payload;
        setMessages((m) =>
          m.map((x) => (String(x.id) === id ? { ...x, text: x.text || `Ошибка: ${message}`, done: true } : x)),
        );
        setBusy(false);
      }),
    );
    return () => {
      disposed = true;
      fns.forEach((f) => f());
    };
  }, []);

  async function send() {
    const text = input.trim();
    if (!text || busy) return;
    setInput("");
    setBusy(true);
    const userMsg: Msg = { id: nextId.current++, role: "user", text, done: true };
    const botId = nextId.current++;
    setMessages((m) => [...m, userMsg, { id: botId, role: "assistant", text: "", done: false }]);
    bump({ messagesSent: stats.messagesSent + 1 });

    const history = [...messages, userMsg].map((m) => ({ role: m.role, content: m.text }));
    const started = performance.now();
    try {
      // Первый запрос грузит модель (десятки секунд); повторные вызовы сразу возвращаются.
      await invoke("start_model");
      await invoke("chat_stream", {
        id: String(botId),
        messages: [{ role: "system", content: "Ты помогаешь пользователю в приложении Kiln. Отвечай на языке пользователя." }, ...history],
      });
    } catch (err) {
      setMessages((m) =>
        m.map((x) => (x.id === botId ? { ...x, text: x.text || `Ошибка: ${String(err)}`, done: true } : x)),
      );
      setBusy(false);
      return;
    }
    const full = acc.current[String(botId)] ?? "";
    delete acc.current[String(botId)];
    const secs = (performance.now() - started) / 1000;
    bump({
      repliesGenerated: stats.repliesGenerated + 1,
      charsGenerated: stats.charsGenerated + full.length,
      secondsGenerating: stats.secondsGenerating + secs,
    });
  }

  function stop() {
    invoke("stop_generation").catch(() => {});
  }

  return (
    <div className="shell">
      <aside className="sidebar">
        <Brand />
        <nav className="nav">
          {PAGES.filter((p) => p.id !== "settings").map((p) => (
            <button key={p.id} className={`nav-item ${page === p.id ? "active" : ""}`} onClick={() => setPage(p.id)}>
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
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
            <svg className="account-chev" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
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
              {messages.map((m) => (
                <div key={m.id} className={`row ${m.role} fade-in`}>
                  {m.role === "assistant" && (
                    <div className="who">
                      <img src="/logo.svg" alt="" className="mini" />
                      {m.steps && m.steps.length > 0 && (
                        <details className="steps" open={!m.done}>
                          <summary>{m.done ? "Ход рассуждения" : "Думаю"}</summary>
                          <ol>
                            {m.steps.map((s, i) => (
                              <li key={i} className="step-in">{s}</li>
                            ))}
                          </ol>
                        </details>
                      )}
                    </div>
                  )}
                  <div className={`bubble ${m.role}`}>
                    {m.role === "assistant" && !m.text && !m.done ? <ThinkingDots /> : m.text}
                    {m.role === "assistant" && !m.done && m.text && <span className="caret" />}
                  </div>
                </div>
              ))}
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
                <button type="button" className="send" onClick={stop} aria-label="Остановить">■</button>
              ) : (
                <button type="submit" disabled={!input.trim()} className="send">↑</button>
              )}
            </form>
          </section>
        )}

        {page === "models" && (
          <section className="page fade-in">
            <h1>Модели</h1>
            <p className="muted">Модели в формате GGUF. Папка хранения задаётся в настройках.</p>
            {hw ? (
              <ul className="specs">
                <li>CPU: {hw.cpu_model} ({hw.cpu_threads} потоков)</li>
                <li>RAM: {(hw.ram_total_mb / 1024).toFixed(1)} ГБ</li>
                <li>GPU: {hw.gpu_name ?? "NVIDIA не найдена"}{hw.gpu_vram_mb ? `, ${(hw.gpu_vram_mb / 1024).toFixed(1)} ГБ VRAM` : ""}</li>
              </ul>
            ) : (
              <p className="muted">Определяю железо…</p>
            )}
          </section>
        )}

        {page === "tools" && (
          <section className="page fade-in">
            <h1>Инструменты</h1>
            <p className="muted">Веб-поиск и MCP-серверы появятся здесь. Опасные действия будут требовать подтверждения.</p>
          </section>
        )}

        {page === "stats" && (
          <section className="page fade-in">
            <h1>Статистика</h1>
            <div className="cards">
              <Card label="Заходов" value={stats.visits} />
              <Card label="Сообщений отправлено" value={stats.messagesSent} />
              <Card label="Ответов сгенерировано" value={stats.repliesGenerated} />
              <Card label="Символов в ответах" value={stats.charsGenerated.toLocaleString("ru-RU")} />
              <Card label="Время генерации, с" value={stats.secondsGenerating.toFixed(1)} />
              <Card label="Первый запуск" value={new Date(stats.firstSeen).toLocaleDateString("ru-RU")} />
            </div>
          </section>
        )}

        {page === "settings" && (
          <section className="page fade-in">
            <h1>Настройки</h1>
            <p className="muted">Путь к моделям, потоки, размер контекста и автоподбор под железо появятся здесь.</p>
          </section>
        )}
      </main>
    </div>
  );
}

function Card({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="card fade-in">
      <div className="card-value">{value}</div>
      <div className="card-label">{label}</div>
    </div>
  );
}

export default App;
