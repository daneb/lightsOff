import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BlobStore } from '../core/blobs.ts';
import { hashOf, sha256 } from '../core/canonical.ts';
import type { Ledger } from '../core/ledger.ts';
import type { PolicySet } from '../safety/policy/load.ts';

const POLICY_DIR = join(import.meta.dirname, '..', 'safety', 'policy');

/** One hash for the parser, the evaluator and the request builders: hashOf([[name, sha256 of the bytes], ...]) over every `.ts` file directly in `dir`, in name order. */
export function evaluatorVersion(dir: string = POLICY_DIR): string {
  const names = readdirSync(dir, { withFileTypes: true })
    .filter((e) => e.isFile() && e.name.endsWith('.ts'))
    .map((e) => e.name)
    .sort();
  return hashOf(names.map((n) => [n, sha256(readFileSync(join(dir, n)))]));
}

/** Append `policy.loaded`, and put each file's text in the blob store. */
export function recordPolicies(ledger: Ledger, blobs: BlobStore, set: PolicySet): void {
  for (const f of set.files) blobs.put(f.text);
  ledger.append({
    stream: 'factory', type: 'policy.loaded', actor: 'factory',
    payload: { policyHash: set.hash, evaluator: evaluatorVersion(), files: set.files.map(({ name, sha256 }) => ({ name, sha256 })) },
  });
}
