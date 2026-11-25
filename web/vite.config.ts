import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

const target = `http://127.0.0.1:${process.env.SERVER_PORT || 8787}`;

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
    port: Number(process.env.WEB_PORT) || 5180,
    strictPort: true,
    proxy: {
      '/api': target,
      '/ws': { target, ws: true },
    },
  },
});
