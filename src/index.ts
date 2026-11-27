import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createApp,
  DEFAULT_HOST,
  DEFAULT_PORT,
  getDefaultStateFilePath,
} from './server/app.js';

export interface ServerEnvConfig {
  host: string;
  port: number;
  stateFilePath: string;
}

export function resolveServerConfigFromEnv(
  env: Record<string, string | undefined>,
): ServerEnvConfig {
  const host = env.HOST?.trim() || DEFAULT_HOST;
  const rawPort = env.PORT?.trim();
  let port = DEFAULT_PORT;
  if (rawPort) {
    const parsed = Number.parseInt(rawPort, 10);
    if (Number.isInteger(parsed) && parsed >= 0 && parsed <= 65535) {
      port = parsed;
    }
  }
  const stateFilePath = env.STATE_FILE_PATH?.trim() || getDefaultStateFilePath();
  return { host, port, stateFilePath };
}

async function main(): Promise<void> {
  const config = resolveServerConfigFromEnv(process.env);
  const app = createApp(config);
  const address = await app.start();

  console.log(`[mcp-test-client] Console listening at ${address.baseUrl}`);
  console.log(`[mcp-test-client] State persisted at ${config.stateFilePath}`);

  let closing = false;
  const shutdown = async (signal: string) => {
    if (closing) return;
    closing = true;
    console.log(`[mcp-test-client] Received ${signal}, shutting down...`);
    try {
      await app.close();
      process.exit(0);
    } catch (error) {
      console.error('[mcp-test-client] Error during shutdown:', error);
      process.exit(1);
    }
  };

  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
}

const isDirectExecution =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  void main().catch((error) => {
    console.error('[mcp-test-client] Failed to start:', error);
    process.exit(1);
  });
}
