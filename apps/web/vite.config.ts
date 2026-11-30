import { fileURLToPath } from 'node:url';
import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

export default defineConfig({
  plugins: [react(), tailwindcss()],
  /* `@/` 指向 src：shadcn CLI 拉下来的组件按这个别名写 import（见 components.json） */
  resolve: { alias: { '@': fileURLToPath(new URL('./src', import.meta.url)) } },
  server: {
    port: 5173,
    proxy: {
      '/api': 'http://localhost:3000',
      '/oidc/': 'http://localhost:3000',
      '/portal/authorize/': {
        target: 'http://localhost:3000',
        // The browser opens the React route with GET and posts the cookie-bound interaction to EAT.
        bypass: (request) => request.method === 'GET' ? '/index.html' : undefined,
      },
    },
  },
});
