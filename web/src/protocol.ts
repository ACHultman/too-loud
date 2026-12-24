import type { LoudnessSeries, Measurement } from '../../src/dsp/analyzer.ts';

/**
 * What the page and the measuring worker say to each other. Samples go one
 * way, in pieces, and are transferred, not copied. Numbers come back.
 *
 * There is one worker for the life of the page, started when the page loads,
 * so its script is never fetched later. Each message names its job; a job
 * that has been superseded is dropped on the floor.
 */
export type ToWorker =
  | { type: 'start'; job: number; sampleRate: number; channels: number }
  | { type: 'chunk'; job: number; channels: Float32Array[]; frames: number }
  | { type: 'finish'; job: number };

export type FromWorker =
  | { type: 'progress'; job: number; frames: number }
  | { type: 'done'; job: number; measurement: Measurement; series: LoudnessSeries }
  | { type: 'error'; job: number; code: string; message: string };

/** Frames per chunk: about three seconds at 44.1 kHz, half a megabyte a channel. */
export const CHUNK_FRAMES = 131_072;
/** Chunks the page lets the worker fall behind by before it stops sending. */
export const CHUNKS_IN_FLIGHT = 4;
