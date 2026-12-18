/**
 * A robot-node that registers with the broker, accepts sessions, and answers "hello".
 * Settings come from the "client" and "robot" sections of the config file.
 *   npm run example:robot -- [robot-id]     (the ID overrides robot.id)
 */
import { parseArgs } from 'node:util';
import { RobotNode } from '@roboserver/client';
import { loadConfig, resolveRobotConfig } from '@roboserver/config/node';

const { values, positionals } = parseArgs({ options: { config: { type: 'string', short: 'c' } }, allowPositionals: true });
const { config } = await loadConfig(values.config ? { path: values.config } : {});
const settings = resolveRobotConfig(config, { id: positionals[0] });
const id = settings.id;

const robot = new RobotNode({
  ...settings,
  acceptSession: (request) => {
    console.log(`[${id}] session request from ${request.control.name}`);
    return true;
  },
});

robot.on('state', ({ state, previous }) => console.log(`[${id}] state ${previous} -> ${state}`));
robot.on('error', ({ error }) => console.warn(`[${id}] ${error.message}`));

robot.on('session', (session) => {
  console.log(`[${id}] session ${session.id} opened with ${session.peerId}`);

  session.on('signal', (data) => {
    console.log(`[${id}] received`, data);
    const message = data as { type?: string; text?: string };
    if (message?.type === 'hello') {
      session
        .signal({ type: 'hello.reply', text: `Hello from ${id}`, receivedText: message.text })
        .catch((err: Error) => console.warn(`[${id}] reply failed: ${err.message}`));
    }
  });

  session.on('closed', ({ reason, by }) => console.log(`[${id}] session ${session.id} closed by ${by}: ${reason}`));
});

await robot.start();
console.log(`[${id}] registered with ${settings.brokerUrl}`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void robot.stop().then(() => process.exit(0));
  });
}
