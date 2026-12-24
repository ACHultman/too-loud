/**
 * The measuring worker. It runs the same Analyzer the MCP server runs, on
 * samples the page has already decoded, so a long file does not freeze the tab.
 */
import { UserError } from '../../src/audio/types.ts';
import { Analyzer } from '../../src/dsp/analyzer.ts';
import type { FromWorker, ToWorker } from './protocol.ts';

interface WorkerScope {
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
}
const scope = self as unknown as WorkerScope;

let analyzer: Analyzer | null = null;
let job = -1;
let frames = 0;

function handle(message: ToWorker): void {
  if (message.type === 'start') {
    job = message.job;
    frames = 0;
    analyzer = null;
    analyzer = new Analyzer(message.sampleRate, message.channels);
    return;
  }
  // Left over from a job that was stopped or replaced, or that has already failed.
  if (message.job !== job || analyzer === null) return;
  if (message.type === 'chunk') {
    analyzer.process(message.channels, message.frames);
    frames += message.frames;
    scope.postMessage({ type: 'progress', job, frames });
    return;
  }
  if (frames === 0) throw new UserError('empty_file', 'The file contains no audio samples.');
  const series = analyzer.series();
  const measurement = analyzer.finish();
  analyzer = null;
  scope.postMessage({ type: 'done', job, measurement, series }, [
    series.momentary.buffer,
    series.shortTerm.buffer,
  ]);
}

scope.onmessage = (event) => {
  try {
    handle(event.data);
  } catch (error) {
    analyzer = null;
    scope.postMessage({
      type: 'error',
      job: event.data.job,
      code: error instanceof UserError ? error.code : 'internal_error',
      message: error instanceof Error ? error.message : String(error),
    });
  }
};
