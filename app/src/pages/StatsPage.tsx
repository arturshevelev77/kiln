import type { Stats } from "../stats";

type Props = { stats: Stats };

function Card({ label, value }: { label: string; value: string | number }) {
  return (
    <div className="card fade-in">
      <div className="card-value">{value}</div>
      <div className="card-label">{label}</div>
    </div>
  );
}

export default function StatsPage({ stats }: Props) {
  const avgSpeed = stats.secondsGenerating > 0 ? stats.tokensGenerated / stats.secondsGenerating : 0;
  const avgTime = stats.repliesGenerated > 0 ? stats.secondsGenerating / stats.repliesGenerated : 0;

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
        <Card label="Последняя модель" value={stats.lastModel || "—"} />
        <Card label="Первый запуск" value={new Date(stats.firstSeen).toLocaleDateString("ru-RU")} />
      </div>
    </section>
  );
}
