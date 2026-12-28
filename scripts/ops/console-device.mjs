import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';

const [command, id, ...extra] = process.argv.slice(2);
const valid = command === 'list' ? id === undefined
  : ['approve', 'revoke'].includes(command) && /^[A-F0-9]{12}$/.test(id ?? '');
if (!valid || extra.length) {
  console.error('用法：node scripts/ops/console-device.mjs list | approve 设备编号 | revoke 设备编号');
  process.exit(1);
}

try {
  const config = new URL('../../.local/server-health.json', import.meta.url);
  const { sshHost } = JSON.parse(readFileSync(config, 'utf8').replace(/^\uFEFF/, ''));
  if (typeof sshHost !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.@:-]*$/.test(sshHost)) throw Error();
  const args = ['cd /opt/pa-console/current && runuser -u pa -- /opt/node-v24.15.0/bin/node',
    'dist/console-device-cli.js /var/lib/pa-console', command, id ?? ''];
  const result = spawnSync('ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', sshHost, args.join(' ')],
    { encoding:'utf8', timeout:30000, windowsHide:true });
  const data = JSON.parse(result.stdout);
  if (command === 'list') {
    for (const item of data) {
      if (!/^[A-F0-9]{12}$/.test(item.id)) throw Error();
      console.log(item.id, item.status === 'approved' ? '已批准' : '待审批', new Date(item.expiresAt).toLocaleString('zh-CN'));
    }
    if (!data.length) console.log('暂无设备。');
  } else if (data.ok === true && data.id === id && data.command === command && result.status === 0) {
    console.log(id, command === 'approve' ? '已批准' : '已撤销');
  } else {
    console.error('操作未生效，请核对编号和有效期。');
    process.exitCode = 1;
  }
} catch {
  console.error('无法确认审批结果，请检查管理端 SSH 配置并用 list 核对设备状态。');
  process.exitCode = 1;
}
