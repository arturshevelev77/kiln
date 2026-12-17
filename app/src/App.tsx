import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import ReactMarkdown from "react-markdown";
import {
  isPermissionGranted,
  requestPermission,
  sendNotification,
} from "@tauri-apps/plugin-notification";
import remarkGfm from "remark-gfm";
import "@fontsource/gruppo/400.css";
import "./App.css";
import { addDaily, dayKey, registerVisit, saveStats, type Stats } from "./stats";
import {
  DEFAULT_SETTINGS,
  type ChatResult,
  type Hardware,
  type ModelInfo,
  formatBytes,
  shortModelName,
  type Paths,
  type Settings,
} from "./types";
import ModelsPage from "./pages/ModelsPage";
import SettingsPage from "./pages/SettingsPage";
import StatsPage from "./pages/StatsPage";
import ToolsPage from "./pages/ToolsPage";
import PluginsPage from "./pages/PluginsPage";
import CatalogModal from "./components/CatalogModal";
import Titlebar, { type MenuGroup } from "./components/Titlebar";
import { loadEnabled, loadStore, toggleItem, type CatalogKind, type CmdItem } from "./catalog";
import Icon, { type IconName } from "./components/Icons";

type Meta = { tokens: number; seconds: number; tps: number; model: string };

type ConfirmReq = {
  id: string;
  request_id: string;
  command: string;
  description: string;
};

type SavedChat = { id: string; title: string; updated: string; messages: Msg[] };

const CHATS_KEY = "kiln:chats:v1";

function newChatId(): string {
  return `c${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function loadChats(): SavedChat[] {
  try {
    const parsed = JSON.parse(localStorage.getItem(CHATS_KEY) ?? "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

// Если localStorage переполнен, отбрасываем самые старые чаты, пока запись не пройдёт.
function persistChats(list: SavedChat[]): SavedChat[] {
  let cur = list;
  for (;;) {
    try {
      localStorage.setItem(CHATS_KEY, JSON.stringify(cur));
      return cur;
    } catch {
      if (cur.length <= 1) return cur;
      cur = cur.slice(0, -1);
    }
  }
}

type Msg = {
  id: number;
  role: "user" | "assistant";
  text: string;
  files?: { name: string; text: string }[];
  skills?: string[];
  reasoning?: string;
  steps?: string[];
  done: boolean;
  error?: boolean;
  cancelled?: boolean;
  meta?: Meta;
};

type Page = "chat" | "models" | "tools" | "plugins" | "stats" | "settings";
type Mode = "chat" | "coding";

const CODING_INSTRUCTION =
  "Режим «Кодинг»: отвечай как опытный разработчик. Код давай полными блоками с указанием языка и пути к файлу, "
  + "объясняй кратко, где уместно предлагай тесты. Не выдумывай API библиотек: если не уверен в версии или сигнатуре, так и скажи.";

const PAGES: { id: Page; label: string; icon: IconName }[] = [
  { id: "chat", label: "Чат", icon: "chat" },
  { id: "models", label: "Модели", icon: "cpu" },
  { id: "tools", label: "Инструменты", icon: "wrench" },
  { id: "plugins", label: "Плагины", icon: "plug" },
  { id: "stats", label: "Статистика", icon: "bars" },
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

type HeatState = "idle" | "hot" | "cool";

// Уголёк: пока активен (идёт генерация) — греется и дрожит, после — остывает около 2 секунд.
function Ember({ active, children }: { active: boolean; children: React.ReactNode }) {
  const [heat, setHeat] = useState<HeatState>("idle");
  const wasActive = useRef(false);
  useEffect(() => {
    if (active) {
      wasActive.current = true;
      setHeat("hot");
      return;
    }
    if (!wasActive.current) return;
    wasActive.current = false;
    setHeat("cool");
    const t = window.setTimeout(() => setHeat("idle"), 2400);
    return () => window.clearTimeout(t);
  }, [active]);
  return <span className={`ember ${heat}`}>{children}</span>;
}

function Brand({ busy }: { busy: boolean }) {
  return (
    <div className="brand">
      <Ember active={busy}>
        <img src="/logo-mark.svg" alt="" className="avatar ember-core" />
      </Ember>
      <span className="wordmark">Kiln</span>
    </div>
  );
}

// Текст сообщения вместе с приложенными файлами: именно это уходит модели.
function contentOf(m: Msg): string {
  if (!m.files || m.files.length === 0) return m.text;
  const parts = m.files.map((f) => `Файл «${f.name}»:\n\`\`\`\n${f.text}\n\`\`\``);
  return [...parts, m.text].filter(Boolean).join("\n\n");
}

const MAX_FILE_CHARS = 60000;

function App() {
  const [hist, setHist] = useState<{ stack: Page[]; idx: number }>({ stack: ["chat"], idx: 0 });
  const page = hist.stack[hist.idx];
  const canBack = hist.idx > 0;
  const canForward = hist.idx < hist.stack.length - 1;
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
  const [attachments, setAttachments] = useState<{ name: string; text: string }[]>([]);
  const [attachNote, setAttachNote] = useState<string | null>(null);
  const [attachOpen, setAttachOpen] = useState(false);
  const [modelOpen, setModelOpen] = useState(false);
  const [models, setModels] = useState<ModelInfo[]>([]);
  const fileRef = useRef<HTMLInputElement>(null);
  const composerRef = useRef<HTMLFormElement>(null);
  const [chatId, setChatId] = useState<string>(() => newChatId());
  const [chats, setChats] = useState<SavedChat[]>(() => loadChats());
  const [chatTitle, setChatTitle] = useState<string | null>(null);
  const [slashQuery, setSlashQuery] = useState<string | null>(null);
  const [slashIdx, setSlashIdx] = useState(0);
  const [catalogTab, setCatalogTab] = useState<CatalogKind | null>(null);
  const [sub, setSub] = useState<"skills" | "plugins" | null>(null);
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [activeSkills, setActiveSkills] = useState<CmdItem[]>([]);
  const [mode, setMode] = useState<Mode>(() =>
    localStorage.getItem("kiln:mode") === "coding" ? "coding" : "chat",
  );
  function navigate(p: Page) {
    setHist((h) => {
      if (h.stack[h.idx] === p) return h;
      const stack = [...h.stack.slice(0, h.idx + 1), p];
      return { stack, idx: stack.length - 1 };
    });
    setMenuOpen(false);
  }
  function goBack() {
    setHist((h) => (h.idx > 0 ? { ...h, idx: h.idx - 1 } : h));
  }
  function goForward() {
    setHist((h) => (h.idx < h.stack.length - 1 ? { ...h, idx: h.idx + 1 } : h));
  }
  const chatIdRef = useRef(chatId);
  chatIdRef.current = chatId;
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(
    () => localStorage.getItem("kiln:sidebar") !== "closed",
  );
  const accountRef = useRef<HTMLDivElement>(null);
  const nextId = useRef(1);
  const scroller = useRef<HTMLDivElement>(null);
  const acc = useRef<Record<string, { text: string; tokens: number; started: number }>>({});

  useEffect(() => {
    localStorage.setItem("kiln:mode", mode);
  }, [mode]);

  useEffect(() => {
    const onNav = (e: KeyboardEvent) => {
      if (!e.altKey || e.ctrlKey || e.metaKey) return;
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        goBack();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        goForward();
      }
    };
    document.addEventListener("keydown", onNav);
    return () => document.removeEventListener("keydown", onNav);
  }, []);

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
      if (e.ctrlKey && e.key.toLowerCase() === "u") {
        e.preventDefault();
        fileRef.current?.click();
      }
      if (e.ctrlKey && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setSidebarOpen((v) => !v);
      }
      if (e.ctrlKey && e.key === ",") {
        e.preventDefault();
        navigate("settings");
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

  useEffect(() => {
    refreshModels();
  }, [page]);

  useEffect(() => {
    if (!attachOpen) setSub(null);
  }, [attachOpen]);

  useEffect(() => {
    try {
      localStorage.setItem("kiln:sidebar", sidebarOpen ? "open" : "closed");
    } catch {
      /* best-effort */
    }
  }, [sidebarOpen]);

  // Сохраняем текущий чат, когда ответ завершён (во время стриминга не пишем на каждый токен).
  useEffect(() => {
    if (busy || messages.length === 0) return;
    const first = messages.find((m) => m.role === "user");
    const title =
      chatTitle || first?.text.trim().slice(0, 60) || first?.files?.[0]?.name || "Чат без названия";
    setChats((prev) => {
      const rest = prev.filter((c) => c.id !== chatId);
      return persistChats([
        { id: chatId, title, updated: new Date().toISOString(), messages },
        ...rest,
      ]);
    });
  }, [messages, busy, chatId, chatTitle]);

  useEffect(() => {
    function onDown(e: MouseEvent) {
      if (composerRef.current && !composerRef.current.contains(e.target as Node)) {
        setAttachOpen(false);
        setModelOpen(false);
      }
    }
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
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

  // Уведомление о готовом ответе, только если окно не в фокусе и это включено в настройках.
  async function notifyDone() {
    if (localStorage.getItem("kiln:notify") === "off") return;
    if (document.hasFocus()) return;
    try {
      let ok = await isPermissionGranted();
      if (!ok) ok = (await requestPermission()) === "granted";
      if (ok) sendNotification({ title: "Kiln", body: "Ответ готов" });
    } catch {
      /* уведомления недоступны в этой системе */
    }
  }

  async function runAssistant(
    history: { role: string; content: string }[],
    botId: number,
    extra = "",
    mcpServers: { name: string; command: string }[] = enabledMcpSpecs(),
  ) {
    const key = String(botId);
    acc.current[key] = { text: "", tokens: 0, started: 0 };
    setLive({ tokens: 0, tps: 0 });
    try {
      const systemContent = [
        (settings.system_prompt || DEFAULT_SETTINGS.system_prompt).trim(),
        mode === "coding" ? CODING_INSTRUCTION : "",
        extra,
      ]
        .filter(Boolean)
        .join("\n\n");
      // Первый запрос грузит модель (десятки секунд); повторные вызовы сразу возвращаются.
      await invoke("start_model");
      const result = await invoke<ChatResult>("chat_stream", {
        id: key,
        messages: [{ role: "system", content: systemContent }, ...history],
        mcpServers,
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
        notifyDone();
        updateStats((prev) => ({
          repliesGenerated: prev.repliesGenerated + 1,
          charsGenerated: prev.charsGenerated + full.length,
          secondsGenerating: prev.secondsGenerating + result.seconds,
          tokensGenerated: prev.tokensGenerated + result.tokens,
          lastTokensPerSecond: result.tokens_per_second,
          lastModel: shortModelName(modelPath),
          daily: addDaily(prev.daily, dayKey(), {
            replies: 1,
            tokens: result.tokens,
            seconds: result.seconds,
          }),
          recent: [
            ...prev.recent,
            { at: new Date().toISOString(), tps: result.tokens_per_second, tokens: result.tokens },
          ].slice(-60),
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

  function newChat() {
    if (busy) return;
    setMessages([]);
    setChatId(newChatId());
    setChatTitle(null);
    setInput("");
    setAttachments([]);
    setAttachNote(null);
    navigate("chat");
  }

  function openChat(c: SavedChat) {
    if (busy) return;
    const maxId = c.messages.reduce((a, m) => Math.max(a, m.id), 0);
    nextId.current = Math.max(nextId.current, maxId + 1);
    setMessages(c.messages);
    setChatId(c.id);
    setChatTitle(c.title);
    setInput("");
    setAttachments([]);
    setAttachNote(null);
    navigate("chat");
  }

  function deleteChat(id: string) {
    if (busy && id === chatId) return;
    setChats((prev) => persistChats(prev.filter((c) => c.id !== id)));
    if (id === chatId) {
      setMessages([]);
      setChatId(newChatId());
      setChatTitle(null);
    }
  }

  function refreshModels() {
    invoke<ModelInfo[]>("list_models")
      .then((list) => setModels(list.filter((m) => m.valid)))
      .catch(() => setModels([]));
  }

  async function selectModel(path: string) {
    setModelOpen(false);
    if (path === settings.active_model) return;
    try {
      const saved = await invoke<Settings>("save_settings", {
        settings: { ...settings, active_model: path },
      });
      handleSettingsSaved(saved);
    } catch (err) {
      setAttachNote(`Не удалось выбрать модель: ${String(err)}`);
    }
  }

  async function addFiles(list: FileList | null) {
    if (!list) return;
    const added: { name: string; text: string }[] = [];
    const skipped: string[] = [];
    for (const f of Array.from(list)) {
      if (f.size > 2_000_000) {
        skipped.push(`${f.name} (больше 2 МБ)`);
        continue;
      }
      const text = await f.text();
      if (text.includes("\u0000")) {
        skipped.push(`${f.name} (не текст)`);
        continue;
      }
      added.push({
        name: f.name,
        text: text.length > MAX_FILE_CHARS ? `${text.slice(0, MAX_FILE_CHARS)}\n…(обрезано)` : text,
      });
    }
    if (added.length) setAttachments((prev) => [...prev, ...added]);
    setAttachNote(skipped.length ? `Пропущено: ${skipped.join(", ")}` : null);
    setAttachOpen(false);
  }

  // Короткое название чата придумывает сама модель по первому сообщению.
  async function generateTitle(cid: string, userText: string) {
    const key = `title-${cid}`;
    acc.current[key] = { text: "", tokens: 0, started: 0 };
    try {
      await invoke("chat_stream", {
        id: key,
        messages: [
          {
            role: "system",
            content:
              "Придумай короткое название для чата: 2–4 слова, на языке сообщения, без кавычек и точки в конце. Ответь только названием.",
          },
          { role: "user", content: `/no_think\n${userText.slice(0, 1000)}` },
        ],
      });
      const raw = (acc.current[key]?.text ?? "")
        .replace(/<think>[\s\S]*?<\/think>/g, "")
        .split("\n")[0]
        .replace(/["«»“”*_`#]/g, "")
        .replace(/[.!?]+$/, "")
        .trim()
        .slice(0, 60);
      if (raw && chatIdRef.current === cid) setChatTitle(raw);
    } catch {
      /* название не критично: останется первое сообщение */
    } finally {
      delete acc.current[key];
    }
  }

  function toggleMcp(id: string) {
    toggleItem("mcp", id);
    setCatalogVersion((v) => v + 1);
  }

  async function toggleWebSearch() {
    const next = !settings.web_search_enabled;
    try {
      const saved = await invoke<Settings>("save_settings", {
        settings: { ...settings, web_search_enabled: next, tools_enabled: next ? true : settings.tools_enabled },
      });
      handleSettingsSaved(saved);
    } catch (err) {
      setAttachNote(`Не удалось сохранить настройку: ${String(err)}`);
    }
  }

  // Серверы, которые нужны агенту: выбранные через «/», иначе все включённые в каталоге.
  function enabledMcpSpecs(): { name: string; command: string }[] {
    return loadEnabled()
      .filter((x) => x.kind === "mcp")
      .map((x) => ({ name: x.name, command: x.detail }));
  }

  // Текст навыков, выбранных через «/», добавляется в системную инструкцию только для этого запроса.
  async function buildSkillContext(items: CmdItem[]): Promise<string> {
    if (items.length === 0) return "";
    const parts: string[] = [];
    for (const it of items) {
      if (it.kind === "mcp") continue;
      try {
        const text = it.content ?? (await invoke<string>("read_skill", { path: it.detail }));
        parts.push(`Навык «${it.name}»:\n${text}`);
      } catch (err) {
        parts.push(`Навык «${it.name}» не удалось прочитать: ${String(err)}`);
      }
    }
    if (parts.length === 0) return "";
    return `Пользователь активировал для этого запроса:\n\n${parts.join("\n\n---\n\n")}`;
  }

  async function send() {
    const text = input.trim();
    const files = attachments;
    const skillsNow = activeSkills;
    if ((!text && files.length === 0 && skillsNow.length === 0) || busy) return;
    setInput("");
    setAttachments([]);
    setActiveSkills([]);
    setSlashQuery(null);
    setAttachNote(null);
    setBusy(true);
    const userMsg: Msg = {
      id: nextId.current++,
      role: "user",
      text,
      files: files.length ? files : undefined,
      skills: skillsNow.length ? skillsNow.map((s) => s.name) : undefined,
      done: true,
    };
    const botId = nextId.current++;
    setMessages((m) => [...m, userMsg, { id: botId, role: "assistant", text: "", done: false }]);
    updateStats((prev) => ({
      messagesSent: prev.messagesSent + 1,
      daily: addDaily(prev.daily, dayKey(), { messages: 1 }),
    }));

    const history = [...messages, userMsg].map((m) => ({ role: m.role, content: contentOf(m) }));
    const cid = chatId;
    const needTitle = !chatTitle;
    const extra = await buildSkillContext(skillsNow);
    const mcpSel = skillsNow.filter((x) => x.kind === "mcp");
    const mcpServers = mcpSel.length
      ? mcpSel.map((x) => ({ name: x.name, command: x.detail }))
      : enabledMcpSpecs();
    await runAssistant(history, botId, extra, mcpServers);
    if (needTitle) generateTitle(cid, text || files[0]?.name || "");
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
    const history = kept.map((m) => ({ role: m.role, content: contentOf(m) }));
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

  const skillItems = loadEnabled().filter((x) => x.kind === "skill");
  const mcpAll = loadStore().mcp;
  const mcpOn = mcpAll.filter((x) => x.enabled).length;
  const skillsOn = activeSkills.filter((x) => x.kind === "skill").length;

  const modeSwitch = (m: Mode) => {
    setMode(m);
    navigate("chat");
  };
  const menus: MenuGroup[] = [
    {
      label: "Файл",
      items: [
        { label: "Новый чат", run: newChat, disabled: busy },
        { label: "Настройки", kbd: "Ctrl+,", run: () => navigate("settings") },
        { sep: true },
        { label: "Закрыть окно", run: () => void getCurrentWindow().close() },
      ],
    },
    {
      label: "Правка",
      items: [
        { label: "Копировать", kbd: "Ctrl+C", run: () => document.execCommand("copy") },
        { label: "Выделить всё", kbd: "Ctrl+A", run: () => document.execCommand("selectAll") },
      ],
    },
    {
      label: "Вид",
      items: [
        { label: "Показать меню чатов", kbd: "Ctrl+B", checked: sidebarOpen, run: () => setSidebarOpen((v) => !v) },
        { sep: true },
        { label: "Режим «Чат»", checked: mode === "chat", run: () => modeSwitch("chat") },
        { label: "Режим «Кодинг»", checked: mode === "coding", run: () => modeSwitch("coding") },
      ],
    },
    {
      label: "Переход",
      items: [
        { label: "Назад", kbd: "Alt+←", disabled: !canBack, run: goBack },
        { label: "Вперёд", kbd: "Alt+→", disabled: !canForward, run: goForward },
        { sep: true },
        { label: "Чат", run: () => navigate("chat") },
        { label: "Модели", run: () => navigate("models") },
        { label: "Инструменты", run: () => navigate("tools") },
        { label: "Плагины", run: () => navigate("plugins") },
        { label: "Статистика", run: () => navigate("stats") },
      ],
    },
    {
      label: "Справка",
      items: [
        { label: "О программе", run: () => navigate("settings") },
      ],
    },
  ];

  return (
    <div className="shell">
      <Titlebar
        menus={menus}
        canBack={canBack}
        canForward={canForward}
        onBack={goBack}
        onForward={goForward}
        mode={mode}
        onMode={modeSwitch}
      />
      <aside className={`sidebar ${sidebarOpen ? "" : "collapsed"}`}>
        <Brand busy={busy} />
        <nav className="nav">
          {PAGES.map((p) => (
            <button
              key={p.id}
              className={`nav-item ${page === p.id ? "active" : ""}`}
              onClick={() => navigate(p.id)}
            >
              <Icon name={p.icon} />
              {p.label}
            </button>
          ))}
        </nav>
        <div className="chat-section">
          <button className="new-chat" onClick={newChat} disabled={busy}>
            <Icon name="plus" size={16} />
            Новый чат
          </button>
          <div className="chat-list-title">Чаты</div>
          <div className="chat-list">
            {chats.length === 0 && <div className="chat-note">Сохранённых чатов пока нет</div>}
            {chats.map((c) => {
              const active = c.id === chatId && page === "chat";
              return (
                <div key={c.id} className={`chat-item ${active ? "active" : ""}`}>
                  <button
                    className="chat-open"
                    title={c.title}
                    disabled={busy && c.id !== chatId}
                    onClick={() => openChat(c)}
                  >
                    {c.title}
                  </button>
                  <button
                    className="chat-del"
                    aria-label="Удалить чат"
                    title="Удалить чат"
                    disabled={busy && c.id === chatId}
                    onClick={() => deleteChat(c.id)}
                  >
                    ×
                  </button>
                </div>
              );
            })}
          </div>
        </div>
        <div className="account" ref={accountRef}>
          {menuOpen && (
            <div className="menu" role="menu">
              <div className="menu-head">Локальный профиль</div>
              <button
                className="menu-item"
                role="menuitem"
                onClick={() => {
                  navigate("settings");
                  setMenuOpen(false);
                }}
              >
                <Icon name="settings" size={18} />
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
            <Icon name="chevronUp" size={14} className="account-chev" />
          </button>
        </div>
      </aside>
      <button
        type="button"
        className={`sidebar-toggle ${sidebarOpen ? "open" : "closed"}`}
        onClick={() => setSidebarOpen((v) => !v)}
        title={sidebarOpen ? "Скрыть меню (Ctrl+B)" : "Показать меню (Ctrl+B)"}
        aria-label={sidebarOpen ? "Скрыть меню" : "Показать меню"}
        aria-expanded={sidebarOpen}
      >
        <Icon name="panel" size={18} />
      </button>

      <main className="main">
        {page === "chat" && (
          <section className={`chat ${messages.length === 0 ? "is-empty" : ""}`}>
            <div className="thread" ref={scroller}>
              {messages.length === 0 && (
                <div className="empty fade-in">
                  <img src="/logo-mark.svg" alt="" className="hero-avatar" />
                  <h1>С чего начнём?</h1>
                  <p>Модель работает на твоём ПК. Ничего не уходит в облако.</p>
                </div>
              )}
              {messages.map((m, idx) => (
                <div key={m.id} className={`row ${m.role} fade-in`}>
                  {m.role === "assistant" && (
                    <>
                      <div className="who">
                        <Ember active={!m.done}>
                          <img src="/logo-mark.svg" alt="" className="mini ember-core" />
                        </Ember>
                        <span className="msg-name">{shortModelName(m.meta?.model || settings.active_model) || "Модель"}</span>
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
                        {!m.text && !m.done ? (
                          <ThinkingDots />
                        ) : (
                          <div className="md">
                            <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.text}</ReactMarkdown>
                          </div>
                        )}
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
                                <Icon name="check" size={16} />
                              ) : (
                                <Icon name="copy" size={16} />
                              )}
                            </button>
                            <button
                              className="icon-btn"
                              title="Перегенерировать"
                              aria-label="Перегенерировать"
                              disabled={busy}
                              onClick={() => regenerate(idx)}
                            >
                              <Icon name="refresh" size={16} />
                            </button>
                          </span>
                        </div>
                      )}
                    </>
                  )}
                  {m.role === "user" && (
                    <>
                      {m.skills && m.skills.length > 0 && (
                        <div className="att-chips">
                          {m.skills.map((n, i) => (
                            <span key={i} className="chip skill-chip">
                              /{n}
                            </span>
                          ))}
                        </div>
                      )}
                      {m.files && m.files.length > 0 && (
                        <div className="att-chips">
                          {m.files.map((f, i) => (
                            <span key={i} className="chip">
                              {f.name}
                            </span>
                          ))}
                        </div>
                      )}
                      {m.text && <div className="bubble user">{m.text}</div>}
                    </>
                  )}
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
            <form
              className="composer"
              ref={composerRef}
              onSubmit={(e) => {
                e.preventDefault();
                send();
              }}
            >
              {slashQuery !== null && (
                <div className="pop up slash-pop" role="listbox">
                  {(() => {
                    const items = loadEnabled().filter((it) =>
                      it.name.toLowerCase().includes(slashQuery.toLowerCase()),
                    );
                    if (items.length === 0) {
                      return (
                        <div className="pop-hint">
                          Нет включённых плагинов с таким именем. Добавьте их во вкладке «Плагины».
                        </div>
                      );
                    }
                    const idx = Math.min(slashIdx, items.length - 1);
                    return items.map((it, i) => (
                      <button
                        key={it.id}
                        type="button"
                        role="option"
                        aria-selected={i === idx}
                        className={`menu-item slash-item ${i === idx ? "on" : ""}`}
                        onMouseEnter={() => setSlashIdx(i)}
                        onClick={() => {
                          setActiveSkills((prev) => (prev.some((x) => x.id === it.id) ? prev : [...prev, it]));
                          setInput("");
                          setSlashQuery(null);
                        }}
                      >
                        <span>/{it.name}</span>
                        <span className="muted small">
                          {it.kind === "skill" ? "навык" : "плагин · MCP не подключён"}
                        </span>
                      </button>
                    ));
                  })()}
                </div>
              )}
              {(attachments.length > 0 || attachNote || activeSkills.length > 0) && (
                <div className="att-bar">
                  {activeSkills.map((s) => (
                    <span key={s.id} className="chip att-chip skill-chip">
                      /{s.name}
                      <button
                        type="button"
                        className="att-x"
                        aria-label={`Убрать ${s.name}`}
                        onClick={() => setActiveSkills((prev) => prev.filter((x) => x.id !== s.id))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {attachments.map((f, i) => (
                    <span key={i} className="chip att-chip">
                      {f.name}
                      <button
                        type="button"
                        className="att-x"
                        aria-label={`Убрать ${f.name}`}
                        onClick={() => setAttachments((prev) => prev.filter((_, j) => j !== i))}
                      >
                        ×
                      </button>
                    </span>
                  ))}
                  {attachNote && <span className="muted small">{attachNote}</span>}
                </div>
              )}
              <textarea
                value={input}
                onChange={(e) => {
                  const v = e.target.value;
                  setInput(v);
                  const m = /^\/(\S*)$/.exec(v);
                  setSlashQuery(m ? m[1] : null);
                  setSlashIdx(0);
                }}
                onKeyDown={(e) => {
                  if (slashQuery !== null) {
                    const items = loadEnabled().filter((it) =>
                      it.name.toLowerCase().includes(slashQuery.toLowerCase()),
                    );
                    const idx = Math.min(slashIdx, Math.max(items.length - 1, 0));
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setSlashQuery(null);
                      return;
                    }
                    if (items.length > 0 && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
                      e.preventDefault();
                      const step = e.key === "ArrowDown" ? 1 : -1;
                      setSlashIdx((idx + step + items.length) % items.length);
                      return;
                    }
                    if (items.length > 0 && e.key === "Enter" && !e.shiftKey) {
                      e.preventDefault();
                      const pick = items[idx];
                      setActiveSkills((prev) => (prev.some((x) => x.id === pick.id) ? prev : [...prev, pick]));
                      setInput("");
                      setSlashQuery(null);
                      return;
                    }
                  }
                  if (e.key === "Enter" && !e.shiftKey) {
                    e.preventDefault();
                    send();
                  }
                }}
                placeholder="Напиши сообщение или / чтобы активировать навык"
                rows={1}
              />
              <div className="composer-foot">
                <div className="cf-left">
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Добавить"
                    title="Добавить"
                    aria-expanded={attachOpen}
                    onClick={() => {
                      setModelOpen(false);
                      setAttachOpen((v) => !v);
                    }}
                  >
                    <Icon name="plus" size={18} />
                  </button>
                  {attachOpen && (
                    <div className="pop up plus-menu" role="menu">
                      <button
                        type="button"
                        className="menu-item mi"
                        role="menuitem"
                        onClick={() => {
                          setAttachOpen(false);
                          fileRef.current?.click();
                        }}
                      >
                        <Icon name="upload" />
                        <span className="mi-label">Прикрепить файл</span>
                        <kbd>Ctrl+U</kbd>
                      </button>
                      <div className="pop-sep" />
                      <div className="sub-wrap" onMouseEnter={() => setSub("skills")} onMouseLeave={() => setSub(null)}>
                        <button type="button" className="menu-item mi" role="menuitem" aria-expanded={sub === "skills"}>
                          <Icon name="book" />
                          <span className="mi-label">Навыки</span>
                          {skillsOn > 0 && <span className="mi-count">{skillsOn}</span>}
                          <Icon name="chevron" className="mi-chev" />
                        </button>
                        {sub === "skills" && (
                          <div className="pop sub-pop" role="menu">
                            {skillItems.length === 0 && <div className="pop-hint">Навыков пока нет</div>}
                            {skillItems.map((it) => {
                              const on = activeSkills.some((x) => x.id === it.id);
                              return (
                                <button
                                  key={it.id}
                                  type="button"
                                  className="menu-item mi"
                                  role="menuitemcheckbox"
                                  aria-checked={on}
                                  onClick={() =>
                                    setActiveSkills((prev) =>
                                      prev.some((x) => x.id === it.id)
                                        ? prev.filter((x) => x.id !== it.id)
                                        : [...prev, it],
                                    )
                                  }
                                >
                                  <span className="mi-check-slot">{on && <Icon name="check" />}</span>
                                  <span className="mi-label">{it.name}</span>
                                </button>
                              );
                            })}
                            <div className="pop-sep" />
                            <button
                              type="button"
                              className="menu-item mi"
                              role="menuitem"
                              onClick={() => {
                                setAttachOpen(false);
                                setCatalogTab("skill");
                              }}
                            >
                              <Icon name="catalog" />
                              <span className="mi-label">Каталог навыков…</span>
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="sub-wrap" onMouseEnter={() => setSub("plugins")} onMouseLeave={() => setSub(null)}>
                        <button type="button" className="menu-item mi" role="menuitem" aria-expanded={sub === "plugins"}>
                          <Icon name="plug" />
                          <span className="mi-label">Плагины (MCP)</span>
                          {mcpOn > 0 && <span className="mi-count">{mcpOn}</span>}
                          <Icon name="chevron" className="mi-chev" />
                        </button>
                        {sub === "plugins" && (
                          <div className="pop sub-pop" role="menu">
                            {mcpAll.length === 0 && <div className="pop-hint">Плагинов пока нет</div>}
                            {mcpAll.map((it) => (
                              <button
                                key={it.id}
                                type="button"
                                className="menu-item mi"
                                role="menuitemcheckbox"
                                aria-checked={it.enabled}
                                onClick={() => toggleMcp(it.id)}
                              >
                                <span className="mi-check-slot">{it.enabled && <Icon name="check" />}</span>
                                <span className="mi-label">{it.name}</span>
                              </button>
                            ))}
                            <div className="pop-sep" />
                            <button
                              type="button"
                              className="menu-item mi"
                              role="menuitem"
                              onClick={() => {
                                setAttachOpen(false);
                                setCatalogTab("mcp");
                              }}
                            >
                              <Icon name="catalog" />
                              <span className="mi-label">Каталог плагинов…</span>
                            </button>
                            <button
                              type="button"
                              className="menu-item mi"
                              role="menuitem"
                              onClick={() => {
                                setAttachOpen(false);
                                navigate("plugins");
                              }}
                            >
                              <Icon name="plug" />
                              <span className="mi-label">Управление плагинами…</span>
                            </button>
                          </div>
                        )}
                      </div>
                      <div className="pop-sep" />
                      <button
                        type="button"
                        className="menu-item mi"
                        role="menuitemcheckbox"
                        aria-checked={settings.web_search_enabled}
                        onClick={toggleWebSearch}
                      >
                        <Icon name="globe" />
                        <span className="mi-label">Веб-поиск</span>
                        {settings.web_search_enabled && <Icon name="check" className="mi-check" />}
                      </button>
                    </div>
                  )}
                  <input
                    ref={fileRef}
                    type="file"
                    multiple
                    hidden
                    onChange={(e) => {
                      addFiles(e.target.files);
                      e.target.value = "";
                    }}
                  />
                  <span className="cf-status">
                    {busy ? (
                      <>
                        <span className="gen-dot" />
                        <span className="muted">
                          {live && live.tokens > 0
                            ? `${live.tps.toFixed(1)} ток/с · ${live.tokens} ток.`
                            : "Загрузка модели…"}
                        </span>
                      </>
                    ) : stats.lastTokensPerSecond > 0 ? (
                      <span className="muted">Последняя скорость: {stats.lastTokensPerSecond.toFixed(1)} ток/с</span>
                    ) : null}
                  </span>
                </div>
                <div className="cf-right">
                  <button
                    type="button"
                    className="model-pick"
                    aria-expanded={modelOpen}
                    onClick={() => {
                      setAttachOpen(false);
                      if (!modelOpen) refreshModels();
                      setModelOpen((v) => !v);
                    }}
                  >
                    {settings.active_model ? shortModelName(settings.active_model) : "Выбрать модель"}
                    <Icon name="chevronDown" size={13} />
                  </button>
                  {modelOpen && (
                    <div className="pop up right" role="menu">
                      {models.length === 0 && <div className="pop-hint">Скачанных моделей пока нет</div>}
                      {models.map((m) => (
                        <button
                          key={m.path}
                          type="button"
                          className={`menu-item model-opt ${m.path === settings.active_model ? "on" : ""}`}
                          role="menuitemradio"
                          aria-checked={m.path === settings.active_model}
                          onClick={() => selectModel(m.path)}
                        >
                          <span>{shortModelName(m.path)}</span>
                          <span className="muted small">{formatBytes(m.size_bytes)}</span>
                        </button>
                      ))}
                      <div className="pop-sep" />
                      <button
                        type="button"
                        className="menu-item"
                        role="menuitem"
                        onClick={() => {
                          setModelOpen(false);
                          navigate("models");
                        }}
                      >
                        Управление моделями…
                      </button>
                    </div>
                  )}
                  {busy ? (
                    <button type="button" className="send" onClick={stop} aria-label="Остановить">
                      ■
                    </button>
                  ) : (
                    <button
                      type="submit"
                      disabled={!input.trim() && attachments.length === 0 && activeSkills.length === 0}
                      className="send"
                      aria-label="Отправить"
                    >
                      <Icon name="arrowUpLeft" size={16} />
                    </button>
                  )}
                </div>
              </div>
            </form>
          </section>
        )}

        {page === "models" && (
          <ModelsPage settings={settings} paths={paths} hw={hw} onSaved={handleSettingsSaved} />
        )}

        {page === "tools" && <ToolsPage settings={settings} onSaved={handleSettingsSaved} />}

        {page === "plugins" && <PluginsPage version={catalogVersion} onOpenCatalog={setCatalogTab} />}
        {catalogTab && (
          <CatalogModal
            kind={catalogTab}
            onClose={() => setCatalogTab(null)}
            onChanged={() => setCatalogVersion((v) => v + 1)}
          />
        )}

        {page === "stats" && <StatsPage stats={stats} />}

        {page === "settings" && (
          <SettingsPage settings={settings} paths={paths} onSaved={handleSettingsSaved} />
        )}
      </main>
    </div>
  );
}

export default App;
