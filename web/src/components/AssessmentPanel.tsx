import { useState } from 'react';
import { post } from '../api';
import { assessmentState, factsLine, retryAssessment, type AssessableRun, type AssessmentView } from '../assessment';
import { Empty, Panel } from './ui';

type Entry = { text: string; evidence?: string[] };

function EntryList({ title, items }: { title: string; items: Entry[] }) {
  return (
    <>
      <div className="md-h3">{title}</div>
      {items.length === 0 ? <div className="xs dim">None</div> : (
        <ul className="xs">
          {items.map((x, i) => (
            <li key={i}>
              {x.text}
              {x.evidence && x.evidence.length > 0 && <ul className="dim">{x.evidence.map((e, j) => <li key={j}>{e}</li>)}</ul>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function RetryButton({ runId }: { runId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const onRetry = async () => {
    setBusy(true);
    setError('');
    try {
      const result = await retryAssessment(post, runId);
      if (!result.ok) setError(result.error);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <button className="btn ghost" disabled={busy} onClick={onRetry}>Retry assessment</button>
      {error && <div className="banner red xs">{error}</div>}
    </>
  );
}

/** The run's assessment: facts line and what went well, what went wrong, and actions. */
export function AssessmentPanel({ run }: { run: AssessableRun & { id: string } }) {
  const state = assessmentState(run);
  if (state === 'none') return null;
  if (state === 'pending') return <Panel title="Assessment"><Empty>Assessed when the run ends.</Empty></Panel>;
  if (state === 'failed') {
    return (
      <Panel title="Assessment">
        <div className="banner red xs">{run.assessmentError}</div>
        <RetryButton runId={run.id} />
      </Panel>
    );
  }
  const a = run.assessment as AssessmentView;
  return (
    <Panel title="Assessment">
      <div className="mono xs dim">{factsLine(a.facts)}</div>
      <EntryList title="Went well" items={a.wentWell} />
      <EntryList title="Went wrong" items={a.wentWrong} />
      <EntryList title="Actions" items={a.actions} />
    </Panel>
  );
}
