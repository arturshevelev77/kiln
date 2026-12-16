export type Hardware = {
  cpu_model: string;
  cpu_threads: number;
  ram_total_mb: number;
  gpu_name: string | null;
  gpu_vram_mb: number | null;
};

export type Settings = {
  models_dir: string | null;
  active_model: string | null;
  n_gpu_layers: number | null;
  ctx_size: number | null;
  threads: number | null;
  temperature: number;
  system_prompt: string;
  theme: "dark" | "light" | "system";
  tools_enabled: boolean;
  web_search_enabled: boolean;
  web_fetch_enabled: boolean;
  shell_enabled: boolean;
  shell_allowlist: string[];
  llama_dir: string | null;
};

export const DEFAULT_SETTINGS: Settings = {
  models_dir: null,
  active_model: null,
  n_gpu_layers: null,
  ctx_size: null,
  threads: null,
  temperature: 0.7,
  system_prompt: "Ты помогаешь пользователю в приложении Kiln. Отвечай на языке пользователя.",
  theme: "dark",
  tools_enabled: false,
  web_search_enabled: true,
  web_fetch_enabled: true,
  shell_enabled: false,
  shell_allowlist: [
    "ls",
    "pwd",
    "uname",
    "df",
    "free",
    "date",
    "whoami",
    "echo",
    "cat",
    "head",
    "tail",
    "wc",
  ],
  llama_dir: null,
};

export type Paths = {
  models_dir: string;
  models_dir_auto: boolean;
  llama_dir: string;
  llama_server_found: boolean;
};

export type ModelInfo = {
  name: string;
  path: string;
  size_bytes: number;
  arch: string | null;
  n_layers: number | null;
  ctx_train: number | null;
  n_embd: number | null;
  n_head: number | null;
  n_head_kv: number | null;
  modified: number | null;
  valid: boolean;
  error: string | null;
};

export type GgufInfo = {
  arch: string;
  n_layers: number | null;
  ctx_train: number | null;
  n_embd: number | null;
  n_head: number | null;
  n_head_kv: number | null;
  file_size: number;
};

export type Plan = {
  n_gpu_layers: number;
  ctx_size: number;
  threads: number;
  flash_attn: boolean;
  kv_type: string;
  full_offload: boolean;
  fits: boolean;
  explanation: string;
  warnings: string[];
};

export type AutotunePreview = {
  model: string;
  info: GgufInfo;
  plan: Plan;
  effective_n_gpu_layers: number;
  effective_ctx_size: number;
  effective_threads: number;
  overridden: boolean;
};

export type QuantAdvice = {
  quant: string;
  approx_size_mb: number;
  note: string;
};

export type DownloadProgress = {
  id: string;
  filename: string;
  downloaded: number;
  total: number | null;
  speed: number;
  status: string;
  message: string | null;
  sha256: string | null;
};

export type ServerStatus = {
  running: boolean;
  owned: boolean;
  model: string | null;
  port: number;
};

export type ChatResult = {
  cancelled: boolean;
  tokens: number;
  seconds: number;
  tokens_per_second: number;
  model: string;
};

export function baseName(path: string | null | undefined): string {
  if (!path) return "";
  const normalized = path.replace(/\\/g, "/");
  const parts = normalized.split("/");
  return parts[parts.length - 1] || path;
}

export function shortModelName(path: string | null | undefined): string {
  const name = baseName(path).replace(/\.gguf$/i, "");
  return name.replace(/[-_.](Q\d+(_[A-Z0-9]+)*|F16|F32|BF16|IQ\d\w*)$/i, "") || name;
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 Б";
  const units = ["Б", "КБ", "МБ", "ГБ", "ТБ"];
  let v = bytes;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(i >= 3 ? 2 : 1)} ${units[i]}`;
}
