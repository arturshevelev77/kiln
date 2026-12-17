import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";

export type MenuItem =
  | { sep: true }
  | { label: string; kbd?: string; run: () => void; disabled?: boolean; checked?: boolean };

export type MenuGroup = { label: string; items: MenuItem[] };

type Props = {
  menus: MenuGroup[];
  canBack: boolean;
  canForward: boolean;
  onBack: () => void;
  onForward: () => void;
  mode: "chat" | "coding";
  onMode: (m: "chat" | "coding") => void;
};

const icon = {
  width: 16,
  height: 16,
  viewBox: "0 0 24 24",
  fill: "none",
  stroke: "currentColor",
  strokeWidth: 2,
  strokeLinecap: "round" as const,
  strokeLinejoin: "round" as const,
  "aria-hidden": true,
};

export default function Titlebar({
  menus,
  canBack,
  canForward,
  onBack,
  onForward,
  mode,
  onMode,
}: Props) {
  const [open, setOpen] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!barRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  useEffect(() => {
    const w = getCurrentWindow();
    const sync = () => {
      w.isMaximized()
        .then((m) => {
          setMaximized(m);
          document.documentElement.classList.toggle("is-max", m);
        })
        .catch(() => {});
    };
    sync();
    const un = w.onResized(sync);
    return () => {
      un.then((f) => f()).catch(() => {});
    };
  }, []);

  const win = () => getCurrentWindow();

  return (
    <div className="titlebar" ref={barRef}>
      <div className="tb-menu">
        <button
          type="button"
          className={`tb-btn ${open ? "open" : ""}`}
          aria-haspopup="menu"
          aria-expanded={open}
          aria-label="Меню"
          title="Меню"
          onClick={() => setOpen((v) => !v)}
        >
          <svg {...icon}>
            <path d="M4 7h16M4 12h16M4 17h16" />
          </svg>
        </button>
        {open && (
          <div className="tb-dropdown" role="menu">
            {menus.map((g) => (
              <div key={g.label}>
                <div className="tb-group">{g.label}</div>
                {g.items.map((it, j) =>
                  "sep" in it ? (
                    <div key={j} className="tb-sep" />
                  ) : (
                    <button
                      key={j}
                      type="button"
                      role="menuitem"
                      className="tb-item"
                      disabled={it.disabled}
                      onClick={() => {
                        setOpen(false);
                        it.run();
                      }}
                    >
                      <span>
                        {it.checked ? "✓ " : ""}
                        {it.label}
                      </span>
                      {it.kbd && <kbd>{it.kbd}</kbd>}
                    </button>
                  ),
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      <button
        type="button"
        className="tb-btn"
        onClick={onBack}
        disabled={!canBack}
        aria-label="Назад"
        title="Назад (Alt+←)"
      >
        <svg {...icon}>
          <path d="M15 18l-6-6 6-6" />
        </svg>
      </button>
      <button
        type="button"
        className="tb-btn"
        onClick={onForward}
        disabled={!canForward}
        aria-label="Вперёд"
        title="Вперёд (Alt+→)"
      >
        <svg {...icon}>
          <path d="M9 18l6-6-6-6" />
        </svg>
      </button>

      <div className="mode-pill" role="tablist" aria-label="Режим">
        <button
          type="button"
          role="tab"
          aria-selected={mode === "chat"}
          aria-label="Чат"
          title="Чат"
          onClick={() => onMode("chat")}
        >
          <svg {...icon}>
            <path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z" />
          </svg>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={mode === "coding"}
          aria-label="Кодинг"
          title="Кодинг"
          onClick={() => onMode("coding")}
        >
          <svg {...icon}>
            <path d="M16 18l6-6-6-6M8 6l-6 6 6 6" />
          </svg>
        </button>
      </div>

      <div className="tb-drag" data-tauri-drag-region />

      <div className="tb-controls">
        <button type="button" onClick={() => win().minimize()} aria-label="Свернуть" title="Свернуть">
          <svg {...icon}>
            <path d="M5 12h14" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => win().toggleMaximize()}
          aria-label={maximized ? "Восстановить" : "Развернуть"}
          title={maximized ? "Восстановить" : "Развернуть"}
        >
          <svg {...icon}>
            {maximized ? (
              <>
                <rect x="8" y="4" width="12" height="12" rx="2" />
                <path d="M16 16v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2h2" />
              </>
            ) : (
              <rect x="5" y="5" width="14" height="14" rx="2" />
            )}
          </svg>
        </button>
        <button type="button" className="tb-close" onClick={() => win().close()} aria-label="Закрыть" title="Закрыть">
          <svg {...icon}>
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>
      </div>
    </div>
  );
}
