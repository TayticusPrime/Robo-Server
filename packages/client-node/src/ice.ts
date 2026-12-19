import type { IceServer as NdcIceServer } from 'node-datachannel';
import type { IceServer } from '@roboserver/protocol';

const URL_PATTERN = /^(stuns?|turns?):(\[[^\]]+\]|[^:?]+)(?::(\d+))?(?:\?transport=(udp|tcp))?$/i;

/**
 * Convert WebRTC-style ICE servers (`{ urls, username, credential }`) to node-datachannel's form.
 * Unsupported or malformed URLs are skipped and reported through `warn`.
 */
export function toNodeDataChannelIceServers(servers: IceServer[], warn: (message: string) => void): (string | NdcIceServer)[] {
  const result: (string | NdcIceServer)[] = [];
  for (const server of servers) {
    for (const url of Array.isArray(server.urls) ? server.urls : [server.urls]) {
      const m = URL_PATTERN.exec(url.trim());
      if (!m) {
        warn(`ignored ICE server URL "${url}"`);
        continue;
      }
      const scheme = m[1]!.toLowerCase();
      const hostname = m[2]!.replace(/^\[|\]$/g, '');
      const transport = m[4]?.toLowerCase();
      if (scheme === 'stun') {
        result.push(`stun:${m[2]}:${m[3] ?? 3478}`);
      } else if (scheme === 'stuns') {
        warn(`ignored "${url}": stuns: is not supported by node-datachannel`);
      } else {
        const entry: NdcIceServer = {
          hostname,
          port: Number(m[3] ?? (scheme === 'turns' ? 5349 : 3478)),
          relayType: scheme === 'turns' ? 'TurnTls' : transport === 'tcp' ? 'TurnTcp' : 'TurnUdp',
        };
        if (server.username !== undefined) entry.username = server.username;
        if (server.credential !== undefined) entry.password = server.credential;
        result.push(entry);
      }
    }
  }
  return result;
}
