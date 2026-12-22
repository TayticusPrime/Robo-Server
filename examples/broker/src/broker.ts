/**
 * Starts the broker using the "broker" section of the config file.
 *   npm run example:broker
 */
import { parseArgs } from 'node:util';
import { brokerSecurityFromConfig, startBroker } from '@roboserver/broker';
import { loadConfig, resolveBrokerConfig, resolveSecurityConfig } from '@roboserver/config/node';

const { values } = parseArgs({ options: { config: { type: 'string', short: 'c' } } });
const { config, path } = await loadConfig(values.config ? { path: values.config } : {});
console.log(`Config: ${path ?? '(none, using defaults)'}`);

const broker = await (async () => {
  // Security off by default; `security.insecureDev` runs it without a CA or IAM (development only).
  const security = brokerSecurityFromConfig(resolveSecurityConfig(config), path);
  return startBroker({ ...resolveBrokerConfig(config), ...(security ? { security } : {}) });
})().catch((err: Error) => {
  console.error(`Broker failed to start: ${err.message}`);
  process.exit(1);
});
console.log(resolveSecurityConfig(config).enabled ? 'Broker ready (security enabled).' : `Broker ready. Robots: http://localhost:${broker.port}/robots`);

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    void broker.close().then(() => process.exit(0));
  });
}
