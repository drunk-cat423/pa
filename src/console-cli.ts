import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { startConsoleServer } from './console-server.js';

export interface ConsoleCliArgs {
  help: boolean;
  host: string;
  port: number;
  dataDir: string;
}

const HELP_TEXT = [
  '用法：node dist/console-cli.js [选项]',
  '',
  '选项：',
  '  --host <地址>       监听地址（仅允许 127.0.0.1 或 ::1，默认 127.0.0.1）',
  '  --port <端口>       监听端口（默认 4321）',
  '  --data-dir <目录>   PA 数据目录（默认读取 PA_DATA_DIR 或 .local/pa）',
  '  --help, -h          显示帮助信息',
].join('\n');

export function parseConsoleCliArgs(
  args: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): ConsoleCliArgs {
  let help = false;
  let host = '127.0.0.1';
  let port = 4321;
  let dataDir = resolve(cwd, env.PA_DATA_DIR?.trim() || '.local/pa');

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === '--help' || arg === '-h') {
      help = true;
      continue;
    }
    if (arg === '--host') {
      const next = args[++i];
      if (!next) throw new Error('--host 需要提供监听地址。');
      host = next;
      continue;
    }
    if (arg === '--port') {
      const next = args[++i];
      if (!next || !/^\d+$/.test(next)) throw new Error('--port 需要提供 0 到 65535 的整数。');
      const parsed = Number(next);
      if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > 65535) {
        throw new Error('--port 需要提供 0 到 65535 的整数。');
      }
      port = parsed;
      continue;
    }
    if (arg === '--data-dir') {
      const next = args[++i];
      if (!next || !next.trim()) throw new Error('--data-dir 需要提供有效路径。');
      dataDir = resolve(cwd, next);
      continue;
    }
    throw new Error(`未知参数：${arg}`);
  }

  return { help, host, port, dataDir };
}

export async function runConsoleCli(
  args: readonly string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  cwd = process.cwd(),
): Promise<number> {
  const parsed = parseConsoleCliArgs(args, env, cwd);
  if (parsed.help) {
    console.log(HELP_TEXT);
    return 0;
  }

  const origin = env.PA_CONSOLE_ORIGIN;
  const stateDir = env.PA_CONSOLE_STATE_DIR;
  if ((origin !== undefined || stateDir !== undefined) && (!origin || !stateDir)) {
    throw new Error('设备审批必须同时配置站点地址和独立状态目录。');
  }
  const handle = await startConsoleServer({
    ...(origin && stateDir ? { pairing: { origin, stateDir } } : {}),
    dataDir: parsed.dataDir,
    host: parsed.host,
    port: parsed.port,
  });

  console.log(`PA 只读 Web 控制台已启动：${handle.url}`);
  console.log('安全提示：仅监听本机回环地址，PA 业务数据只读。');

  await new Promise<void>(resolveShutdown => {
    let settled = false;
    const shutdown = () => {
      if (settled) return;
      settled = true;
      process.off('SIGINT', shutdown);
      process.off('SIGTERM', shutdown);
      void handle.close().finally(resolveShutdown);
    };
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
  });

  return 0;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  runConsoleCli().then(
    code => {
      process.exitCode = code;
    },
    error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    },
  );
}
