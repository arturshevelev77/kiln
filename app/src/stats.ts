const KEY = "kiln:stats:v1";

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
  };
};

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
