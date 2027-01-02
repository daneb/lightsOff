import { useState } from 'react';
import { get } from '../api';
import { loadFullText, type FullTextResult } from '../full-text';

/** Button that loads and shows the whole text of a log line the ledger keeps only the start of. */
export function FullText({ hash }: { hash: string }) {
  const [result, setResult] = useState<FullTextResult | null>(null);
  const toggle = async () => setResult(result ? null : await loadFullText(get, hash));
  return (
    <>
      {' '}<button className="show-all" onClick={toggle}>{result ? 'hide' : 'show all'}</button>
      {result && (result.ok ? <pre className="json">{result.text}</pre> : <div className="banner red xs">{result.error}</div>)}
    </>
  );
}
