import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from '@tailwindcss/vite';

const backendPort = process.env.PIXEL_NET_CAFE_PORT ?? '4320';
const proxy = {
  '/api': { target: 'http://127.0.0.1:' + backendPort, changeOrigin: true },
  '/ws': { target: 'ws://127.0.0.1:' + backendPort, ws: true, changeOrigin: true },
};

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy,
  },
  preview: { proxy },
});
