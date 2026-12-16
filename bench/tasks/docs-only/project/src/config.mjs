// Settings come from environment variables. Anything not set takes its default.

export const LOG_LEVELS = ['debug', 'info', 'warn', 'error'];

export const VARIABLES = [
  { name: 'APP_HOST', key: 'host', fallback: '127.0.0.1' },
  { name: 'APP_PORT', key: 'port', fallback: 3000 },
  { name: 'APP_LOG_LEVEL', key: 'logLevel', fallback: 'info' },
  { name: 'APP_CACHE_TTL', key: 'cacheTtlSeconds', fallback: 60 }
];

export function loadConfig(env = process.env) {
  const config = {};
  for (const { name, key, fallback } of VARIABLES) {
    const raw = env[name];
    config[key] = raw === undefined || raw === '' ? fallback : typeof fallback === 'number' ? Number(raw) : raw;
  }
  if (!Number.isInteger(config.port) || config.port < 1 || config.port > 65535) throw new Error('APP_PORT must be a whole number from 1 to 65535.');
  if (!Number.isFinite(config.cacheTtlSeconds) || config.cacheTtlSeconds < 0) throw new Error('APP_CACHE_TTL must be a number of seconds, 0 or more. 0 turns the cache off.');
  if (!LOG_LEVELS.includes(config.logLevel)) throw new Error('APP_LOG_LEVEL must be one of: ' + LOG_LEVELS.join(', ') + '.');
  return config;
}
