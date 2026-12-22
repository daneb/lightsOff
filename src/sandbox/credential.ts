import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { canonicalJson, sha256 } from '../core/canonical.ts';

/** Claims bound into a stage credential. `issuedAt` and `expiresAt` are milliseconds since the epoch. */
export interface StageClaims {
  runId: string;
  stageId: string;
  workId: string;
  sliceId?: string;
  role: string;
  driver: string;
  looseShell: boolean;
  contractId: string;
  contractHash: string;
  policyHash?: string;
  track: string;
  grants: string[];
  issuedAt: number;
  expiresAt: number;
}

export interface IssuedCredential {
  token: string;
  credentialId: string;
  principal: string;
  claims: StageClaims;
}

export type VerifyFailureReason = 'malformed' | 'bad-tag' | 'expired' | 'wrong-stage';

export type VerifyResult =
  | { ok: true; claims: StageClaims; principal: string; credentialId: string }
  | { ok: false; reason: VerifyFailureReason };

const PREFIX = 'lo1';
const MAX_TOKEN_LENGTH = 8192;
const IDENT = /^[A-Za-z0-9_-]+$/;
const TAG = /^[A-Za-z0-9_-]{43}$/;

function fail(reason: VerifyFailureReason): VerifyResult {
  return { ok: false, reason };
}

function validateClaims(claims: StageClaims): void {
  for (const field of ['runId', 'stageId', 'role'] as const) {
    const value = claims[field];
    if (typeof value !== 'string' || !IDENT.test(value)) throw new Error(`invalid claim: ${field}`);
  }
  for (const field of ['issuedAt', 'expiresAt'] as const) {
    if (!Number.isSafeInteger(claims[field])) throw new Error(`invalid claim: ${field}`);
  }
  if (claims.expiresAt <= claims.issuedAt) throw new Error('invalid claim: expiresAt must be later than issuedAt');
}

function principalOf(claims: StageClaims): string {
  return `Agent::"${claims.runId}/${claims.stageId}/${claims.role}"`;
}

function credentialIdOf(tagBytes: Buffer): string {
  return `cr_${sha256(tagBytes).slice(0, 16)}`;
}

function decodeClaims(body: string): StageClaims | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const c = parsed as StageClaims;
    if (typeof c.expiresAt !== 'number' || typeof c.stageId !== 'string') return undefined;
    return c;
  } catch {
    return undefined;
  }
}

/** Issues and verifies short-lived HMAC stage credentials under a private, per-instance key. */
export class CredentialIssuer {
  readonly #key: Buffer = randomBytes(32);

  issue(claims: StageClaims): IssuedCredential {
    validateClaims(claims);
    const body = Buffer.from(canonicalJson(claims), 'utf8').toString('base64url');
    const tagBytes = this.#tag(body);
    return {
      token: `${PREFIX}.${body}.${tagBytes.toString('base64url')}`,
      credentialId: credentialIdOf(tagBytes),
      principal: principalOf(claims),
      claims: { ...claims },
    };
  }

  verify(token: unknown, opts: { stageId: string; now: number }): VerifyResult {
    try {
      if (typeof token !== 'string' || token.length > MAX_TOKEN_LENGTH) return fail('malformed');
      const parts = token.split('.');
      if (parts.length !== 3) return fail('malformed');
      const [prefix, body, tag] = parts as [string, string, string];
      if (prefix !== PREFIX || !TAG.test(tag)) return fail('malformed');

      const expectedBytes = this.#tag(body);
      const expected = Buffer.from(expectedBytes.toString('base64url'), 'utf8');
      const actual = Buffer.from(tag, 'utf8');
      if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return fail('bad-tag');

      const claims = decodeClaims(body);
      if (!claims) return fail('malformed');
      if (!Number.isFinite(opts.now) || opts.now >= claims.expiresAt) return fail('expired');
      if (claims.stageId !== opts.stageId) return fail('wrong-stage');
      return { ok: true, claims, principal: principalOf(claims), credentialId: credentialIdOf(expectedBytes) };
    } catch {
      return fail('malformed');
    }
  }

  #tag(body: string): Buffer {
    return createHmac('sha256', this.#key).update(`${PREFIX}.${body}`).digest();
  }
}
