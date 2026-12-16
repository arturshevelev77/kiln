import { useState } from "react";

type Item = { id: string; name: string; detail: string; enabled: boolean };
type Store = { skills: Item[]; mcp: Item[] };

const KEY = "kiln:plugins:v1";

function load(): Store {
  try {
    const parsed = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (parsed && Array.isArray(parsed.skills) && Array.isArray(parsed.mcp)) return parsed;
  } catch {
    /* повреждённые данные — начинаем с пустого списка */
  }
  return { skills: [], mcp: [] };
}

function save(s: Store) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* best-effort */
  }
}

function newId(): string {
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

type ListProps = {
  title: string;
  hint: string;
  namePlaceholder: string;
  detailPlaceholder: string;
  items: Item[];
  onAdd: (name: string, detail: string) => void;
  onToggle: (id: string) => void;
  onRemove: (id: string) => void;
};

function ItemList({ title, hint, namePlaceholder, detailPlaceholder, items, onAdd, onToggle, onRemove }: ListProps) {
  const [name, setName] = useState("");
  const [detail, setDetail] = useState("");
  const canAdd = name.trim().length > 0 && detail.trim().length > 0;

  return (
    <div className="panel">
      <h2>{title}</h2>
      <p className="muted small">{hint}</p>
      <form
        className="plugin-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!canAdd) return;
          onAdd(name.trim(), detail.trim());
          setName("");
          setDetail("");
        }}
      >
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder={namePlaceholder} />
        <input value={detail} onChange={(e) => setDetail(e.target.value)} placeholder={detailPlaceholder} />
        <button type="submit" className="btn primary small-btn" disabled={!canAdd}>
          Добавить
        </button>
      </form>
      {items.length === 0 ? (
        <p className="muted small">Пока пусто</p>
      ) : (
        <ul className="plugin-list">
          {items.map((it) => (
            <li key={it.id} className="plugin-item">
              <div className="plugin-main">
                <span>{it.name}</span>
                <span className="muted small plugin-detail">{it.detail}</span>
              </div>
              <label className="plugin-toggle">
                <input type="checkbox" checked={it.enabled} onChange={() => onToggle(it.id)} />
                <span className="small">{it.enabled ? "Вкл" : "Выкл"}</span>
              </label>
              <button className="btn ghost danger small-btn" onClick={() => onRemove(it.id)}>
                Удалить
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function PluginsPage() {
  const [store, setStore] = useState<Store>(load);

  function update(fn: (s: Store) => Store) {
    setStore((prev) => {
      const next = fn(prev);
      save(next);
      return next;
    });
  }

  function mutate(kind: keyof Store, fn: (items: Item[]) => Item[]) {
    update((s) => ({ ...s, [kind]: fn(s[kind]) }));
  }

  return (
    <section className="page fade-in">
      <h1>Плагины</h1>
      <p className="muted">
        Skills добавляют модели инструкции, MCP-серверы дают ей внешние инструменты. Сейчас здесь
        хранится список и переключатели; передача их агенту — следующий этап.
      </p>
      <div className="settings-grid">
        <ItemList
          title="Skills (плагины)"
          hint="Папка с SKILL.md: инструкции для конкретного типа задач."
          namePlaceholder="Название, например «Отчёты»"
          detailPlaceholder="Путь к папке со SKILL.md"
          items={store.skills}
          onAdd={(name, detail) => mutate("skills", (xs) => [...xs, { id: newId(), name, detail, enabled: true }])}
          onToggle={(id) => mutate("skills", (xs) => xs.map((x) => (x.id === id ? { ...x, enabled: !x.enabled } : x)))}
          onRemove={(id) => mutate("skills", (xs) => xs.filter((x) => x.id !== id))}
        />
        <ItemList
          title="MCP-серверы"
          hint="Команда запуска (stdio) или адрес сервера (SSE/HTTP)."
          namePlaceholder="Название, например «Файлы»"
          detailPlaceholder="npx -y @modelcontextprotocol/server-filesystem ~/docs"
          items={store.mcp}
          onAdd={(name, detail) => mutate("mcp", (xs) => [...xs, { id: newId(), name, detail, enabled: true }])}
          onToggle={(id) => mutate("mcp", (xs) => xs.map((x) => (x.id === id ? { ...x, enabled: !x.enabled } : x)))}
          onRemove={(id) => mutate("mcp", (xs) => xs.filter((x) => x.id !== id))}
        />
      </div>
    </section>
  );
}
