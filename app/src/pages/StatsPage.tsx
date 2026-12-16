import { dayKey, type ReplyPoint, type Stats } from "../stats";
import { shortModelName } from "../types";

type Props = { stats: Stats };

function Card({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="card fade-in">
      <div className="card-value">{value}</div>
      <div className="card-label">{label}</div>
    </div>
  );
}

function lastDays(n: number): { key: string; label: string }[] {
  const out: { key: string; label: string }[] = [];
  const now = new Date();
  for (let i = n - 1; i >= 0; i -= 1) {
    const d = new Date(now);
    d.setDate(now.getDate() - i);
    out.push({
      key: dayKey(d),
      label: `${String(d.getDate()).padStart(2, "0")}.${String(d.getMonth() + 1).padStart(2, "0")}`,
    });
  }
  return out;
}

function BarChart({
  title,
  labels,
  values,
  unit,
}: {
  title: string;
  labels: string[];
  values: number[];
  unit: string;
}) {
  const W = 640;
  const H = 200;
  const PAD_B = 24;
  const PAD_T = 12;
  const n = values.length;
  const max = Math.max(1, ...values);
  const total = values.reduce((a, b) => a + b, 0);
  const slot = W / n;
  const bw = Math.max(4, slot * 0.6);
  const labelEvery = Math.ceil(n / 7);

  return (
    <div className="chart-card">
      <div className="chart-head">
        <span>{title}</span>
        <span className="muted small">
          {total.toLocaleString("ru-RU")} {unit}
        </span>
      </div>
      {total === 0 ? (
        <div className="chart-empty">Пока нет данных за этот период</div>
      ) : (
        <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label={title}>
          {values.map((v, i) => {
            const h = ((H - PAD_B - PAD_T) * v) / max;
            const x = i * slot + (slot - bw) / 2;
            const y = H - PAD_B - h;
            return (
              <g key={i}>
                <rect
                  x={x}
                  y={y}
                  width={bw}
                  height={v > 0 ? Math.max(h, 2) : 0}
                  rx={3}
                  style={{ fill: v > 0 ? "var(--accent)" : "var(--line)" }}
                >
                  <title>{`${labels[i]}: ${v} ${unit}`}</title>
                </rect>
                {(i % labelEvery === 0 || i === n - 1) && (
                  <text x={x + bw / 2} y={H - 6} textAnchor="middle" className="axis">
                    {labels[i]}
                  </text>
                )}
              </g>
            );
          })}
        </svg>
      )}
    </div>
  );
}

function LineChart({ title, points }: { title: string; points: ReplyPoint[] }) {
  const W = 640;
  const H = 200;
  const PAD_B = 24;
  const PAD_T = 12;
  const n = points.length;
  const max = Math.max(1, ...points.map((p) => p.tps));
  const avg = n ? points.reduce((a, p) => a + p.tps, 0) / n : 0;
  const last = n ? points[n - 1].tps : 0;
  const x = (i: number) => (n === 1 ? W / 2 : (i * W) / (n - 1));
  const y = (v: number) => H - PAD_B - ((H - PAD_B - PAD_T) * v) / max;
  const d = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(i).toFixed(1)},${y(p.tps).toFixed(1)}`).join(" ");

  return (
    <div className="chart-card">
      <div className="chart-head">
        <span>{title}</span>
        <span className="muted small">
          {n ? `последняя ${last.toFixed(1)} · средняя ${avg.toFixed(1)} ток/с` : ""}
        </span>
      </div>
      {n === 0 ? (
        <div className="chart-empty">Появится после первого ответа</div>
      ) : (
        <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label={title}>
          <line x1={0} x2={W} y1={H - PAD_B} y2={H - PAD_B} className="grid" />
          {n > 1 && <path d={d} className="line" />}
          {points.map((p, i) => (
            <circle key={i} cx={x(i)} cy={y(p.tps)} r={3} className="dot">
              <title>{`${p.tps.toFixed(1)} ток/с · ${p.tokens} ток.`}</title>
            </circle>
          ))}
          <text x={4} y={H - 6} className="axis">
            {n} ответов
          </text>
        </svg>
      )}
    </div>
  );
}

export default function StatsPage({ stats }: Props) {
  const avgSpeed = stats.secondsGenerating > 0 ? stats.tokensGenerated / stats.secondsGenerating : 0;
  const avgTime = stats.repliesGenerated > 0 ? stats.secondsGenerating / stats.repliesGenerated : 0;
  const days = lastDays(14);
  const daily = stats.daily ?? {};
  const dayVals = (pick: (d: { replies: number; tokens: number }) => number) =>
    days.map((d) => (daily[d.key] ? pick(daily[d.key]) : 0));
  const labels = days.map((d) => d.label);

  return (
    <section className="page fade-in">
      <h1>Статистика</h1>
      <p className="muted">Считается по реальным ответам модели на этом устройстве.</p>
      <div className="cards">
        <Card label="Заходов" value={stats.visits} />
        <Card label="Сообщений отправлено" value={stats.messagesSent} />
        <Card label="Ответов сгенерировано" value={stats.repliesGenerated} />
        <Card label="Символов в ответах" value={stats.charsGenerated.toLocaleString("ru-RU")} />
        <Card label="Токенов сгенерировано" value={stats.tokensGenerated.toLocaleString("ru-RU")} />
        <Card label="Время генерации, с" value={stats.secondsGenerating.toFixed(1)} />
        <Card label="Средняя скорость, ток/с" value={avgSpeed > 0 ? avgSpeed.toFixed(1) : "—"} />
        <Card label="Последняя скорость, ток/с" value={stats.lastTokensPerSecond > 0 ? stats.lastTokensPerSecond.toFixed(1) : "—"} />
        <Card label="Среднее время ответа, с" value={avgTime > 0 ? avgTime.toFixed(1) : "—"} />
        <Card label="Последняя модель" value={stats.lastModel ? shortModelName(stats.lastModel) : "—"} />
        <Card label="Первый запуск" value={new Date(stats.firstSeen).toLocaleDateString("ru-RU")} />
      </div>
      <div className="charts">
        <BarChart title="Ответы по дням (14 дней)" labels={labels} values={dayVals((d) => d.replies)} unit="отв." />
        <BarChart title="Токены по дням (14 дней)" labels={labels} values={dayVals((d) => d.tokens)} unit="ток." />
        <div className="chart-wide">
          <LineChart title="Скорость по ответам" points={(stats.recent ?? []).slice(-40)} />
        </div>
      </div>
    </section>
  );
}
