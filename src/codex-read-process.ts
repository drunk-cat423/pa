import { readFileSync, readdirSync, readlinkSync } from 'node:fs';

export interface ProcessFence {
  boot_id: string | null;
  pid_namespace: string | null;
  process_group: number | null;
}

export function linuxProcessScope(): { bootId:string; namespace:string } | undefined {
  if (process.platform !== 'linux') return undefined;
  const bootId = readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
  if (!/^[a-f0-9-]{36}$/.test(bootId)) throw new Error('Invalid Linux boot ID.');
  return { bootId, namespace:readlinkSync('/proc/self/ns/pid') };
}

function forkCount(): string | undefined {
  return /^processes (\d+)$/m.exec(readFileSync('/proc/stat','utf8'))?.[1];
}

function statFields(pid:string): string[] | undefined {
  try {
    const stat=readFileSync('/proc/'+pid+'/stat','utf8');
    // comm may contain spaces and ')'; the remaining fields start with state (field 3).
    const fields=stat.slice(stat.lastIndexOf(')')+2).split(' ');
    if (fields.length < 18) throw new Error('Invalid process status.');
    return fields;
  } catch (error) {
    const code=(error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ESRCH') return undefined;
    throw error;
  }
}

function dead(fields:string[]): boolean {
  return (fields[0] === 'Z' || fields[0] === 'X') && fields[17] === '1';
}

// In a container whose init does not reap orphans, kill(0) can continue to
// find a dead group. Prove there were no new children during enumeration.
function onlyDeadMembers(group: number): boolean {
  try {
    // A procfs mounted by a parent PID namespace reports multiple NSpid values.
    const namespacePids = /^NSpid:[ \t]*(.+)$/m.exec(readFileSync('/proc/self/status','utf8'))?.[1]?.trim();
    if (namespacePids !== String(process.pid)) return false;
    const leader = statFields(String(group));
    if (leader && Number(leader[2]) === group && !dead(leader)) return false;
    const before = forkCount();
    if (!before) return false;
    let foundMember = false;
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      const fields=statFields(pid);
      if (!fields || Number(fields[2]) !== group) continue;
      if (!dead(fields)) return false;
      foundMember = true;
    }
    return foundMember && before === forkCount();
  } catch { return false; }
}

export function confirmedStopped(fence:ProcessFence, scope:ReturnType<typeof linuxProcessScope>): boolean {
  if (!scope || !fence.boot_id) return false;
  // The state directory belongs to this physical host. Another boot has no
  // surviving local execution from the recorded boot, including legacy rows.
  if (scope.bootId !== fence.boot_id) return true;
  if (scope.namespace !== fence.pid_namespace || fence.process_group === null) return false;
  if (fence.process_group === 0) return true; // No permission to exec was ever issued.
  try { process.kill(-fence.process_group,0); }
  catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH'; }
  return onlyDeadMembers(fence.process_group);
}
