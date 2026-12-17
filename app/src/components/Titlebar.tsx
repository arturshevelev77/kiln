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

export default function Titlebar({
  menus,
  canBack,
  canForward,
  onBack,
  onForward,
  mode,
  onMode,
}: Props) {
  const [open, setOpen] = useState<number | null>(null);
  const barRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (open === null) return;
    const onDown = (e: MouseEvent) => {
      if (!barRef.current?.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(null);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const win = () => getCurrentWindow();

  return (
    <div className="titlebar" ref={barRef}>
      <div className="tb-left" data-tauri-drag-region>
        <img src="/logo.svg" alt="" className="tb-logo" data-tauri-drag-region />
        <button
          type="button"
          className="tb-iconbtn"
          onClick={onBack}
          disabled={!canBack}
          aria-label="Назад"
          title="Назад (Alt+←)"
        >
          ‹
        </button>
        <button
          type="button"
          className="tb-iconbtn"
          onClick={onForward}
          disabled={!canForward}
          aria-label="Вперёд"
          title="Вперёд (Alt+→)"
        >
          ›
        </button>
        {menus.map((g, i) => (
          <div key={g.label} className="tb-menu">
            <button
              type="button"
              className={`tb-menu-btn ${open === i ? "open" : ""}`}
              aria-haspopup="menu"
              aria-expanded={open === i}
              onClick={() => setOpen(open === i ? null : i)}
              onMouseEnter={() => {
                if (open !== null) setOpen(i);
              }}
            >
              {g.label}
            </button>
            {open === i && (
              <div className="tb-dropdown" role="menu">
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
                        setOpen(null);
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
            )}
          </div>
        ))}
      </div>

      <div className="tb-center" data-tauri-drag-region>
        <div className="mode-switch" role="tablist" aria-label="Режим">
          <button
            type="button"
            role="tab"
            aria-selected={mode === "chat"}
            onClick={() => onMode("chat")}
          >
            Чат
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mode === "coding"}
            onClick={() => onMode("coding")}
          >
            Кодинг
          </button>
        </div>
      </div>

      <div className="tb-controls">
        <button type="button" onClick={() => win().minimize()} aria-label="Свернуть" title="Свернуть">
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0 5h10" stroke="currentColor" strokeWidth="1" />
          </svg>
        </button>
        <button
          type="button"
          onClick={() => win().toggleMaximize()}
          aria-label="Развернуть"
          title="Развернуть"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <rect x="0.5" y="0.5" width="9" height="9" fill="none" stroke="currentColor" />
          </svg>
        </button>
        <button
          type="button"
          className="tb-close"
          onClick={() => win().close()}
          aria-label="Закрыть"
          title="Закрыть"
        >
          <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
            <path d="M0 0L10 10M10 0L0 10" stroke="currentColor" strokeWidth="1" />
          </svg>
        </button>
      </div>
    </div>
  );
}
