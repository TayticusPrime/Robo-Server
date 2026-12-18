/**
 * A control-node that lists robots, connects to one, sends "hello", waits for the reply, and exits.
 * Settings come from the "client" and "control" sections of the config file.
 *   npm run example:controller -- [robot-id]
 */
import { parseArgs } from 'node:util';
import { ControlNode, type Session } from '@roboserver/client';
import { loadConfig, resolveControlConfig } from '@roboserver/config/node';

const { values, positionals } = parseArgs({ options: { config: { type: 'string', short: 'c' } }, allowPositionals: true });
const { config } = await loadConfig(values.config ? { path: values.config } : {});
const wantedRobot = positionals[0];

const control = new ControlNode(resolveControlConfig(config));
control.on('presence', ({ change, endpoint }) => console.log(`[control] presence: ${endpoint.id} ${change}`));

await control.start();
console.log(`[control] registered as ${control.id}`);

const robots = await control.listRobots();
console.log('[control] robots:');
for (const r of robots) console.log(`  - ${r.id} (${r.name}) ${r.status} [${r.capabilities.join(', ')}]`);

const target = wantedRobot ?? robots.find((r) => r.status === 'live')?.id;
if (!target) {
  console.log('[control] no live robot to connect to');
  await control.stop();
  process.exit(1);
}

let session: Session;
try {
  session = await control.connect(target, { meta: { purpose: 'example' } });
} catch (err) {
  console.error(`[control] connect to ${target} failed: ${(err as Error).message}`);
  await control.stop();
  process.exit(1);
}
console.log(`[control] session ${session.id} open with ${session.robotId}`);

const reply = new Promise<unknown>((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error('no reply within 5 s')), 5000);
  session.on('signal', (data) => {
    clearTimeout(timer);
    resolve(data);
  });
});

await session.signal({ type: 'hello', text: 'Hello from the controller' });
try {
  console.log('[control] reply:', await reply);
} catch (err) {
  console.error(`[control] ${(err as Error).message}`);
}

await session.close();
await control.stop();
console.log('[control] done');
