import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { canonicalJson } from '../src/core/canonical.ts';
import { CredentialIssuer, type StageClaims } from '../src/sandbox/credential.ts';

const T = { timeout: 10_000 };
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

const claims: StageClaims = {
  runId: 'run_abc',
  stageId: 'stage_dev_S1',
  workId: 'wk_1',
  sliceId: 'S1',
  role: 'developer',
  driver: 'claude',
  looseShell: false,
  contractId: 'developer',
  contractHash: 'abc123',
  track: 'standard',
  grants: ['read', 'write'],
  issuedAt: 1_000_000,
  expiresAt: 2_000_000,
};

const parts = (t: string): string[] => t.split('.');
const withTag = (t: string, tag: string): string => `${parts(t)[0]}.${parts(t)[1]}.${tag}`;
const flipChar = (s: string, i: number): string => {
  const c = s[i] === 'A' ? 'B' : 'A';
  return s.slice(0, i) + c + s.slice(i + 1);
};
const reason = (r: unknown): unknown => (r as { reason?: unknown }).reason;

test('issue: returns token in lo1.<claims>.<tag> format with canonical base64url claims', T, () => {
  const r = new CredentialIssuer().issue(claims);
  const [prefix, body, tag] = parts(r.token);
  assert.equal(parts(r.token).length, 3);
  assert.equal(prefix, 'lo1');
  assert.equal(body, Buffer.from(canonicalJson(claims), 'utf8').toString('base64url'));
  assert.match(tag!, /^[A-Za-z0-9_-]{43}$/);
});

test('issue: credentialId is cr_ + first 16 hex of sha256 of the raw tag bytes', T, () => {
  const r = new CredentialIssuer().issue(claims);
  const tagBytes = Buffer.from(parts(r.token)[2]!, 'base64url');
  assert.equal(tagBytes.length, 32);
  const expected = 'cr_' + createHash('sha256').update(tagBytes).digest('hex').slice(0, 16);
  assert.equal(r.credentialId, expected);
});

test('issue: principal is Agent::"runId/stageId/role" and claims equal the input', T, () => {
  const r = new CredentialIssuer().issue(claims);
  assert.equal(r.principal, 'Agent::"run_abc/stage_dev_S1/developer"');
  assert.deepEqual(r.claims, claims);
});

test('issue: same claims in a different key order give identical token, id and principal', T, () => {
  const issuer = new CredentialIssuer();
  const a = issuer.issue(claims);
  const reordered = Object.fromEntries(Object.entries(claims).reverse()) as unknown as StageClaims;
  const b = issuer.issue(reordered);
  assert.equal(b.token, a.token);
  assert.equal(b.credentialId, a.credentialId);
  assert.equal(b.principal, a.principal);
});

test('issue: invalid runId, stageId or role throws naming the field', T, () => {
  const issuer = new CredentialIssuer();
  assert.throws(() => issuer.issue({ ...claims, runId: '' }), /runId/);
  assert.throws(() => issuer.issue({ ...claims, runId: 'run/abc' }), /runId/);
  assert.throws(() => issuer.issue({ ...claims, stageId: 'st 1' }), /stageId/);
  assert.throws(() => issuer.issue({ ...claims, stageId: '' }), /stageId/);
  assert.throws(() => issuer.issue({ ...claims, role: 'dev"' }), /role/);
  assert.throws(() => issuer.issue({ ...claims, role: 'dévéloper' }), /role/);
});

test('issue: invalid issuedAt or expiresAt throws naming the field', T, () => {
  const issuer = new CredentialIssuer();
  assert.throws(() => issuer.issue({ ...claims, issuedAt: 1.5 }), /issuedAt/);
  assert.throws(() => issuer.issue({ ...claims, issuedAt: Number.NaN }), /issuedAt/);
  assert.throws(() => issuer.issue({ ...claims, expiresAt: Number.MAX_SAFE_INTEGER + 1 }), /expiresAt/);
  assert.throws(() => issuer.issue({ ...claims, expiresAt: claims.issuedAt }), /expiresAt/);
  assert.throws(() => issuer.issue({ ...claims, expiresAt: claims.issuedAt - 1 }), /expiresAt/);
});

test('verify: valid token for the right stage before expiry returns ok with claims, principal, id', T, () => {
  const issuer = new CredentialIssuer();
  const r = issuer.issue(claims);
  const expected = { ok: true, claims: r.claims, principal: r.principal, credentialId: r.credentialId };
  assert.deepEqual(issuer.verify(r.token, { stageId: claims.stageId, now: 1_500_000 }), expected);
  assert.deepEqual(issuer.verify(r.token, { stageId: claims.stageId, now: claims.expiresAt - 1 }), expected);
  assert.deepEqual(issuer.verify(r.token, { stageId: claims.stageId, now: claims.issuedAt - 500 }), expected);
});

test('verify: non-strings, empty and oversize input are malformed without throwing', T, () => {
  const issuer = new CredentialIssuer();
  const opts = { stageId: claims.stageId, now: 1_500_000 };
  const verifyAny = issuer.verify.bind(issuer) as (t: unknown, o: typeof opts) => unknown;
  assert.deepEqual(verifyAny('', opts), { ok: false, reason: 'malformed' });
  assert.deepEqual(verifyAny(undefined, opts), { ok: false, reason: 'malformed' });
  assert.deepEqual(verifyAny(123, opts), { ok: false, reason: 'malformed' });
  assert.deepEqual(verifyAny(null, opts), { ok: false, reason: 'malformed' });
  assert.deepEqual(verifyAny('a'.repeat(8193), opts), { ok: false, reason: 'malformed' });
});

test('verify: wrong part count, prefix or tag shape is malformed', T, () => {
  const issuer = new CredentialIssuer();
  const t = issuer.issue(claims).token;
  const [, body, tag] = parts(t);
  const opts = { stageId: claims.stageId, now: 1_500_000 };
  assert.equal(reason(issuer.verify(`lo1.${body}`, opts)), 'malformed');
  assert.equal(reason(issuer.verify(`${t}.extra`, opts)), 'malformed');
  assert.equal(reason(issuer.verify(`lo2.${body}.${tag}`, opts)), 'malformed');
  assert.equal(reason(issuer.verify(withTag(t, tag!.slice(0, 42)), opts)), 'malformed');
  assert.equal(reason(issuer.verify(withTag(t, `${tag}A`), opts)), 'malformed');
  assert.equal(reason(issuer.verify(withTag(t, `${tag!.slice(0, 42)}=`), opts)), 'malformed');
});

test('verify: tampered claims, tampered tag or foreign token is bad-tag', T, () => {
  const issuer = new CredentialIssuer();
  const t = issuer.issue(claims).token;
  const [, body, tag] = parts(t);
  const opts = { stageId: claims.stageId, now: 1_500_000 };
  assert.deepEqual(issuer.verify(`lo1.${flipChar(body!, 5)}.${tag}`, opts), { ok: false, reason: 'bad-tag' });
  assert.deepEqual(issuer.verify(withTag(t, flipChar(tag!, 10)), opts), { ok: false, reason: 'bad-tag' });
  const foreign = new CredentialIssuer().issue(claims).token;
  assert.deepEqual(issuer.verify(foreign, opts), { ok: false, reason: 'bad-tag' });
  assert.deepEqual(issuer.verify(`lo1.${Buffer.from('{not json').toString('base64url')}.${tag}`, opts), {
    ok: false,
    reason: 'bad-tag',
  });
});

test('verify: tag written differently but decoding to the same bytes is bad-tag', T, () => {
  const issuer = new CredentialIssuer();
  const t = issuer.issue(claims).token;
  const tag = parts(t)[2]!;
  const alt = tag.slice(0, 42) + B64[B64.indexOf(tag[42]!) ^ 1];
  assert.deepEqual(Buffer.from(alt, 'base64url'), Buffer.from(tag, 'base64url'));
  assert.deepEqual(issuer.verify(withTag(t, alt), { stageId: claims.stageId, now: 1_500_000 }), {
    ok: false,
    reason: 'bad-tag',
  });
});

test('verify: expired at or after expiresAt; wrong stage before expiry; expired wins over wrong stage', T, () => {
  const issuer = new CredentialIssuer();
  const t = issuer.issue(claims).token;
  const s = claims.stageId;
  assert.deepEqual(issuer.verify(t, { stageId: s, now: claims.expiresAt }), { ok: false, reason: 'expired' });
  assert.deepEqual(issuer.verify(t, { stageId: s, now: claims.expiresAt + 1 }), { ok: false, reason: 'expired' });
  assert.deepEqual(issuer.verify(t, { stageId: 'other', now: 1_500_000 }), { ok: false, reason: 'wrong-stage' });
  assert.deepEqual(issuer.verify(t, { stageId: 'other', now: claims.expiresAt }), { ok: false, reason: 'expired' });
});

test('key: never exposed via JSON.stringify, util.inspect, errors or results', T, () => {
  const issuer = new CredentialIssuer();
  const r = issuer.issue(claims);
  const ok = issuer.verify(r.token, { stageId: claims.stageId, now: 1_500_000 });
  let message = '';
  try {
    issuer.issue({ ...claims, runId: '' });
  } catch (err) {
    message = String((err as Error).message);
  }
  const surfaces = [JSON.stringify(issuer), inspect(issuer, { showHidden: true, depth: 10 }), message];
  const all = surfaces.join('\n') + JSON.stringify(ok) + JSON.stringify({ ...r, token: '' });
  assert.ok(message.includes('runId'));
  assert.doesNotMatch(all, /[0-9a-f]{64}/i);
  assert.doesNotMatch(surfaces.join('\n'), /[A-Za-z0-9+/_-]{43}/);
  assert.doesNotMatch(surfaces.join('\n'), /[A-Za-z0-9+/]{43}=/);
  assert.doesNotMatch(all, /<Buffer|Uint8Array|ArrayBuffer|KeyObject/);
  assert.equal(CredentialIssuer.length, 0);
});

test('key: two issuers have different keys and give different tokens for the same claims', T, () => {
  const a = new CredentialIssuer();
  const b = new CredentialIssuer();
  const ta = a.issue(claims).token;
  const tb = b.issue(claims).token;
  const opts = { stageId: claims.stageId, now: 1_500_000 };
  assert.notEqual(ta, tb);
  assert.deepEqual(a.verify(tb, opts), { ok: false, reason: 'bad-tag' });
  assert.deepEqual(b.verify(ta, opts), { ok: false, reason: 'bad-tag' });
});

test('issue: the returned claims are a copy, so they still match the token after the input changes', T, () => {
  const issuer = new CredentialIssuer();
  const input: StageClaims = { ...claims, sliceId: undefined, grants: ['a/**'] };
  const issued = issuer.issue(input);
  input.grants.push('**');
  assert.deepEqual(issued.claims.grants, ['a/**']);
  const verified = issuer.verify(issued.token, { stageId: claims.stageId, now: 1_500_000 });
  assert.ok(verified.ok);
  assert.deepStrictEqual(verified.claims, issued.claims);
});

test('issue: claims too long for verify to accept throw, and the longest accepted token verifies', T, () => {
  const issuer = new CredentialIssuer();
  const withGrant = (n: number) => issuer.issue({ ...claims, grants: ['a'.repeat(n)] });
  assert.throws(() => withGrant(8_192), /too long/);
  let n = 8_192;
  for (let step = 4_096; step >= 1; step /= 2) { try { withGrant(n - step); } catch { n -= step; } }
  const longest = withGrant(n - 1);
  assert.ok(longest.token.length > 8_180 && longest.token.length <= 8_192);
  assert.ok(issuer.verify(longest.token, { stageId: claims.stageId, now: 1_500_000 }).ok);
});
