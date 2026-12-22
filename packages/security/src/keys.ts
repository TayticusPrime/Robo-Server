/**
 * Keys for signing session tokens. The broker signs with a private key; endpoints verify with the
 * matching public keys. Each key has an ID (`kid`) so keys can be rotated: a verifier accepts every
 * key in the published set, the issuer signs with the current one.
 *
 * Production: the private key belongs to the broker's certificate from the CA, loaded through a
 * KeyStore (file, HSM or cloud KMS). Development: `generateSigningKey()` makes a temporary one.
 */
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, type JWK } from 'jose';

/** Algorithms accepted for session tokens. Verifiers never accept anything else (e.g. "none" or HMAC). */
export const SIGNING_ALGORITHMS = ['ES256', 'Ed25519'] as const;
export type SigningAlgorithm = (typeof SIGNING_ALGORITHMS)[number];

/** A public key in JWK form, with its ID and algorithm. Safe to publish. */
export interface PublicJwk extends JWK {
  kid: string;
  alg: SigningAlgorithm;
}

export interface SigningKey {
  kid: string;
  alg: SigningAlgorithm;
  privateKey: CryptoKey;
  publicJwk: PublicJwk;
}

export interface KeyStore {
  /** The key new tokens are signed with. */
  signingKey(): Promise<SigningKey>;
  /** Every public key verifiers should accept (current and recently retired). */
  publicKeys(): Promise<PublicJwk[]>;
}

/**
 * A new key pair. ES256 (default) works in every browser's WebCrypto; Ed25519 needs a recent one.
 * `extractable: true` only if the private key must be saved, e.g. for a development key file.
 */
export async function generateSigningKey(alg: SigningAlgorithm = 'ES256', options: { extractable?: boolean } = {}): Promise<SigningKey> {
  const { privateKey, publicKey } = await generateKeyPair(alg, { extractable: options.extractable ?? false });
  const jwk = await exportJWK(publicKey);
  const kid = await calculateJwkThumbprint(jwk);
  return { kid, alg, privateKey, publicJwk: { ...jwk, kid, alg, use: 'sig' } };
}

/** Load a private key saved as a JWK (with "d"). The key ID is its thumbprint unless the JWK has one. */
export async function importSigningKey(privateJwk: JWK): Promise<SigningKey> {
  const alg = privateJwk.alg ?? (privateJwk.crv === 'Ed25519' ? 'Ed25519' : privateJwk.crv === 'P-256' ? 'ES256' : undefined);
  if (!alg || !(SIGNING_ALGORITHMS as readonly string[]).includes(alg)) {
    throw new Error(`Unsupported signing key: use ${SIGNING_ALGORITHMS.join(' or ')}`);
  }
  if (!privateJwk.d) throw new Error('Not a private key (no "d")');
  const privateKey = (await importJWK({ ...privateJwk, alg }, alg)) as CryptoKey;
  const { d: _d, p: _p, q: _q, dp: _dp, dq: _dq, qi: _qi, key_ops: _ops, ext: _ext, ...publicPart } = privateJwk;
  const kid = privateJwk.kid ?? (await calculateJwkThumbprint(publicPart));
  return { kid, alg: alg as SigningAlgorithm, privateKey, publicJwk: { ...publicPart, kid, alg: alg as SigningAlgorithm, use: 'sig' } };
}

/** Save an extractable private key as a JWK. Keep the result secret. */
export async function exportSigningKey(key: SigningKey): Promise<JWK> {
  return { ...(await exportJWK(key.privateKey)), kid: key.kid, alg: key.alg };
}

/** Keys held in memory: one current key plus retired ones still accepted by verifiers. */
export class StaticKeyStore implements KeyStore {
  private current: SigningKey;
  private retired: SigningKey[];

  constructor(current: SigningKey, retired: SigningKey[] = []) {
    this.current = current;
    this.retired = retired;
  }

  /** Sign new tokens with `next`; keep accepting the old key until `retire` drops it. */
  rotate(next: SigningKey, keepRetired = 1): void {
    this.retired = [this.current, ...this.retired].slice(0, keepRetired);
    this.current = next;
  }

  signingKey(): Promise<SigningKey> {
    return Promise.resolve(this.current);
  }

  publicKeys(): Promise<PublicJwk[]> {
    return Promise.resolve([this.current, ...this.retired].map((k) => ({ ...k.publicJwk })));
  }
}
