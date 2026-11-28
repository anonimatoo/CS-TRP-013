import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { localEnvironment, localPort } from './server/local-env.mjs';

export default defineConfig(({ command }) => {
  const env = command === 'serve' ? localEnvironment() : {};
  const origin = new URL(env.APP_ORIGIN || 'http://localhost:5173');
  const port = localPort(origin.port || undefined, 5173);
  return {
    plugins: [react()],
    server: { port, strictPort: true, proxy: { '/api': 'http://127.0.0.1:' + localPort(env.PORT, 3001) } }
  };
});
