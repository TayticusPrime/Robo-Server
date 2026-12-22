# Security

How RoboServer authenticates endpoints, decides what they may do, and lets robots enforce those decisions on the direct peer-to-peer link. Security is **optional and off by default**. Without it, anyone who can reach the broker can register and connect, as in the examples.

> **Status:** authentication, authorization, session tokens and robot-side enforcement work (phases 1 to 4). **Next:** hardening (phase 5): per-endpoint TURN credentials, audit events, `session.terminate`, rate limits.

## Contents

- [The model](#the-model)
- [Trying it without a CA or IAM](#trying-it-without-a-ca-or-iam)
- [Plugging in your CA and IAM](#plugging-in-your-ca-and-iam)
- [What the broker checks](#what-the-broker-checks)
- [The rule-file authorizer](#the-rule-file-authorizer)
- [Permissions and resources](#permissions-and-resources)
- [Session tokens](#session-tokens)
- [Enforcement on the robot](#enforcement-on-the-robot)
- [Transport security (TLS)](#transport-security-tls)
- [What is and isn't protected](#what-is-and-isnt-protected)

## The model

```mermaid
flowchart LR
  subgraph yours["Yours (adapters, not in this library)"]
    CA["CA / identity provider<br/>IdentityVerifier + CredentialSource"]
    IAM["IAM<br/>Authorizer"]
  end
  R["robot-node"] -- "1 credential" --> B["broker"]
  C["control-node"] -- "1 credential" --> B
  B -- "verify" --> CA
  B -- "decide" --> IAM
  B -. "3 signed session token" .-> R
  B -. "3 signed session token" .-> C
  C == "4 WebRTC: robot enforces the token" ==> R
```

1. **Authenticate.** Every endpoint proves its identity to the broker, normally with a certificate from your CA: it signs the broker's one-time challenge with its private key.
2. **Authorize.** The broker asks your IAM what each identity may do: register, see a robot, connect to it, and with which rights (video, audio, reading or writing data topics).
3. **Issue a token.** When a session is admitted, the broker signs a short-lived session token listing the granted rights.
4. **Enforce.** The robot verifies the token and enforces it on the peer-to-peer link: it sends only granted tracks, and accepts only granted data topics. This happens in the library's `PeerLink`, so applications can't forget it.

`@roboserver/security` defines the interfaces, the permission vocabulary, and the token format. **It contains no specific CA or IAM**: you write small adapters for yours.

Terms:

| Term | Meaning |
| --- | --- |
| **Organization** | The isolation boundary, e.g. from a certificate's `O=` field. Robots and controllers only see each other within one organization unless the IAM explicitly allows otherwise. |
| **Principal** | An authenticated identity, e.g. `user:alice` or `pi-robot`. It has a kind (`user`, `device` or `service`), an optional organization, and attributes for your IAM. |
| **Endpoint ID** | One registration at the broker. **A robot's ID is its principal ID**, so nobody can pose as another robot. A controller's ID is per connection (per browser tab), with its principal carried alongside. |
| **Grant** | One permission on a resource pattern, e.g. `data.write` on `robot:pi-robot/data:drive/*`. |

## Trying it without a CA or IAM

`security.insecureDev` runs the whole flow with stand-ins:
- **Identity:** the broker believes whatever identity an endpoint claims.
- **Access:** everything is allowed, or whatever a [rule file](#the-rule-file-authorizer) says with `security.rulesFile`.
- **Session tokens:** still really signed and verified.

The broker logs a warning at startup. **Never use it in production.**

Add the same section to each config file: broker, robots and controllers.

```json
{
  "security": { "enabled": true, "insecureDev": true }
}
```

- **Broker:** `roboserver-broker --config …` and the example broker pick it up (`brokerSecurityFromConfig`).
- **Endpoints** use `endpointSecurityFromConfig(securityConfig, identity)` from `@roboserver/security/utilities`. The examples claim:
  - the robot ID, for robots;
  - `user:<name field>`, for the controller page.
- **Mixing doesn't work, by design.** A secured broker refuses unsecured endpoints (`AUTH_REQUIRED`), and a secured endpoint refuses an unsecured broker, so security never silently switches off.

In code:

```ts
import { startBroker, devBrokerSecurity } from '@roboserver/broker';
import { DevCredentialSource } from '@roboserver/security/utilities';

const broker = await startBroker({ port: 8080, security: devBrokerSecurity() });
const robot = new RobotNode({ brokerUrl, id: 'pi-robot', security: { credentials: new DevCredentialSource({ id: 'pi-robot' }) } });
```

## Plugging in your CA and IAM

Three pieces, all from `@roboserver/security`:

```ts
// 1. Endpoint side: prove who you are (browser or Node).
class CertCredentials implements CredentialSource {
  async getCredential(challenge: AuthChallenge): Promise<Credential> {
    const signature = await sign(this.privateKey, challenge.nonce);       // WebCrypto
    return { type: 'x509-signature', chain: this.certChainPem, signature };
  }
}

// 2. Broker side: check it (your CA adapter).
class CertVerifier extends IdentityVerifier {
  readonly credentialTypes = ['x509-signature'];
  async verify(credential: Credential, ctx: AuthContext): Promise<Principal> {
    // validate the chain up to your CA root, check revocation, then the signature over ctx.challenge.nonce
    return { id: subjectCN, kind: 'device', org: subjectO, attributes: { roles }, issuer: 'my-ca', expiresAt: notAfter };
  }
}

// 3. Broker side: decide (your IAM adapter).
class MyIam extends Authorizer {
  async decide(req: AccessRequest): Promise<Decision> {
    // req.principal, req.permission (e.g. "robot.connect"), req.resource (e.g. "robot:pi-robot")
    return { allow: true, grants: [{ permission: 'video.receive', resource: 'robot:pi-robot/video:*' }] };
  }
}

const broker = await startBroker({ security: { identity: new CertVerifier(), authorizer: new MyIam(), keys } });
const control = new ControlNode({ brokerUrl: 'wss://broker.example.com', security: { credentials: new CertCredentials(), requireTls: true } });
```

Notes:

- **Credentials are opaque to the broker.** Only your adapter reads them, so certificates, OIDC tokens or anything else fit. `CompositeIdentityVerifier` accepts several types at once.
- **Sign the challenge nonce** so a recorded credential can't be replayed. Plain bearer tokens can't do that, which is one more reason to use TLS.
- **Set `expiresAt`** on the principal. The client refreshes 60 s before it; otherwise the broker disconnects the endpoint then (close code `4003`).
- **No authorizer means everything is denied.** `AllowAllAuthorizer` is available, for example for tests.
- **Session-token keys:** pass a `KeyStore` (`StaticKeyStore` with `importSigningKey(jwk)`, or your HSM or KMS). Without one, the broker makes a temporary key at startup.
- **`brokerId`** names the issuer of the broker's tokens.

Protocol details: [signaling.md, Authentication](signaling.md#authentication-security-enabled).

## What the broker checks

| When | Question to the IAM | If denied |
| --- | --- | --- |
| `register` | `endpoint.register` on `endpoint:<id>` | `FORBIDDEN` |
| `robots.list`, presence events | `robot.discover` on each `robot:<id>` (one `decideMany` batch) | The robot is left out: invisible, not forbidden |
| `session.connect` | `robot.discover`, then `robot.connect` on `robot:<id>`; the decision's `grants` are the session's rights | `UNKNOWN_ROBOT` if not visible, else `FORBIDDEN` |
| `robot.sessions` | `session.observe` on `robot:<id>` | `FORBIDDEN` |

- **Organizations are isolated by the broker itself.** When the principal's `org` differs from the robot's (no org counts as its own group), the request carries `context.crossOrg: true`, and the broker only allows it if the decision says `crossOrg: true` too. An IAM that knows nothing about orgs therefore can't leak robots across them by accident. `AllowAllAuthorizer` (and so `insecureDev`) does allow cross-org.
- **Requested rights.** `control.connect(robotId, { requested })` asks for less than everything, e.g. only `video.receive` for a viewer page. The IAM gets them as `context.requested` and should return at most those.
- **The robot sees who is connecting.** The `acceptSession` handler gets `request.principal` (id, kind, org, name) and `request.grants`; the session has `session.peerPrincipal` and `session.grants`. The controller gets `session.grants`. Other controllers only see who is connected with `session.observe` (`control.robotSessions(robotId)`).
- **Decision caching.** The broker reuses a decision for `cacheTtlMs` (0 or unset: never). Decisions are dropped when the IAM signals a policy change (`onPolicyChange`) or the principal refreshes its credential. Decisions with requested rights are never cached.
- **Resource attributes.** Each request carries the robot's `org`, its `owner` (the robot's principal ID) and its `labels` (from the robot principal's `labels` attribute), so policies can say "viewers may see robots labeled `zone: public`".

## The rule-file authorizer

`RuleAuthorizer` in `@roboserver/security/utilities` is a generic, JSON-driven `Authorizer`: not a specific IAM, just enough policy for small deployments, development and tests. Larger setups write an adapter for their IAM instead.

```json
{
  "cacheTtlMs": 30000,
  "rules": [
    { "id": "robots-register", "effect": "allow", "subjects": { "kinds": ["device"] }, "roles": ["robot"],
      "permissions": ["endpoint.register"], "resources": ["endpoint:{principal}"] },
    { "id": "users-register", "effect": "allow", "subjects": { "kinds": ["user"] }, "roles": ["control"],
      "permissions": ["endpoint.register"] },
    { "id": "operators", "effect": "allow", "subjects": { "attributes": { "roles": "operator" } },
      "permissions": ["robot.discover", "robot.connect", "session.observe"], "resources": ["robot:*"] },
    { "id": "viewers", "effect": "allow", "subjects": { "attributes": { "roles": "viewer" } },
      "permissions": ["robot.discover", "robot.connect"], "resourceLabels": { "zone": "public" },
      "grants": [{ "permission": "video.receive", "resource": "robot:{robot}/video:*" }] },
    { "id": "support", "effect": "allow", "subjects": { "orgs": ["acme-support"] },
      "permissions": ["robot.discover", "session.observe"], "crossOrg": true },
    { "id": "banned", "effect": "deny", "subjects": { "ids": ["user:mallory"] }, "permissions": ["*"] }
  ]
}
```

- **A rule applies** when all its conditions match:
  - `subjects`: `ids` (patterns), `kinds`, `orgs` (patterns), `attributes` (the principal's attribute, a string or a list, contains a matching value). Omit for everyone.
  - `roles`: `robot` and/or `control`, the role of the endpoint asking. Use it on `endpoint.register` rules so that, for example, people can only register as controllers.
  - `permissions`: patterns, required.
  - `resources`: patterns; omit for any. `{principal}` and `{org}` are filled in from the principal.
  - `resourceLabels`: conditions on the robot's labels.
- **Deny wins**, then any allow allows, otherwise denied.
- **Rules don't apply across organizations** unless they say `"crossOrg": true`.
- **`grants`** (allow rules, for `robot.connect`): the session's rights, with `{robot}` filled in. Omitted: every right on the robot. Several applying rules add up. Requested rights are cut down to what the grants cover.
- **Malformed files are refused** with the path of the problem, e.g. `rules[2].permissions: must not be empty`. Unknown keys are errors, so typos don't silently widen access.

Use it:
- **From config:** `"security": { "enabled": true, "insecureDev": true, "rulesFile": "rules.json" }` (relative to the config file); the examples ship [one](../examples/broker/rules.json). Development identities plus real rules: a dev identity can carry `org` and `attributes` to try policies out.
- **In code:** `new RuleAuthorizer(policy)`, or `loadRuleAuthorizer(path)` from `@roboserver/broker`; `update(policy)` swaps the policy at runtime and clears the broker's cache.

## Permissions and resources

The vocabulary is fixed by the library; your IAM decides who gets what.

| Scope | Permission | Resource | Meaning |
| --- | --- | --- | --- |
| broker | `endpoint.register` | `endpoint:<id>` | Register under this ID |
| broker | `robot.discover` | `robot:<id>` | See the robot (otherwise it's invisible) |
| broker | `robot.connect` | `robot:<id>` | Request a session; the decision returns the session grants |
| broker | `session.observe` | `robot:<id>` | See who is connected to it |
| broker | `session.terminate` | `session:<id>` | End other parties' sessions |
| broker | `broker.admin` | `broker` | Administration |
| session | `video.receive`, `audio.receive` | `robot:<id>/video:<track>`, `…/audio:<track>` | The robot sends this track (default track `main`) |
| session | `video.send`, `audio.send` | same | The controller may send media to the robot |
| session | `data.read` | `robot:<id>/data:<topic>` | Receive the robot's messages on the topic |
| session | `data.write` | `robot:<id>/data:<topic>` | Send messages and requests on the topic ("control") |

Rules:
- **Robot resource names add `robot:` to the robot's ID.** Since a robot's ID is its principal ID, a principal named `robot:pi-7` gives `robot:robot:pi-7/video:main`. It works, but plain IDs like `pi-7` read better.
- **Wildcards:** `*` matches any run of characters, including `/` and `.`. For example `data.*`, `robot:pi-robot/data:drive/*` or `robot:*`. Note that `robot:r1*` also matches `robot:r10`; write `robot:r1` and `robot:r1/*` instead.
- **Default deny.** Unknown permissions, and grants with conditions the endpoint doesn't understand, are never treated as granted.
- **Custom permissions go under a namespace**, e.g. `x-acme.lights.toggle`.
- **Topics are free-form** (`drive/cmd`, `telemetry/battery`), so data rights can be as fine-grained as your topics. Requests use the topic `rpc/<method>`.

## Session tokens

Session tokens are JWTs, signed by the broker with ES256 or Ed25519 and typed `roboserver-session+jwt`. Each is valid for one session, one robot (`aud: robot:<id>`) and one controller, for 15 minutes by default (`sessionTokenTtlSec`). The broker renews them while the session stays allowed, so sessions can last hours. If a robot loses the broker, it closes the session when the token expires.

Verifiers:
- **Pin the algorithms**, so `alg: none` and similar tricks fail.
- **Check every field:** type, issuer, audience, subject, session, expiry (with `clockSkewSec`), and format version.

The broker's public keys arrive at registration (`brokerSecurity.tokenKeys`). Keys have IDs and can be rotated.

A Raspberry Pi has no battery-backed clock, so make sure it syncs time over NTP before relying on token expiry.

Lifecycle:
1. **Issue.** When the IAM allows `robot.connect`, the broker signs a token with the session's grants and sends it with `session.request`. The robot verifies it before `acceptSession` runs; a missing or bad token is refused (`TOKEN_INVALID`). The controller gets the same token in the `connect` result (`session.token`, `session.grants`, `session.tokenExpiresAt`).
2. **Narrow (optional).** `acceptSession` may answer `{ accept: true, grants }` to give less, e.g. let only the first controller drive. Only grants the token covers count; the broker re-issues a matching token and tells the controller.
3. **Renew.** At 75% of the lifetime the broker asks the IAM again (`robot.connect` with the current grants as `requested`) and sends both sides a new token (`session.token` event, `authorization` event on the session). **Rights can only narrow on renewal**; more rights need a new session.
4. **Revoke.** If the IAM now says no (or the robot is no longer visible), the broker ends the session with reason `revoked`. When the IAM signals a policy change (`onPolicyChange`, e.g. `RuleAuthorizer.update`), every session is re-checked at once instead of at its next renewal.
5. **Expire.** If no renewal arrives, e.g. because the robot lost the broker, the robot closes the session when the token expires (plus the clock tolerance), with reason `token-expired`.

If the IAM is unreachable during a renewal, the broker retries every 15 s; the session keeps its current token until then, so an IAM outage ends sessions at token expiry at the latest.

## Enforcement on the robot

The robot's `PeerLink` enforces the verified token, so applications can't forget it. The controller side doesn't enforce: a modified controller could skip that, so only the robot's checks count.

| What | Needs | Otherwise |
| --- | --- | --- |
| Controller sends a message on topic T | `data.write` on `robot:<id>/data:T` | Dropped; `denied` event on the robot's link |
| Controller calls `request(method)` | `data.write` on `robot:<id>/data:rpc/<method>` | Answered with `FORBIDDEN` |
| Robot sends a message on topic T | `data.read` on `robot:<id>/data:T` | Not sent: `send()` returns false. A robot can publish to every session; each gets what it may. |
| Robot's video/audio track goes out | `video.receive` / `audio.receive` on `robot:<id>/video:main` (`audio:main`) | Held back (the sender carries no track); sent once a renewed token grants it |
| Controller's video/audio comes in | `video.send` / `audio.send` | Ignored |

- Rights are re-applied whenever a renewed token arrives, e.g. video stops when `video.receive` is taken away.
- For your own checks (e.g. a custom media path), use `session.allows(permission, resource)`, or the link's `guard`. Both allow everything without security.
- Tracks are named `main` for now; one video and one audio track per robot.
- To switch tracks (e.g. resolutions) use `link.replaceLocalTrack(track)`, not the sender directly, so a track the session may not receive stays held back.

## Transport security (TLS)

Credentials and tokens must not cross the network in the clear, so use `wss://` in production.

- **Recommended setup:** a reverse proxy (Caddy, nginx) on the broker host terminates TLS and forwards to the broker on `127.0.0.1`. Caddy obtains Let's Encrypt certificates automatically:

  ```
  broker.example.com {
    reverse_proxy 127.0.0.1:8080
  }
  ```

- **`security.requireTls`:**
  - The broker closes non-TLS connections with `4005`. It recognizes TLS from the proxy's `X-Forwarded-Proto: https` header, so the broker port must not be reachable except through the proxy.
  - Endpoints refuse `ws://` URLs.
- **TURN over TLS** (`turns:` on 5349) can reuse the same certificate.

## What is and isn't protected

| Threat | Protection |
| --- | --- |
| A stranger registers or lists robots | Authentication at registration; `/robots` is closed (HTTP 403) with security on |
| Someone takes over a robot's ID | A robot's ID must be its identity; IDs can't be taken over by another identity |
| A recorded login is replayed | Single-use challenge; TLS |
| A revoked identity keeps access | Credential expiry plus refresh; session tokens re-checked at renewal (75% of 15 min by default) and at once on a policy change |
| A viewer tries to drive | No `data.write` grant, so the robot drops the commands |
| The controller's browser code is modified | The robot enforces, not the controller |
| A forged or replayed session request | The robot verifies the token's signature, robot, session, controller and expiry |
| The robot loses the broker | Sessions end when their tokens expire |
| **A compromised broker** | **Not covered.** The broker is the root of trust for sessions. |
| Flooding / DoS | Not covered yet, apart from the registration timeout |

WebRTC media and data are always encrypted between the peers (DTLS-SRTP). Security here is about *who* may connect and *what* they may do.
