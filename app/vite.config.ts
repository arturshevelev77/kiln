import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'

// Порт 1420 совпадает с devUrl в src-tauri/tauri.conf.json.
// strictPort: если порт занят, падаем сразу, а не уходим на 5173 (иначе Tauri ждёт 180 с).
export default defineConfig({
  plugins: [react()],
  server: {
    port: 1420,
    strictPort: true,
  },
})
