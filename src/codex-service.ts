import { createHash } from 'node:crypto';
import type { ChannelRoute } from './channel-types.js';
import type { HarnessPolicy } from './harness-policy.js';
import { routeKey } from './channel-utils.js';

type Binding = HarnessPolicy['ownerBindings'][number];
export const codexOwnerKey = (binding: Binding) => createHash('sha256').update(JSON.stringify([
  binding.route.channel, binding.route.accountId, binding.route.roomType, binding.route.roomId, binding.senderId,
])).digest('hex');
export function findTaskPrivateOwner(policy: HarnessPolicy, routes: readonly ChannelRoute[]): Binding | undefined {
  const allowed = new Set(routes.map(routeKey));
  const candidates = policy.ownerBindings.filter(binding => binding.route.channel === 'qq'
    && binding.route.roomType === 'private' && binding.senderId === binding.route.roomId && allowed.has(routeKey(binding.route)));
  return candidates.length === 1 ? candidates[0] : undefined;
}
export function codexPrivateOwner(policy: HarnessPolicy, routes: readonly ChannelRoute[]): Binding {
  const owner = findTaskPrivateOwner(policy, routes);
  if (!owner) throw new Error('后台委派需要唯一已授权且已接入的本人 QQ 私聊绑定。');
  return owner;
}
