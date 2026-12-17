import path from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig, type PluginOption } from 'vite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  root: __dirname,
  plugins: [react() as PluginOption],
  build: {
    outDir: path.resolve(__dirname, '../dist/web'),
    emptyOutDir: true
  },
  server: {
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:4173',
        changeOrigin: true,
        bypass(req) {
          // Forward only same-origin requests from the local development UI.
          const host = req.headers.host;
          if (!['localhost', '127.0.0.1', '[::1]'].some((h) => host === `${h}:${req.socket.localPort}`)) {
            return false;
          }
          if (req.headers.origin !== undefined) {
            if (req.headers.origin !== `http://${host}`) return false;
            req.headers.origin = 'http://127.0.0.1:4173';
          }
        }
      }
    }
  }
});
