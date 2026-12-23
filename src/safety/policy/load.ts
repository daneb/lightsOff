import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hashOf, sha256 } from '../../core/canonical.ts';
import { parsePolicies, type Policy } from './parse.ts';

export interface PolicyFile { name: string; sha256: string; text: string }
export interface PolicySet {
  /** Every policy, in load order: file by file, and in the order written within a file. */
  policies: Policy[];
  files: PolicyFile[];
  /** One hash for the whole set: `hashOf(files.map((f) => [f.name, f.sha256]))`. */
  hash: string;
}

const BASE = 'base.cedar';
const SUFFIX = '.cedar';

function policyFileNames(dir: string): string[] {
  const names: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.name.toLowerCase().endsWith(SUFFIX)) continue;
    if (!entry.name.endsWith(SUFFIX)) throw new Error(`policy file name must end in lowercase ${SUFFIX}: ${entry.name}`);
    if (!entry.isFile()) throw new Error(`policy entry is not a regular file: ${entry.name}`);
    names.push(entry.name);
  }
  if (!names.includes(BASE)) throw new Error(`missing ${BASE} in ${dir}`);
  const rest = names.filter((n) => n !== BASE).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return [BASE, ...rest];
}

function readPolicyFile(dir: string, name: string): PolicyFile {
  const bytes = readFileSync(join(dir, name));
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new Error(`policy file is not valid UTF-8: ${name}`);
  }
  return { name, sha256: sha256(bytes), text };
}

export function loadPolicies(dir: string = import.meta.dirname): PolicySet {
  const files = policyFileNames(dir).map((name) => readPolicyFile(dir, name));
  const policies: Policy[] = [];
  const seen = new Map<string, string>();
  for (const file of files) {
    const parsed = parsePolicies(file.text, file.name);
    if (parsed.length === 0) throw new Error(`policy file has no policies: ${file.name}`);
    for (const policy of parsed) {
      const other = seen.get(policy.id);
      if (other !== undefined) throw new Error(`duplicate @id "${policy.id}" in ${other} and ${file.name}`);
      seen.set(policy.id, file.name);
    }
    policies.push(...parsed);
  }
  return { policies, files, hash: hashOf(files.map((f) => [f.name, f.sha256])) };
}
