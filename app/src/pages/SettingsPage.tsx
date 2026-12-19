import { useState as useNotifyState } from "react";
import { ACCENT_PRESETS, getAccentHue, setAccentHue } from "../theme";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import {
  DEFAULT_SETTINGS,
  type AutotunePreview,
  type Paths,
  type Settings,
} from "../types";

type Props = {
  settings: Settings;
  paths: Paths | null;
  onSaved: (s: Settings) => void;
};

function parseOptionalInt(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  const n = Number(t);
  return Number.isFinite(n) ? Math.round(n) : null;
}

export default function SettingsPage({ settings, paths, onSaved }: Props) {
  const [accent, setAccent] = useState(getAccentHue());
  const [draft, setDraft] = useState<Settings>(settings);
  const [preview, setPreview] = useState<AutotunePreview | null>(null);
  const [previewErr, setPreviewErr] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    setDraft(settings);
  }, [settings]);

  useEffect(() => {
    let disposed = false;
    invoke<AutotunePreview>("autotune_preview", { modelPath: draft.active_model })
      .then((p) => {
        if (!disposed) {
          setPreview(p);
          setPreviewErr("");
        }
      })
      .catch((err) => {
        if (!disposed) {
          setPreview(null);
          setPreviewErr(String(err));
        }
      });
    return () => {
      disposed = true;
    };
  }, [draft.active_model, settings]);

  function patch<K extends keyof Settings>(key: K, value: Settings[K]) {
    setDraft((d) => ({ ...d, [key]: value }));
    setSaved(false);
  }

  async function save() {
    setSaving(true);
    setError("");
    setSaved(false);
    try {
      const s = await invoke<Settings>("save_settings", { settings: draft });
      setDraft(s);
      onSaved(s);
      setSaved(true);
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  }

  const plan = preview?.plan;
  const overridden = preview?.overridden ?? false;

  return (
    <section className="page fade-in settings-page">
      <div className="page-head">
        <div>
          <h1>Настройки</h1>
          <p className="muted">Настройки сохраняются в папке конфигурации приложения и применяются к модели.</p>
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
          <h2>Модели и запуск</h2>

          <label className="field">
            <span>Папка моделей</span>
            <div className="inline-field">
              <input
                type="text"
                value={draft.models_dir ?? ""}
                placeholder={paths?.models_dir ?? "~/models"}
                onChange={(e) => patch("models_dir", e.target.value || null)}
              />
              <button className="btn ghost" onClick={() => patch("models_dir", null)} title="Выбрать диск автоматически">
                Авто
              </button>
            </div>
            <small className="muted">
              {draft.models_dir
                ? "Используется указанная папка."
                : `Авто: ${paths?.models_dir ?? "~/models"} (диск с наибольшим свободным местом)`}
            </small>
          </label>

          <label className="field">
            <span>Папка llama.cpp (где лежит llama-server)</span>
            <div className="inline-field">
              <input
                type="text"
                value={draft.llama_dir ?? ""}
                placeholder={paths?.llama_dir ?? "~/Applications/llama.cpp/bin"}
                onChange={(e) => patch("llama_dir", e.target.value || null)}
              />
              <button className="btn ghost" onClick={() => patch("llama_dir", null)} title="Вернуть стандартный путь">
                Авто
              </button>
            </div>
            <small className={paths?.llama_server_found ? "muted" : "warn-text"}>
              {paths?.llama_server_found
                ? `llama-server найден: ${paths.llama_dir}`
                : `llama-server не найден в ${paths?.llama_dir ?? "стандартной папке"}`}
            </small>
          </label>

          <div className="field">
            <span>Активная модель</span>
            <div className="readonly-value">
              {settings.active_model || (preview ? preview.model : "не выбрана")}
            </div>
            <small className="muted">Модель выбирается в разделе «Модели».</small>
          </div>
        </div>

        <div className="panel">
          <h2>Автоподбор под железо</h2>
          {previewErr && <div className="alert info">{previewErr}</div>}
          {plan && (
            <>
              <p className="plan-explain">{plan.explanation}</p>
              <div className="chips">
                <span className="chip">Слоёв на GPU: {plan.n_gpu_layers}</span>
                <span className="chip">Контекст: {plan.ctx_size}</span>
                <span className="chip">Потоки: {plan.threads}</span>
                <span className="chip">KV-кэш: {plan.kv_type}</span>
                <span className="chip">{plan.flash_attn ? "Flash Attention" : "Без Flash Attention"}</span>
                <span className={`chip ${plan.fits ? "ok" : "bad"}`}>
                  {plan.fits ? "Помещается" : "Не помещается"}
                </span>
                {plan.full_offload && <span className="chip ok">Полностью на GPU</span>}
              </div>
              {preview?.info && (
                <p className="muted small">
                  {preview.info.arch || "?"} · слоёв: {preview.info.n_layers ?? "?"} · обучен на контексте:{" "}
                  {preview.info.ctx_train ?? "?"}
                </p>
              )}
              {plan.warnings.map((w, i) => (
                <div key={i} className="alert warn">
                  {w}
                </div>
              ))}
              {overridden && (
                <div className="alert info">
                  Часть параметров задана вручную. Эффективно: слоёв GPU {preview?.effective_n_gpu_layers}, контекст{" "}
                  {preview?.effective_ctx_size}, потоков {preview?.effective_threads}.
                </div>
              )}
            </>
          )}

          <div className="field-row">
            <label className="field">
              <span>Слоёв на GPU</span>
              <input
                type="number"
                min={0}
                max={1000}
                value={draft.n_gpu_layers ?? ""}
                placeholder={plan ? `авто: ${plan.n_gpu_layers}` : "авто"}
                onChange={(e) => patch("n_gpu_layers", parseOptionalInt(e.target.value))}
              />
            </label>
            <label className="field">
              <span>Контекст</span>
              <input
                type="number"
                min={256}
                max={1048576}
                step={256}
                value={draft.ctx_size ?? ""}
                placeholder={plan ? `авто: ${plan.ctx_size}` : "авто"}
                onChange={(e) => patch("ctx_size", parseOptionalInt(e.target.value))}
              />
            </label>
            <label className="field">
              <span>Потоки CPU</span>
              <input
                type="number"
                min={1}
                max={256}
                value={draft.threads ?? ""}
                placeholder={plan ? `авто: ${plan.threads}` : "авто"}
                onChange={(e) => patch("threads", parseOptionalInt(e.target.value))}
              />
            </label>
          </div>
          <button
            className="btn ghost"
            onClick={() => setDraft((d) => ({ ...d, n_gpu_layers: null, ctx_size: null, threads: null }))}
          >
            Сбросить ручные параметры на авто
          </button>
        </div>

        <div className="panel">
          <h2>Генерация</h2>
          <label className="field">
            <span>Температура: {draft.temperature.toFixed(2)}</span>
            <input
              type="range"
              min={0}
              max={2}
              step={0.05}
              value={draft.temperature}
              onChange={(e) => patch("temperature", Number(e.target.value))}
            />
            <small className="muted">0 — точные ответы, 1–1.5 — более творческие.</small>
          </label>
          <label className="field">
            <span>Системный промпт</span>
            <textarea
              rows={5}
              value={draft.system_prompt}
              onChange={(e) => patch("system_prompt", e.target.value)}
            />
          </label>
          <button
            className="btn ghost"
            onClick={() => patch("system_prompt", DEFAULT_SETTINGS.system_prompt)}
          >
            Вернуть стандартный промпт
          </button>
        </div>

        <div className="panel">
          <h2>Интерфейс и инструменты</h2>
          <label className="field">
            <span>Тема</span>
            <select value={draft.theme} onChange={(e) => patch("theme", e.target.value as Settings["theme"])}>
              <option value="dark">Тёмная</option>
              <option value="light">Светлая</option>
              <option value="system">Как в системе</option>
            </select>
          </label>
          <div className="field accent-field">
            <span>Цвет акцента</span>
            <div className="swatches">
              {ACCENT_PRESETS.map((p) => (
                <button
                  key={p.h}
                  type="button"
                  className={`swatch ${accent === p.h ? "on" : ""}`}
                  title={p.name}
                  aria-label={p.name}
                  style={{ background: `hsl(${p.h} 60% 60%)` }}
                  onClick={() => {
                    setAccentHue(p.h);
                    setAccent(p.h);
                  }}
                />
              ))}
            </div>
          </div>
          <label className="toggle">
            <input
              type="checkbox"
              checked={draft.tools_enabled}
              onChange={(e) => patch("tools_enabled", e.target.checked)}
            />
            <span>
              Включить инструменты агента
              <small className="muted">Веб-поиск, чтение страниц и shell настраиваются во вкладке «Инструменты».</small>
            </span>
          </label>
          <NotifyToggle />
        </div>
        <AboutPanel />
      </div>
    </section>
  );
}


function NotifyToggle() {
  const [on, setOn] = useNotifyState(() => localStorage.getItem("kiln:notify") !== "off");
  return (
    <label className="toggle">
      <input
        type="checkbox"
        checked={on}
        onChange={(e) => {
          setOn(e.target.checked);
          try {
            localStorage.setItem("kiln:notify", e.target.checked ? "on" : "off");
          } catch {
            /* best-effort */
          }
        }}
      />
      <span>
        Уведомлять о готовом ответе
        <small className="muted">Показывается, если окно Kiln не в фокусе. Хранится на этом устройстве.</small>
      </span>
    </label>
  );
}

const REPO_URL = "https://github.com/arturshevelev77/kiln";

function AboutPanel() {
  const [version, setVersion] = useState<string>("");
  useEffect(() => {
    getVersion().then(setVersion).catch(() => setVersion(""));
  }, []);
  return (
    <div className="panel">
      <h2>О программе</h2>
      <div className="about">
        <img src="/logo.svg" alt="" className="about-logo" />
        <div>
          <div className="about-name">Kiln</div>
          <div className="muted small">Версия {version || "—"}</div>
        </div>
      </div>
      <ul className="about-list">
        <li>Лицензия: MIT</li>
        <li>
          Исходный код: <code>{REPO_URL}</code>
        </li>
        <li>Интерфейс: Tauri 2, React, TypeScript</li>
        <li>Инференс: llama.cpp (llama-server)</li>
      </ul>
    </div>
  );
}
