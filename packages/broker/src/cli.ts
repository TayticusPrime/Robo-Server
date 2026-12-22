#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { loadConfig, resolveBrokerConfig, resolveSecurityConfig, type BrokerConfig } from '@roboserver/config/node';
import { startBroker } from './broker.js';
import { brokerSecurityFromConfig } from './security.js';

const USAGE = `Usage: roboserver-broker [options]

Options:
  -c, --config <file>      Config file (default: $ROBOSERVER_CONFIG, then ./roboserver.config.json)
  -p, --port <n>           Overrides broker.port (also: $PORT)
      --host <addr>        Overrides broker.host
      --grace-ms <n>       Overrides broker.graceMs
      --heartbeat-ms <n>   Overrides broker.heartbeatIntervalMs
      --log-level <level>  Overrides broker.logLevel (debug, info, warn, error, silent)
  -h, --help

Precedence: flags, then $PORT, then the config file, then defaults.`;

function int(value: string | undefined): number | undefined {
  return value === undefined ? undefined : Number(value);
}

try {
  const { values } = parseArgs({
    options: {
      config: { type: 'string', short: 'c' },
      port: { type: 'string', short: 'p' },
      host: { type: 'string' },
      'grace-ms': { type: 'string' },
      'heartbeat-ms': { type: 'string' },
      'log-level': { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }

  const loaded = await loadConfig(values.config ? { path: values.config } : {});
  const overrides: BrokerConfig = {
    port: int(values.port ?? process.env.PORT),
    host: values.host,
    graceMs: int(values['grace-ms']),
    heartbeatIntervalMs: int(values['heartbeat-ms']),
    logLevel: values['log-level'] as BrokerConfig['logLevel'],
  };
  const options = resolveBrokerConfig(loaded.config, overrides);

  console.log(loaded.path ? `[broker] config: ${loaded.path}` : '[broker] no config file, using defaults');
  const security = brokerSecurityFromConfig(resolveSecurityConfig(loaded.config), loaded.path);
  const broker = await startBroker({ ...options, ...(security ? { security } : {}) });

  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, () => {
      void broker.close().then(() => process.exit(0));
    });
  }
} catch (err) {
  console.error(err instanceof Error ? `[broker] ${err.message}` : err);
  process.exit(1);
}
