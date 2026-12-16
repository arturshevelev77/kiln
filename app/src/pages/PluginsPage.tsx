import { useEffect, useState } from "react";
import { loadStore, removeItem, toggleItem, type CatalogKind, type Item, type Store } from "../catalog";

type Props = { version: number; onOpenCatalog: (kind: CatalogKind) => void };

function Section({
  title,
  hint,
  kind,
  items,
  onChange,
  onOpen,
}: {
  title: string;
  hint: string;
  kind: CatalogKind;
  items: Item[];
  onChange: (s: Store) => void;
  onOpen: (kind: CatalogKind) => void;
}) {
  return (
    <div className="panel">
      <div className="panel-head">
        <h2>{title}</h2>
        <button type="button" className="btn small-btn" onClick={() => onOpen(kind)}>
          + Добавить
        </button>
      </div>
      <p className="muted small">{hint}</p>
      {items.length === 0 ? (
        <p className="muted small">Пока пусто. Добавьте из каталога или через «+» в поле ввода.</p>
      ) : (
        <ul className="plugin-list">
          {items.map((it) => (
            <li key={it.id} className="plugin-item">
              <div className="plugin-main">
                <span>{it.name}</span>
                <span className="muted small plugin-detail">{it.description || it.detail}</span>
              </div>
              <label className="plugin-toggle">
                <input type="checkbox" checked={it.enabled} onChange={() => onChange(toggleItem(kind, it.id))} />
                <span className="small">{it.enabled ? "Вкл" : "Выкл"}</span>
              </label>
              <button type="button" className="btn ghost danger small-btn" onClick={() => onChange(removeItem(kind, it.id))}>
                Удалить
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export default function PluginsPage({ version, onOpenCatalog }: Props) {
  const [store, setStore] = useState<Store>(loadStore);
  useEffect(() => {
    setStore(loadStore());
  }, [version]);

  return (
    <section className="page fade-in">
      <h1>Плагины и навыки</h1>
      <p className="muted">
        Плагин — это MCP-сервер: он даёт модели внешние инструменты. Навык — это инструкция (SKILL.md), она меняет, как
        модель отвечает. Активировать навык можно через «/» в поле ввода.
      </p>
      <div className="settings-grid">
        <Section
          title="Плагины (MCP-серверы)"
          hint="Серверы, которые можно подключить к модели. Подключение к агенту — следующий этап."
          kind="mcp"
          items={store.mcp}
          onChange={setStore}
          onOpen={onOpenCatalog}
        />
        <Section
          title="Навыки"
          hint="Инструкции для модели. Каждый навык действует только на тот запрос, где его активировали."
          kind="skill"
          items={store.skills}
          onChange={setStore}
          onOpen={onOpenCatalog}
        />
      </div>
    </section>
  );
}
