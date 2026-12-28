export interface PickerStatus { on: string[]; label: string; paused: boolean; last?: { at: string; started?: string; issue?: number; continued?: string; wait?: string } }
export interface PickerView { title: string; text: string; action?: 'pause' | 'resume'; workId?: string }

const ON = 'Automatic start is on.';

/** `time` is when the latest look happened, already formatted. */
export function pickerView(p: PickerStatus, repoId: string, time: string): PickerView {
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
