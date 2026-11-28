import { createApp } from './app.mjs';
import { createDatabase, makePool } from './db.mjs';
import { localEnvironment } from './local-env.mjs';
import { configFromEnv } from './security.mjs';

const env = localEnvironment();
const config = configFromEnv(env);
const pool = makePool(env.DATABASE_URL);
const server = createApp({ db: createDatabase(pool), config, runLocalNotifications: true }).listen(config.apiPort, '127.0.0.1');
server.on('error', error => {
  console.error(error.code === 'EADDRINUSE'
    ? 'A porta da API ' + config.apiPort + ' já está em uso. Encerre a instância anterior ou ajuste PORT no .env.local.'
    : 'Falha ao iniciar a API: ' + (error.code ?? 'erro de rede'));
  process.exitCode = 1;
  void pool.end();
});
server.on('listening', () => console.log('API CS TRP 013 disponível na porta', server.address().port));
