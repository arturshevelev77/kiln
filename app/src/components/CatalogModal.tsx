import { useEffect, useState, type FormEvent } from "react";
import {
  addItem,
  importFromUrl,
  loadStore,
  MCP_CATALOG,
  SKILL_CATALOG,
  type CatalogEntry,
  type CatalogKind,
} from "../catalog";

type Props = {
  kind: CatalogKind;
  onClose: () => void;
  onChanged: () => void;
};

export default function CatalogModal({ kind, onClose, onChanged }: Props) {
  const [tab, setTab] = useState<CatalogKind>(kind);
  const [query, setQuery] = useState("");
  const [, setTick] = useState(0);
  const [cName, setCName] = useState("");
  const [cDetail, setCDetail] = useState("");
  const [cDesc, setCDesc] = useState("");
  const [importUrl, setImportUrl] = useState("");
  const [importBusy, setImportBusy] = useState(false);
  const [importMsg, setImportMsg] = useState("");

  const store = loadStore();
  const installed = new Set((tab === "mcp" ? store.mcp : store.skills).map((x) => x.name));
  const q = query.trim().toLowerCase();
  const entries = (tab === "mcp" ? MCP_CATALOG : SKILL_CATALOG).filter(
    (e) => !q || e.name.toLowerCase().includes(q) || e.description.toLowerCase().includes(q),
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  function changed() {
    onChanged();
    setTick((t) => t + 1);
  }

  function install(entry: CatalogEntry) {
    addItem(tab, entry);
    changed();
  }

  async function doImport(e: FormEvent) {
    e.preventDefault();
    if (!importUrl.trim() || importBusy) return;
    setImportBusy(true);
    setImportMsg("Загружаю…");
    try {
      const r = await importFromUrl(importUrl);
      const parts = [`добавлено: ${r.added}`];
      if (r.skipped) parts.push(`уже были: ${r.skipped}`);
      if (r.errors.length) parts.push(`ошибки: ${r.errors.slice(0, 3).join("; ")}`);
      setImportMsg(parts.join(", "));
      if (r.added) changed();
    } catch (err) {
      setImportMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setImportBusy(false);
    }
  }

  function addCustom(e: FormEvent) {
    e.preventDefault();
    const name = cName.trim();
    const detail = cDetail.trim();
    if (!name || !detail) return;
    addItem(tab, {
      name,
      detail,
      description: cDesc.trim() || (tab === "mcp" ? "Свой MCP-сервер" : "Свой навык"),
    });
    setCName("");
    setCDetail("");
    setCDesc("");
    changed();
  }

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label="Каталог плагинов и навыков">
        <div className="modal-head">
          <div className="seg">
            <button type="button" className={tab === "mcp" ? "on" : ""} onClick={() => setTab("mcp")}>
              Плагины (MCP)
            </button>
            <button type="button" className={tab === "skill" ? "on" : ""} onClick={() => setTab("skill")}>
              Навыки
            </button>
          </div>
          <input
            className="modal-search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Поиск"
          />
          <button type="button" className="btn ghost small-btn" onClick={onClose}>
            Закрыть
          </button>
        </div>
        <div className="modal-body">
          <p className="muted small">
            {tab === "mcp"
              ? "Плагин — это MCP-сервер, он даёт модели внешние инструменты. После добавления он включён, но подключение к модели ещё не реализовано."
              : "Навык — это инструкция для модели. Активируется через «/» в поле ввода и действует на один запрос."}
          </p>
          {tab === "skill" && (
            <form className="import-row" onSubmit={doImport}>
              <input
                className="modal-search"
                value={importUrl}
                onChange={(e) => setImportUrl(e.target.value)}
                placeholder="Ссылка на SKILL.md или на папку skills на GitHub"
              />
              <button type="submit" className="btn small-btn" disabled={importBusy || !importUrl.trim()}>
                Импортировать
              </button>
              {importMsg && <span className="muted small">{importMsg}</span>}
            </form>
          )}
          <div className="cat-grid">
            {entries.map((en) => {
              const added = installed.has(en.name);
              return (
                <div key={en.name} className="cat-card">
                  <div className="cat-title">{en.name}</div>
                  <div className="muted small">{en.description}</div>
                  {tab === "mcp" && <code className="cat-code">{en.detail}</code>}
                  <button type="button" className="btn small-btn cat-add" disabled={added} onClick={() => install(en)}>
                    {added ? "Добавлено" : "Добавить"}
                  </button>
                </div>
              );
            })}
          </div>
          {entries.length === 0 && <p className="muted small">Ничего не найдено</p>}
          <form className="custom-form" onSubmit={addCustom}>
            <div className="cat-title">Своё</div>
            <input value={cName} onChange={(e) => setCName(e.target.value)} placeholder="Название" />
            <input
              value={cDetail}
              onChange={(e) => setCDetail(e.target.value)}
              placeholder={tab === "mcp" ? "Команда запуска" : "Путь к папке со SKILL.md"}
            />
            <input value={cDesc} onChange={(e) => setCDesc(e.target.value)} placeholder="Описание (необязательно)" />
            <button type="submit" className="btn primary small-btn" disabled={!cName.trim() || !cDetail.trim()}>
              Добавить
            </button>
          </form>
        </div>
      </div>
    </div>
  );
}
