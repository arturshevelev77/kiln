import { useCallback, useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import {
  baseName,
  formatBytes,
  type DownloadProgress,
  type Hardware,
  type ModelInfo,
  type Paths,
  type QuantAdvice,
  type Settings,
} from "../types";

type Props = {
  settings: Settings;
  paths: Paths | null;
  hw: Hardware | null;
  onSaved: (s: Settings) => void;
};

type VerifyState = { busy: boolean; hash?: string; error?: string };

const STATUS_LABEL: Record<string, string> = {
  downloading: "Скачивание",
  paused: "Пауза",
  verifying: "Проверка SHA-256",
  done: "Готово",
  error: "Ошибка",
  cancelled: "Отменено",
};

export default function ModelsPage({ settings, paths, hw, onSaved }: Props) {
  const [models, setModels] = useState<ModelInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [verify, setVerify] = useState<Record<string, VerifyState>>({});

  const [url, setUrl] = useState("");
  const [filename, setFilename] = useState("");
  const [sha, setSha] = useState("");
  const [dlError, setDlError] = useState("");
  const [downloads, setDownloads] = useState<DownloadProgress[]>([]);

  const [paramsB, setParamsB] = useState("8");
  const [advice, setAdvice] = useState<QuantAdvice | null>(null);
  const [adviceErr, setAdviceErr] = useState("");

  const refreshModels = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const list = await invoke<ModelInfo[]>("list_models");
      setModels(list);
    } catch (err) {
      setError(String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshModels();
  }, [refreshModels, paths?.models_dir, settings.models_dir]);

  useEffect(() => {
    let disposed = false;
    let unlisten: UnlistenFn | null = null;
    listen<DownloadProgress>("download-progress", (e) => {
      const p = e.payload;
      setDownloads((prev) => {
        const idx = prev.findIndex((d) => d.id === p.id);
        if (idx === -1) return [p, ...prev];
        const old = prev[idx];
        const next = {
          ...old,
          ...p,
          downloaded: p.status === "error" ? Math.max(old.downloaded, p.downloaded) : p.downloaded,
          total: p.total ?? old.total,
        };
        return prev.map((d, i) => (i === idx ? next : d));
      });
      if (p.status === "done") refreshModels();
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      if (unlisten) unlisten();
    };
  }, [refreshModels]);

  async function selectModel(model: ModelInfo) {
    try {
      const saved = await invoke<Settings>("save_settings", {
        settings: { ...settings, active_model: model.path },
      });
      onSaved(saved);
    } catch (err) {
      setError(String(err));
    }
  }

  async function deleteModel(model: ModelInfo) {
    if (!window.confirm(`Удалить ${model.name} (${formatBytes(model.size_bytes)})?`)) return;
    try {
      await invoke("delete_model", { path: model.path });
      const fresh = await invoke<Settings>("get_settings");
      onSaved(fresh);
      await refreshModels();
    } catch (err) {
      setError(String(err));
    }
  }

  async function verifyModel(model: ModelInfo) {
    setVerify((v) => ({ ...v, [model.path]: { busy: true } }));
    try {
      const res = await invoke<{ sha256: string }>("verify_model", { path: model.path });
      setVerify((v) => ({ ...v, [model.path]: { busy: false, hash: res.sha256 } }));
    } catch (err) {
      setVerify((v) => ({ ...v, [model.path]: { busy: false, error: String(err) } }));
    }
  }

  async function startDownload(e: React.FormEvent) {
    e.preventDefault();
    setDlError("");
    try {
      await invoke<string>("start_download", {
        url,
        filename: filename.trim() || null,
        sha256: sha.trim() || null,
      });
      setUrl("");
      setFilename("");
      setSha("");
    } catch (err) {
      setDlError(String(err));
    }
  }

  async function togglePause(d: DownloadProgress) {
    try {
      await invoke("pause_download", { id: d.id, paused: d.status !== "paused" });
    } catch (err) {
      setDlError(String(err));
    }
  }

  async function cancelDownload(d: DownloadProgress) {
    try {
      await invoke("cancel_download", { id: d.id });
    } catch (err) {
      setDlError(String(err));
    }
  }

  async function calcAdvice(e: React.FormEvent) {
    e.preventDefault();
    setAdviceErr("");
    setAdvice(null);
    try {
      const res = await invoke<QuantAdvice>("quant_advice", { paramsB: Number(paramsB) });
      setAdvice(res);
    } catch (err) {
      setAdviceErr(String(err));
    }
  }

  const activeName = settings.active_model ? baseName(settings.active_model) : "";
  const activePath = settings.active_model;

  return (
    <section className="page fade-in models-page">
      <div className="page-head">
        <div>
          <h1>Модели</h1>
          <p className="muted">
            GGUF-файлы в папке <code>{paths?.models_dir ?? "…"}</code>. Активная модель запускается через llama-server.
          </p>
        </div>
        <button className="btn ghost" onClick={refreshModels} disabled={loading}>
          {loading ? "Обновляю…" : "Обновить"}
        </button>
      </div>

      {hw && (
        <ul className="specs compact">
          <li>CPU: {hw.cpu_model} ({hw.cpu_threads} потоков)</li>
          <li>RAM: {(hw.ram_total_mb / 1024).toFixed(1)} ГБ</li>
          <li>
            GPU: {hw.gpu_name ?? "NVIDIA не найдена"}
            {hw.gpu_vram_mb ? `, ${(hw.gpu_vram_mb / 1024).toFixed(1)} ГБ VRAM` : ""}
          </li>
        </ul>
      )}

      {error && <div className="alert error">{error}</div>}

      <div className="panel">
        <h2>Установленные модели</h2>
        {models.length === 0 && !loading && (
          <p className="muted">
            В папке пока нет моделей .gguf. Скачай файл по ссылке ниже или положи GGUF в папку моделей.
          </p>
        )}
        <div className="model-list">
          {models.map((m) => {
            const active =
              activePath === m.path || (activePath !== null && baseName(activePath) === m.name) || activeName === m.name;
            const v = verify[m.path];
            return (
              <div key={m.path} className={`model-card ${active ? "active" : ""}`}>
                <div className="model-main">
                  <div className="model-title">
                    <strong>{m.name}</strong>
                    {active && <span className="badge ok">активная</span>}
                    {m.arch && <span className="badge">{m.arch}</span>}
                    {!m.valid && <span className="badge bad">повреждён</span>}
                  </div>
                  <div className="model-meta">
                    {formatBytes(m.size_bytes)}
                    {m.n_layers ? ` · ${m.n_layers} слоёв` : ""}
                    {m.ctx_train ? ` · контекст ${m.ctx_train}` : ""}
                    {m.n_embd ? ` · embd ${m.n_embd}` : ""}
                  </div>
                  <div className="model-path">{m.path}</div>
                  {m.error && <div className="warn-text small">{m.error}</div>}
                  {v?.hash && (
                    <div className="hash-line">
                      SHA-256: <code>{v.hash}</code>
                    </div>
                  )}
                  {v?.error && <div className="warn-text small">{v.error}</div>}
                </div>
                <div className="model-actions">
                  <button className="btn primary" disabled={active || !m.valid} onClick={() => selectModel(m)}>
                    {active ? "Выбрана" : "Использовать"}
                  </button>
                  <button className="btn ghost" disabled={v?.busy} onClick={() => verifyModel(m)}>
                    {v?.busy ? "Считаю…" : "Проверить SHA-256"}
                  </button>
                  <button className="btn danger ghost" onClick={() => deleteModel(m)}>
                    Удалить
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="two-col">
        <div className="panel">
          <h2>Скачать модель (Hugging Face)</h2>
          <form className="form-grid" onSubmit={startDownload}>
            <label className="field">
              <span>Ссылка на GGUF</span>
              <input
                type="url"
                required
                placeholder="https://huggingface.co/…/resolve/main/model-Q4_K_M.gguf"
                value={url}
                onChange={(e) => setUrl(e.target.value)}
              />
            </label>
            <div className="field-row">
              <label className="field">
                <span>Имя файла (необязательно)</span>
                <input
                  type="text"
                  placeholder="из ссылки"
                  value={filename}
                  onChange={(e) => setFilename(e.target.value)}
                />
              </label>
              <label className="field">
                <span>SHA-256 (необязательно)</span>
                <input
                  type="text"
                  placeholder="64 hex-символа"
                  value={sha}
                  onChange={(e) => setSha(e.target.value)}
                />
              </label>
            </div>
            <small className="muted">
              Скачивание идёт в <code>{paths?.models_dir ?? "папку моделей"}</code> с докачкой, паузой и проверкой
              целостности.
            </small>
            <div>
              <button className="btn primary" type="submit" disabled={!url.trim()}>
                Скачать
              </button>
            </div>
          </form>
          {dlError && <div className="alert error">{dlError}</div>}

          {downloads.length > 0 && (
            <div className="downloads">
              {downloads.map((d) => {
                const percent = d.total ? Math.min(100, (d.downloaded / d.total) * 100) : null;
                const terminal = d.status === "done" || d.status === "error" || d.status === "cancelled";
                return (
                  <div key={d.id} className={`download-row status-${d.status}`}>
                    <div className="download-head">
                      <strong>{d.filename}</strong>
                      <span className={`badge ${d.status === "done" ? "ok" : d.status === "error" ? "bad" : ""}`}>
                        {STATUS_LABEL[d.status] ?? d.status}
                      </span>
                      {!terminal && (
                        <span className="muted small">
                          {formatBytes(d.downloaded)}
                          {d.total ? ` / ${formatBytes(d.total)}` : ""}
                          {d.speed > 0 ? ` · ${formatBytes(d.speed)}/с` : ""}
                        </span>
                      )}
                    </div>
                    <div className="progress">
                      <div
                        className={`progress-bar ${percent === null ? "indeterminate" : ""}`}
                        style={percent !== null ? { width: `${percent}%` } : undefined}
                      />
                    </div>
                    {d.message && <div className="muted small">{d.message}</div>}
                    {d.sha256 && (
                      <div className="hash-line">
                        SHA-256: <code>{d.sha256}</code>
                      </div>
                    )}
                    <div className="download-actions">
                      {(d.status === "downloading" || d.status === "paused") && (
                        <>
                          <button className="btn ghost small-btn" onClick={() => togglePause(d)}>
                            {d.status === "paused" ? "Продолжить" : "Пауза"}
                          </button>
                          <button className="btn ghost danger small-btn" onClick={() => cancelDownload(d)}>
                            Отменить
                          </button>
                        </>
                      )}
                      {terminal && (
                        <button
                          className="btn ghost small-btn"
                          onClick={() => setDownloads((prev) => prev.filter((x) => x.id !== d.id))}
                        >
                          Скрыть
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="panel">
          <h2>Подбор квантования</h2>
          <p className="muted small">
            Подскажет, какое квантование модели поместится в твою видеопамять и RAM.
          </p>
          <form className="inline-field" onSubmit={calcAdvice}>
            <label className="field grow">
              <span>Размер модели, млрд параметров</span>
              <input
                type="number"
                min={0.1}
                max={1000}
                step={0.1}
                value={paramsB}
                onChange={(e) => setParamsB(e.target.value)}
              />
            </label>
            <button className="btn primary" type="submit">
              Подобрать
            </button>
          </form>
          {adviceErr && <div className="alert error">{adviceErr}</div>}
          {advice && (
            <div className="advice">
              <div className="advice-quant">{advice.quant}</div>
              <div>≈ {formatBytes(advice.approx_size_mb * 1024 * 1024)}</div>
              <p className="muted">{advice.note}</p>
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
