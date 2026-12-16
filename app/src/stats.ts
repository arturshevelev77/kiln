const KEY = "kiln:stats:v1";

export type DayStat = { messages: number; replies: number; tokens: number; seconds: number };
export type ReplyPoint = { at: string; tps: number; tokens: number };

export type Stats = {
  visits: number;
  firstSeen: string;
  lastSeen: string;
  messagesSent: number;
  repliesGenerated: number;
  charsGenerated: number;
  secondsGenerating: number;
  tokensGenerated: number;
  lastTokensPerSecond: number;
  lastModel: string;
  daily: Record<string, DayStat>;
  recent: ReplyPoint[];
};

const empty = (): Stats => {
  const now = new Date().toISOString();
  return {
    visits: 0,
    firstSeen: now,
    lastSeen: now,
    messagesSent: 0,
    repliesGenerated: 0,
    charsGenerated: 0,
    secondsGenerating: 0,
    tokensGenerated: 0,
    lastTokensPerSecond: 0,
    lastModel: "",
    daily: {},
    recent: [],
  };
};

export function dayKey(d: Date = new Date()): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const KEEP_DAYS = 120;

// Суточные счётчики для графиков. Старше KEEP_DAYS дней отбрасываем.
export function addDaily(
  daily: Record<string, DayStat>,
  key: string,
  delta: Partial<DayStat>,
): Record<string, DayStat> {
  const cur = daily[key] ?? { messages: 0, replies: 0, tokens: 0, seconds: 0 };
  const next: Record<string, DayStat> = {
    ...daily,
    [key]: {
      messages: cur.messages + (delta.messages ?? 0),
      replies: cur.replies + (delta.replies ?? 0),
      tokens: cur.tokens + (delta.tokens ?? 0),
      seconds: cur.seconds + (delta.seconds ?? 0),
    },
  };
  const cutoff = Date.now() - KEEP_DAYS * 86400000;
  for (const k of Object.keys(next)) {
    const t = new Date(`${k}T00:00:00`).getTime();
    if (t < cutoff) delete next[k];
  }
  return next;
}

export function loadStats(): Stats {
  try {
    const raw = localStorage.getItem(KEY);
    const parsed = raw ? JSON.parse(raw) : {};
    return { ...empty(), ...parsed };
  } catch {
    return empty();
  }
}

export function saveStats(s: Stats) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    /* storage unavailable: stats are best-effort */
  }
}

export function registerVisit(): Stats {
  const s = loadStats();
  s.visits += 1;
  s.lastSeen = new Date().toISOString();
  saveStats(s);
  return s;
}
