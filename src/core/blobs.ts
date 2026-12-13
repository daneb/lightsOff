import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from './canonical.ts';

/** Content-addressed, write-once artifact store. Files are made read-only (0444). */
export class BlobStore {
  readonly root: string;

  constructor(root: string) {
    this.root = root;
    mkdirSync(root, { recursive: true });
  }

  #path(hash: string): string {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error(`invalid blob hash: ${hash}`);
    return join(this.root, hash.slice(0, 2), hash.slice(2));
  }

  put(content: string | Uint8Array): string {
    const hash = sha256(content);
    const path = this.#path(hash);
    if (!existsSync(path)) {
      mkdirSync(join(this.root, hash.slice(0, 2)), { recursive: true });
      writeFileSync(path, content, { flag: 'wx' });
      chmodSync(path, 0o444);
    }
    return hash;
  }

  get(hash: string): string {
    const content = readFileSync(this.#path(hash), 'utf8');
    if (sha256(content) !== hash) throw new Error(`blob ${hash} failed integrity check`);
    return content;
  }

  has(hash: string): boolean {
    return existsSync(this.#path(hash));
  }
}
