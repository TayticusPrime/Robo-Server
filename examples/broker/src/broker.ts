/**
 * Starts the broker using the "broker" section of the config file.
 *   npm run example:broker
 */
import { parseArgs } from 'node:util';
import { startBroker } from '@roboserver/broker';
import { loadConfig, resolveBrokerConfig } from '@roboserver/config/node';

const { values } = parseArgs({ options: { config: { type: 'string', short: 'c' } } });
const { config, path } = await loadConfig(values.config ? { path: values.config } : {});
console.log(`Config: ${path ?? '(none, using defaults)'}`);

const broker = await startBroker(resolveBrokerConfig(config)).catch((err: Error) => {
  console.error(`Broker failed to start: ${err.message}`);
  process.exit(1);
});
console.log(`Broker ready. Robots: http://localhost:${broker.port}/robots`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void broker.close().then(() => process.exit(0));
  });
}
