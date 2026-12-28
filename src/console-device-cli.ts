import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConsoleDevices } from './console-devices.js';

function usage(): never {
  throw new Error('用法：node dist/console-device-cli.js <stateDir> list|approve|revoke [id]');
}

export function runConsoleDeviceCli(args: readonly string[] = process.argv.slice(2)): number {
  if (args.length < 2 || args.length > 3) usage();
  const stateDir = args[0];
  const command = args[1];
  if (!stateDir || !command) usage();
  if ((command === 'list' && args.length !== 2)
    || ((command === 'approve' || command === 'revoke') && (args.length !== 3 || !args[2]))
    || (command !== 'list' && command !== 'approve' && command !== 'revoke')) usage();

  const id = args[2];
  if (command !== 'list' && (!id || !/^[0-9A-F]{12}$/.test(id))) usage();
  const devices = new ConsoleDevices(stateDir);
  try {
    if (command === 'list') {
      process.stdout.write(`${JSON.stringify(devices.list())}\n`);
      return 0;
    }
    if (!id) usage();
    const ok = command === 'approve' ? devices.approve(id) : devices.revoke(id);
    process.stdout.write(`${JSON.stringify({ command, id, ok })}\n`);
    return ok ? 0 : 1;
  } finally {
    devices.close();
  }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    process.exitCode = runConsoleDeviceCli();
  } catch {
    process.stderr.write('设备 CLI 参数无效或操作失败。\n');
    process.exitCode = 1;
  }
}
