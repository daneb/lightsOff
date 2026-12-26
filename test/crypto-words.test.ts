import { test } from 'node:test';
import assert from 'node:assert/strict';
import { complexityScore } from '../src/agents/supervisor.ts';

const cryptoFactor = (text: string) => complexityScore(text, undefined, { files: [] }).factors.find((f) => f.name === 'cryptography');

// AC1: common cryptography word forms
const wordForms = [
  'Add encryption of exports',
  'Store encrypted backups',
  'Verify the signatures of webhooks',
  'Rotate the certificates',
  'Use a cryptographic digest',
  'Passwords are hashed',
  'Generate ids with node crypto',
];

// AC2: module signature verification
const moduleSignatures = [
  'Add module signature verification',
  'Verify module signatures before loading',
  // "module" alone would make this a function's signature; "signed" outweighs it.
  'Reject a signed module whose signature is wrong',
];

// AC3: function signatures and cryptocurrency are not cryptography
const nonCrypto = [
  "Match upstream's function signature",
  'Verify that the function signature is unchanged',
  'The function signatures stay as they are',
  'Buy cryptocurrency',
];

for (const text of wordForms) {
  test(`cryptography factor (weight 2) for word form: ${text}`, { timeout: 10_000 }, () => {
    assert.equal(cryptoFactor(text)?.weight, 2);
  });
}

for (const text of moduleSignatures) {
  test(`cryptography factor (weight 2) for module signature verification: ${text}`, { timeout: 10_000 }, () => {
    assert.equal(cryptoFactor(text)?.weight, 2);
  });
}

for (const text of nonCrypto) {
  test(`no cryptography factor for: ${text}`, { timeout: 10_000 }, () => {
    assert.equal(cryptoFactor(text), undefined);
  });
}
