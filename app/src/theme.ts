// Акцентный цвет Material You: одна величина (оттенок HSL), из которой CSS строит всю палитру
// и для светлой, и для тёмной темы (см. App.css, блок «Material You»).
export const ACCENT_PRESETS = [
  { name: "Синий", h: 215 },
  { name: "Бирюзовый", h: 180 },
  { name: "Зелёный", h: 140 },
  { name: "Янтарный", h: 40 },
  { name: "Розовый", h: 335 },
  { name: "Фиолетовый", h: 265 },
];

const KEY = "kiln:accent-h";
const DEFAULT_HUE = 215;

export function getAccentHue(): number {
  try {
    const raw = localStorage.getItem(KEY);
    const v = raw === null ? NaN : Number(raw);
    if (Number.isFinite(v) && v >= 0 && v < 360) return v;
  } catch {
    /* localStorage недоступен: используем значение по умолчанию */
  }
  return DEFAULT_HUE;
}

export function applyAccentHue(h: number): void {
  document.documentElement.style.setProperty("--seed-h", String(h));
}

export function setAccentHue(h: number): void {
  try {
    localStorage.setItem(KEY, String(h));
  } catch {
    /* best-effort */
  }
  applyAccentHue(h);
}
