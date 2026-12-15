import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import "./App.css";

type Hardware = {
  cpu_model: string;
  cpu_threads: number;
  ram_total_mb: number;
  gpu_name: string | null;
  gpu_vram_mb: number | null;
};

function App() {
  const [hw, setHw] = useState<Hardware | null>(null);

  useEffect(() => {
    invoke<Hardware>("detect_hardware").then(setHw).catch(console.error);
  }, []);

  return (
    <div className="shell">
      <aside className="sidebar">
        <div className="brand">Kiln</div>
        <button className="nav active">Чат</button>
        <button className="nav">Модели</button>
        <button className="nav">Инструменты</button>
        <button className="nav">Настройки</button>
      </aside>
      <main className="main">
        <h1>Железо</h1>
        {hw ? (
          <ul className="specs">
            <li>CPU: {hw.cpu_model} ({hw.cpu_threads} потоков)</li>
            <li>RAM: {(hw.ram_total_mb / 1024).toFixed(1)} ГБ</li>
            <li>GPU: {hw.gpu_name ?? "не найдена (NVIDIA не обнаружена)"}{hw.gpu_vram_mb ? `, ${(hw.gpu_vram_mb / 1024).toFixed(1)} ГБ VRAM` : ""}</li>
          </ul>
        ) : (
          <p>Определяю железо…</p>
        )}
      </main>
    </div>
  );
}

export default App;
