// Плагины (MCP-серверы) и навыки (SKILL.md). Хранятся в localStorage на этом устройстве.
export type CatalogKind = "skill" | "mcp";

export type Item = {
  id: string;
  name: string;
  detail: string; // MCP: команда запуска; навык: путь к папке со SKILL.md
  description: string;
  enabled: boolean;
  content?: string; // текст навыка, если он встроен в приложение
};

export type Store = { skills: Item[]; mcp: Item[] };

export type CmdItem = { id: string; name: string; detail: string; kind: CatalogKind; content?: string };

export type CatalogEntry = { name: string; description: string; detail: string; content?: string };

const KEY = "kiln:plugins:v1";

function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

export function loadStore(): Store {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (parsed && Array.isArray(parsed.skills) && Array.isArray(parsed.mcp)) return parsed as Store;
  } catch {
    /* повреждённые данные: начинаем с пустого списка */
  }
  return { skills: [], mcp: [] };
}

function persist(s: Store): Store {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* best-effort */
  }
  return s;
}

const listKey = (kind: CatalogKind): keyof Store => (kind === "skill" ? "skills" : "mcp");

export function addItem(kind: CatalogKind, entry: CatalogEntry): Store {
  const s = loadStore();
  const k = listKey(kind);
  if (s[k].some((x) => x.name === entry.name)) return s;
  return persist({ ...s, [k]: [...s[k], { id: newId(), enabled: true, ...entry }] });
}

export function toggleItem(kind: CatalogKind, id: string): Store {
  const s = loadStore();
  const k = listKey(kind);
  return persist({ ...s, [k]: s[k].map((x) => (x.id === id ? { ...x, enabled: !x.enabled } : x)) });
}

export function removeItem(kind: CatalogKind, id: string): Store {
  const s = loadStore();
  const k = listKey(kind);
  return persist({ ...s, [k]: s[k].filter((x) => x.id !== id) });
}

export function loadEnabled(): CmdItem[] {
  const s = loadStore();
  const pick = (xs: Item[], kind: CatalogKind): CmdItem[] =>
    xs
      .filter((x) => x.enabled)
      .map((x) => ({ id: x.id, name: x.name, detail: x.detail, kind, content: x.content }));
  return [...pick(s.skills, "skill"), ...pick(s.mcp, "mcp")];
}

// Готовые MCP-серверы из официального репозитория modelcontextprotocol и популярные сторонние.
// Команды проверены по документации пакетов; если что-то изменилось, поправьте в «Своё».
export const MCP_CATALOG: CatalogEntry[] = [
  {
    name: "Файлы",
    description: "Чтение и запись файлов внутри разрешённой папки. Замените путь на свой.",
    detail: "npx -y @modelcontextprotocol/server-filesystem ~/Documents",
  },
  {
    name: "Память",
    description: "Хранит факты между разговорами в виде графа знаний.",
    detail: "npx -y @modelcontextprotocol/server-memory",
  },
  {
    name: "Веб-страницы",
    description: "Загружает страницу по адресу и отдаёт её текст. Нужен uv.",
    detail: "uvx mcp-server-fetch",
  },
  {
    name: "Время",
    description: "Текущее время и часовые пояса. Нужен uv.",
    detail: "uvx mcp-server-time",
  },
  {
    name: "Git",
    description: "История, diff и коммиты локального репозитория. Укажите путь к репозиторию.",
    detail: "uvx mcp-server-git --repository ~/projects/repo",
  },
  {
    name: "GitHub",
    description: "Issues, pull request и файлы GitHub. Нужна переменная GITHUB_PERSONAL_ACCESS_TOKEN.",
    detail: "npx -y @modelcontextprotocol/server-github",
  },
  {
    name: "Пошаговое рассуждение",
    description: "Помогает разбить сложную задачу на шаги и пересматривать их.",
    detail: "npx -y @modelcontextprotocol/server-sequential-thinking",
  },
  {
    name: "Документация библиотек",
    description: "Актуальная документация библиотек по их названию (Context7).",
    detail: "npx -y @upstash/context7-mcp",
  },
  {
    name: "Браузер",
    description: "Открыть страницу, кликнуть, прочитать содержимое (Playwright).",
    detail: "npx @playwright/mcp@latest",
  },
  {
    name: "Поиск Brave",
    description: "Веб-поиск через Brave Search. Нужен ключ BRAVE_API_KEY.",
    detail: "npx -y @modelcontextprotocol/server-brave-search",
  },
];

// Навыки встроены в приложение: это короткие инструкции, их не надо скачивать.
export const SKILL_CATALOG: CatalogEntry[] = [
  {
    name: "Краткий конспект",
    description: "Сжимает текст до главных мыслей и ключевых терминов.",
    detail: "builtin",
    content: `# Краткий конспект
Когда просят пересказать или сжать текст:
1. Дай 3–5 главных мыслей списком.
2. Выдели ключевые термины с короткими определениями.
3. В конце одна строка: о чём текст в целом.
Не добавляй того, чего нет в тексте.`,
  },
  {
    name: "Ревью кода",
    description: "Проверяет код на ошибки, краевые случаи и читаемость.",
    detail: "builtin",
    content: `# Ревью кода
Проверяй код по порядку: корректность, краевые случаи, обработку ошибок, утечки ресурсов, читаемость, безопасность.
Для каждой проблемы укажи серьёзность (критично, важно, стиль), место в коде и предложенное исправление.
Если кода мало для вывода, так и скажи.`,
  },
  {
    name: "Деловое письмо",
    description: "Пишет вежливое деловое письмо: цель в первом абзаце, понятный следующий шаг.",
    detail: "builtin",
    content: `# Деловое письмо
Пиши кратко и вежливо: тема в одну строку, в первом абзаце цель письма, дальше детали, в конце понятный следующий шаг.
Без канцелярита и лишних извинений. Если адресат и тон не заданы, предложи нейтральный вариант.`,
  },
  {
    name: "Объяснение для новичка",
    description: "Объясняет тему без жаргона: аналогия, шаги, мини-проверка.",
    detail: "builtin",
    content: `# Объяснение для новичка
Объясняй без жаргона или с коротким определением терминов.
Сначала простая аналогия из повседневной жизни, затем шаги по порядку, в конце один вопрос для самопроверки.`,
  },
  {
    name: "Сравнение вариантов",
    description: "Сравнивает варианты по критериям в таблице и даёт рекомендацию.",
    detail: "builtin",
    content: `# Сравнение вариантов
Когда просят выбрать между вариантами: составь таблицу с критериями, отметь сильные и слабые стороны каждого,
затем дай рекомендацию и условие, при котором выбор изменится.`,
  },
  {
    name: "Проверка фактов",
    description: "Отделяет точно известное от предположений и не выдумывает источники.",
    detail: "builtin",
    content: `# Проверка фактов
Отделяй то, что точно известно, от того, в чём не уверен. Если данные могут устареть, так и скажи и предложи проверить источник.
Не выдумывай ссылки, цифры и названия.`,
  },
  {
    name: "Перевод с сохранением терминов",
    description: "Переводит текст, технические термины оставляет в оригинале.",
    detail: "builtin",
    content: `# Перевод с сохранением терминов
Переводи на язык запроса, смысл важнее дословности. Технические термины оставляй в оригинале,
при первом упоминании добавь перевод в скобках.`,
  },
];

// ---- Импорт навыков по ссылке ----
// Понимает: ссылку на SKILL.md (github.com/.../blob/... или raw) и ссылку на папку с навыками
// (github.com/.../tree/...), где каждая подпапка содержит SKILL.md.
const MAX_SKILL_CHARS = 12000; // маленькая модель плохо держит длинные инструкции
const MAX_DIR_SKILLS = 40;

export function parseSkillMd(text: string, fallbackName: string): CatalogEntry | null {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text.trim() + "\n");
  if (!m) return null;
  const fm: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-zA-Z-]+):\s*(.*)$/.exec(line.trim());
    if (kv) fm[kv[1]] = kv[2].replace(/^["']|["']$/g, "");
  }
  const body = m[2].trim();
  if (!body) return null;
  return {
    name: fm.name || fallbackName,
    description: (fm.description || "Навык по ссылке").slice(0, 300),
    detail: "",
    content: body.slice(0, MAX_SKILL_CHARS),
  };
}

type GithubSource = { owner: string; repo: string; ref: string; path: string; isDir: boolean };

function parseGithub(input: string): GithubSource | null {
  let u: URL;
  try {
    u = new URL(input.trim());
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.hostname !== "github.com") return null;
  const parts = u.pathname.split("/").filter(Boolean);
  if (parts.length < 4 || (parts[2] !== "tree" && parts[2] !== "blob")) return null;
  const [owner, repo, , ref, ...rest] = parts;
  return { owner, repo, ref, path: rest.join("/"), isDir: parts[2] === "tree" };
}

async function fetchText(url: string): Promise<string> {
  const r = await fetch(url);
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.text();
}

export type ImportResult = { added: number; skipped: number; errors: string[] };

export async function importFromUrl(input: string): Promise<ImportResult> {
  const result: ImportResult = { added: 0, skipped: 0, errors: [] };
  const add = (entry: CatalogEntry) => {
    const before = loadStore().skills.length;
    const next = addItem("skill", entry);
    if (next.skills.length > before) result.added++;
    else result.skipped++;
  };

  const src = parseGithub(input);
  if (src && src.isDir) {
    const apiUrl = `https://api.github.com/repos/${src.owner}/${src.repo}/contents/${src.path}?ref=${src.ref}`;
    const r = await fetch(apiUrl, { headers: { Accept: "application/vnd.github+json" } });
    if (!r.ok) throw new Error(`GitHub вернул ${r.status}: проверьте ссылку или подождите (лимит запросов)`);
    const items: { name: string; type: string }[] = await r.json();
    const dirs = items.filter((i) => i.type === "dir").slice(0, MAX_DIR_SKILLS);
    for (const d of dirs) {
      const rawUrl = `https://raw.githubusercontent.com/${src.owner}/${src.repo}/${src.ref}/${[src.path, d.name, "SKILL.md"]
        .filter(Boolean)
        .join("/")}`;
      try {
        const entry = parseSkillMd(await fetchText(rawUrl), d.name);
        if (entry) add({ ...entry, detail: rawUrl });
        else result.errors.push(`${d.name}: нет SKILL.md`);
      } catch (e) {
        result.errors.push(`${d.name}: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    return result;
  }

  // Ссылка на один файл: GitHub blob переводим в raw, остальное берём как есть.
  let url = input.trim();
  if (src && !src.isDir) url = `https://raw.githubusercontent.com/${src.owner}/${src.repo}/${src.ref}/${src.path}`;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error("Некорректная ссылка");
  }
  if (parsedUrl.protocol !== "https:") throw new Error("Нужна ссылка https://");
  const fallback = parsedUrl.pathname.split("/").filter(Boolean).slice(-2, -1)[0] ?? "skill";
  const entry = parseSkillMd(await fetchText(url), fallback);
  if (!entry) throw new Error("В файле нет блока frontmatter (---) или инструкции");
  add({ ...entry, detail: url });
  return result;
}
