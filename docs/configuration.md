# Configuration file

Broker, robot-node, and control-node settings (URLs, ports, timeouts, reconnect behavior, identity) can come from a JSON file instead of code. The `@roboserver/config` package defines the format, validates it, and loads it.

Requirements: CFG-01 to CFG-10 in [requirements.md](requirements.md).

## Example

```json
{
  "$schema": "./node_modules/@roboserver/config/schema/roboserver.config.schema.json",
  "broker": {
    "port": 8080,
    "graceMs": 30000,
    "logLevel": "info"
  },
  "client": {
    "brokerUrl": "ws://localhost:8080",
    "reconnect": { "initialDelayMs": 500, "maxDelayMs": 10000 }
  },
  "robot": {
    "id": "robot-1",
    "name": "Warehouse bot",
    "capabilities": ["video", "audio", "control"],
    "meta": { "model": "x1" }
  },
  "control": {
    "name": "Operator console",
    "connectTimeoutMs": 15000,
    "reconnect": { "maxAttempts": 3 }
  }
}
```

One file can hold every section, so a whole deployment can share one file. Each process reads only the sections it needs. Every key is optional; anything missing uses the default in the tables below. The `$schema` line gives autocomplete, descriptions, and error highlighting in VS Code and other editors. Working examples: [examples/broker/roboserver.config.json](../examples/broker/roboserver.config.json) for the broker, and `public/roboserver.config.json` in [examples/robot/browser](../examples/robot/browser/public/roboserver.config.json) and [examples/controller/browser](../examples/controller/browser/public/roboserver.config.json), which the pages fetch at startup.

## Sections

### `security`

Off by default: without this section, or with `"enabled": false`, everything behaves as it does without security. Applies to whichever role reads the file. See [security.md](security.md).

- **Real CA and IAM adapters are code,** so `"enabled": true` on its own can't be fully set up from JSON. Start the broker from your own program with `startBroker({ security: { identity, authorizer, keys } })`, and give endpoints `security: { credentials }`. The broker command line and the examples stop with an explanation in that case.
- **`"insecureDev": true` runs the whole flow without a CA or IAM:** the broker believes whatever identity an endpoint claims, and allows everything. Session tokens are still signed. The examples claim the robot ID, or `user:<name>` for the controller page. Development only.
- **Work in progress:** authentication works (phase 2). Discovery filtering, session decisions and robot-side enforcement of session tokens come next.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `false` | Turn security on. Broker: authenticate endpoints, check access, issue session tokens. Endpoint: require a broker that does so, and enforce session tokens. |
| `insecureDev` | boolean | `false` | Development only: identities are taken on trust (no CA) and everything is allowed (no IAM) unless `rulesFile` is set, while session tokens are still signed and enforced. Logs a warning. |
| `requireTls` | boolean | `false` | Refuse `ws://` broker connections; require `wss://`. |
| `rulesFile` | string | | Broker: a JSON rule file for the built-in `RuleAuthorizer`, relative to the config file. Replaces allow-all under `insecureDev`. See [security.md](security.md#the-rule-file-authorizer). |
| `sessionTokenTtlSec` | integer 60-86400 | `900` | Broker: lifetime of session tokens. They're renewed while the session is allowed, so sessions can last longer. |
| `clockSkewSec` | integer 0-600 | `60` | Tolerance for clock differences when checking token times. |

### `broker`

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `port` | integer 0-65535 | `8080` | TCP port. `0` picks a free port. |
| `host` | string | all interfaces | Interface to bind. |
| `heartbeatIntervalMs` | integer ≥ 100 | `10000` | Ping interval. A connection that misses one full interval is dropped. |
| `graceMs` | integer ≥ 0 | `30000` | How long a dropped endpoint stays listed as `disconnected` before removal. |
| `sessionRequestTimeoutMs` | integer ≥ 100 | `10000` | How long to wait for a robot to accept a session. |
| `maxMessageBytes` | integer ≥ 1024 | `1048576` | Largest accepted WebSocket message. |
| `logLevel` | `debug` \| `info` \| `warn` \| `error` \| `silent` | `info` | Lowest level that is logged. |
| `iceServers` | ICE server list, up to 32 | `[]` | STUN/TURN servers handed to every endpoint when it registers. See [ICE servers](#ice-servers). |

### `client`

Defaults shared by robot-nodes and control-nodes. The same keys in `robot` or `control` override these.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `brokerUrl` | `ws://` or `wss://` URL | none, required | Broker address. Must be set here or in `robot`/`control`. |
| `requestTimeoutMs` | integer ≥ 100 | `10000` | Timeout for requests to the broker. |
| `reconnect.enabled` | boolean | `true` | Reconnect after losing the broker. |
| `reconnect.initialDelayMs` | integer ≥ 0 | `500` | First retry delay; doubles on each failed attempt. |
| `reconnect.maxDelayMs` | integer ≥ 0 | `10000` | Upper limit on the retry delay. |
| `reconnect.maxAttempts` | integer ≥ 0 | unlimited | Give up after this many attempts. Omit for unlimited. |
| `iceServers` | ICE server list, up to 32 | `[]` | STUN/TURN servers added locally, after the broker's. A list in `robot`/`control` replaces the one in `client`. |
| `useBrokerIceServers` | boolean | `true` | Use the servers the broker provides. `false` uses only the local list. |

### ICE servers

STUN and TURN servers use the WebRTC `RTCIceServer` shape:

```json
"iceServers": [
  { "urls": "stun:turn.example.com:3478" },
  { "urls": ["turn:turn.example.com:3478?transport=udp", "turn:turn.example.com:3478?transport=tcp"], "username": "u", "credential": "p" }
]
```

| Key | Type | Description |
| --- | --- | --- |
| `urls` | string or non-empty string[] | Required. `stun:`, `stuns:`, `turn:` or `turns:` URLs. |
| `username` | string | TURN username. |
| `credential` | string | TURN password. |

Normally only the broker lists them; endpoints receive them when they register. An endpoint's peer connections use the broker's list followed by its own `iceServers`.

### `robot`

All `client` keys, plus:

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | endpoint ID | none, required | Stable robot ID. Keep it the same across restarts. 1-128 characters of letters, digits, `.`, `_`, `:`, `-`. |
| `name` | string, 1-200 characters | the ID | Display name. |
| `capabilities` | string[], up to 64 | `[]` | Free-form tags such as `video`, `audio`, `control`. |
| `meta` | object | `{}` | Free-form data sent with registration. |

### `control`

All `client` keys, plus:

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `id` | endpoint ID | generated per instance | Control-node ID. |
| `name` | string, 1-200 characters | the ID | Display name. |
| `meta` | object | `{}` | Free-form data sent with registration. |
| `connectTimeoutMs` | integer ≥ 100 | `15000` | Default timeout for `connect()`. Keep it longer than the broker's `sessionRequestTimeoutMs`, so the broker's `TIMEOUT` error arrives first. |

## Variables (`vars`)

A top-level `vars` object defines named values. Any string elsewhere in the same file can refer to one as `${name}`. Use it for values that repeat, such as the server's address:

```json
{
  "vars": { "host": "35.255.170.155" },
  "client": { "brokerUrl": "ws://${host}:8080" },
  "broker": {
    "iceServers": [{ "urls": "stun:${host}:3478" }, { "urls": "turn:${host}:3478", "username": "u", "credential": "p" }]
  }
}
```

- Values must be strings. Names are letters, digits, and `_`, not starting with a digit.
- References are replaced before validation, so the result is checked like any other value.
- An undefined `${name}` is a validation error, reported with its path.
- `$${` gives a literal `${`.
- Variables belong to one file. Each machine's file defines its own.
- Keep the host alone in a variable (an IP or a domain name) and write the scheme and port in each URL. That way, moving from `ws://${host}:8080` to `wss://${host}` later only changes the URL.

## Precedence

From highest to lowest:

1. Values passed in code or from command-line flags (the `overrides` argument).
2. The role section: `robot` or `control`.
3. The `client` section.
4. Library defaults.

`reconnect` merges key by key. In the example above, the control-node gets `maxAttempts: 3` from `control` and keeps `initialDelayMs` and `maxDelayMs` from `client`. Overrides set to `undefined` are ignored, so an unset command-line flag never erases a file value.

## Validation

Validation is strict, and it reports every problem at once:

```
Invalid RoboServer config in /srv/roboserver.config.json:
  - broker.graceMS: unknown key (allowed: port, host, heartbeatIntervalMs, graceMs, sessionRequestTimeoutMs, maxMessageBytes, logLevel)
  - client.brokerUrl: must be a ws:// or wss:// URL
  - robot.capabilities[1]: must be a non-empty string
```

Unknown keys are errors, so a typo such as `graceMS` fails loudly instead of silently falling back to the default. Errors are thrown as `ConfigError`, which has an `issues` array of `{ path, message }`.

## Using it in Node

```ts
import { RobotNode } from '@roboserver/client';
import { loadConfig, resolveRobotConfig } from '@roboserver/config/node';

const { config, path } = await loadConfig();           // see "Where the file is found"
const settings = resolveRobotConfig(config, { id: process.argv[2] }); // optional overrides
const robot = new RobotNode({ ...settings, acceptSession: () => true });
await robot.start();
```

The broker and control-node work the same way, with `resolveBrokerConfig` and `resolveControlConfig`:

```ts
import { startBroker } from '@roboserver/broker';
import { loadConfig, resolveBrokerConfig } from '@roboserver/config/node';

const { config } = await loadConfig({ path: 'config/prod.json' });
const broker = await startBroker(resolveBrokerConfig(config));
```

`resolveRobotConfig` throws if `brokerUrl` or `id` is still missing after merging. `resolveControlConfig` throws if `brokerUrl` is missing.

Settings that are code, not data (the `acceptSession` handler, a custom logger, a custom `WebSocket` implementation), are passed in code alongside the resolved settings.

### Where the file is found

`loadConfig()` checks, in order:

1. The `path` option, if given. The file must exist.
2. The `ROBOSERVER_CONFIG` environment variable, if set. The file must exist.
3. `roboserver.config.json` in the working directory, if it exists.

If none applies, it returns an empty config, so everything uses defaults. Relative paths resolve against the working directory, or the `cwd` option.

## Using it in a browser

Browsers can't read files from disk, so a page fetches the file and validates it. The main `@roboserver/config` entry has no Node dependencies:

```ts
import { ControlNode } from '@roboserver/client';
import { parseConfig, resolveControlConfig } from '@roboserver/config';

const text = await (await fetch('/roboserver.config.json')).text();
const control = new ControlNode(resolveControlConfig(parseConfig(text, '/roboserver.config.json')));
```

Only serve the sections a browser needs. Anything in a file served to a browser is public.

## Broker command line

```sh
roboserver-broker --config roboserver.config.json --port 9000 --log-level debug
```

| Flag | Overrides |
| --- | --- |
| `-c, --config <file>` | Which file to load. |
| `-p, --port <n>` | `broker.port`. The `PORT` environment variable also works, below the flag. |
| `--host <addr>` | `broker.host` |
| `--grace-ms <n>` | `broker.graceMs` |
| `--heartbeat-ms <n>` | `broker.heartbeatIntervalMs` |
| `--log-level <level>` | `broker.logLevel` |

Flag values are validated with the same rules as the file.

## API reference

From `@roboserver/config`, which runs in browsers and Node:

| Export | Description |
| --- | --- |
| `validateConfig(value, source?)` | Check a parsed object. Returns it typed, or throws `ConfigError`. |
| `parseConfig(text, source?)` | `JSON.parse` plus `validateConfig`. |
| `validateSection(section, value, source?)` | Check one section, e.g. overrides. |
| `resolveBrokerConfig(config, overrides?)` | Broker settings, ready for `startBroker`. |
| `resolveRobotConfig(config, overrides?)` | Merged robot settings, ready for `new RobotNode`. |
| `resolveControlConfig(config, overrides?)` | Merged control settings, ready for `new ControlNode`. |
| `buildConfigJsonSchema()` | The JSON Schema as an object. |
| `ConfigError` | `.issues: { path, message }[]`, `.source` |
| Types | `RoboServerConfig`, `BrokerConfig`, `ClientConfig`, `RobotConfig`, `ControlConfig`, `ReconnectConfig` |

From `@roboserver/config/node`, which re-exports all of the above:

| Export | Description |
| --- | --- |
| `loadConfig(options?)` | Find, read, and validate. Returns `{ config, path }`. |
| `loadConfigFile(path)` | Read and validate one file. |
| `CONFIG_ENV_VAR` | `"ROBOSERVER_CONFIG"` |
| `DEFAULT_CONFIG_FILE` | `"roboserver.config.json"` |

The schema file itself is importable as `@roboserver/config/schema.json`.

## Maintaining the schema

There is one source of truth: [packages/config/src/spec.ts](../packages/config/src/spec.ts). It defines every key, its type, limits, default, and description. Both the validator and the JSON Schema file are generated from it:

- `npm run build` regenerates `packages/config/schema/roboserver.config.schema.json`.
- `npm run check:schema` fails if the committed schema file is out of date.

Defaults come from the constants in `@roboserver/protocol` (`DEFAULT_GRACE_MS` and so on), which the broker and client also use, so the documented defaults can't drift from the real ones.

To add a setting: add it to `spec.ts` and the matching type in `types.ts`, make the broker or client honor it, rebuild, and update the tables above.
