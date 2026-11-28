import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';

export function localEnvironment(path = new URL('../.env.local', import.meta.url), inherited = process.env) {
  try {
    return { ...inherited, ...parseEnv(readFileSync(path, 'utf8').replace(/^\uFEFF/, '')) };
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { ...inherited };
  }
}

export function localPort(value, fallback) {
  const port = Number(value ?? fallback);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Porta inválida na configuração.');
  return port;
}
