// 前端开发服务的配置。
import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

const backend = process.env.CYRANO_BACKEND_URL ?? 'http://127.0.0.1:3000'

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: Number(process.env.CYRANO_WEB_PORT ?? 5173),
    strictPort: true,
    // 开发时把接口请求转给后端，前端代码里不用区分开发和正式环境的地址。
    proxy: {
      '/api': backend,
    },
  },
  build: {
    outDir: 'dist',
  },
})
