export interface PickerStatus { on: string[]; label: string; paused: boolean; last?: { at: string; started?: string; issue?: number; continued?: string; wait?: string } }
export interface PickerView { title: string; text: string; action?: 'pause' | 'resume'; workId?: string }

export interface IssueWork { id: string; status: string; createdAt: string; repoId: string | null; issue?: { number: number } }

const ON = 'Automatic start is on.';
const FINISHED = new Set(['done', 'failed', 'halted', 'cancelled', 'interrupted', 'rejected', 'split']);
const GITHUB = /^(?:https?:\/\/(?:[^@/]+@)?github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)/i;

/** The id of the newest unfinished work for an issue, so that it isn't started twice. */
export function openWork(works: Record<string, IssueWork>, repoId: string, issue: number): string | undefined {
  let newest: IssueWork | undefined;
  for (const w of Object.values(works)) {
    if (w.repoId !== repoId || w.issue?.number !== issue || FINISHED.has(w.status)) continue;
    if (!newest || w.createdAt > newest.createdAt) newest = w;
  }
  return newest?.id;
}

/** Whether a repo's location is on GitHub; automatic start works for no other repo. */
export function onGithub(location: string): boolean {
  return GITHUB.test(location.trim());
}

/** `time` is when the latest look happened, already formatted. */
export function pickerView(p: PickerStatus, repoId: string, time: string, github = true): PickerView {
  if (!github) return { title: 'Automatic start is off.', text: 'It only works for repositories on GitHub.' };
  if (!p.on.includes(repoId)) {
    return {
      title: 'Automatic start is off.',
      text: `To let the factory start this repository's issues labelled "${p.label}" by itself, set picker.repos["${repoId}"] to true in factory.config.json and restart the server.`,
    };
  }
  if (p.paused) {
    return { title: 'Automatic start is paused.', text: 'No issue starts by itself until you resume it. Work that is already running carries on.', action: 'resume' };
  }
  const last = p.last;
  if (last?.wait?.startsWith('failed issues in a row')) {
    return { title: 'Automatic start has stopped.', text: `There were too many ${last.wait}. Look at them, then resume.`, action: 'resume' };
  }
  if (last?.wait) return { title: 'Automatic start is waiting.', text: `Since ${time}: ${last.wait}.`, action: 'pause' };
  if (last?.started) return { title: ON, text: `Issue #${last.issue} was started at ${time}.`, action: 'pause', workId: last.started };
  if (last?.continued) return { title: ON, text: `Work that a restart cut off was continued at ${time}.`, action: 'pause' };
  return { title: ON, text: `It looks for open issues labelled "${p.label}" every few minutes.`, action: 'pause' };
}
