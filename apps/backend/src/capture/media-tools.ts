import { spawn } from 'node:child_process';
import type { SpawnOptions } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';

/** Fixed local inputs and outputs; callers never supply a media path. */
const SOURCE_FILE = 'source.video';
const AUDIO_FILE = 'audio.wav';
const FRAME_PATTERN = 'frame-%02d.jpg';
const FRAME_FILE = /^frame-(\d{2})\.jpg$/;

const MEDIA_FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm';
const PROBE_TIMEOUT_MS = 10_000;
const AUDIO_TIMEOUT_MS = 45_000;
const FRAME_TIMEOUT_MS = 60_000;

const MAX_FRAMES = 5;
const FRAME_WIDTH = 480;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_DIAGNOSTIC_CHARS = 64 * 1024;

const SCENE_FILTER = "setpts=PTS-STARTPTS,select='gt(scene,0.3)',scale=480:-2,setsar=1,showinfo";
const FIRST_FRAME_FILTER = "setpts=PTS-STARTPTS,select='eq(n,0)',scale=480:-2,setsar=1,showinfo";

export type MediaToolsFailureReason =
  'media_invalid' | 'media_no_frames' | 'media_process_failed' | 'media_timeout';

export interface MediaToolsFailure {
  kind: 'failed';
  reason: MediaToolsFailureReason;
}

export interface ProcessRunRequest {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  readonly timeoutMs: number;
}

export interface ProcessRunResult {
  readonly code: number | null;
  readonly timedOut: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

/** Injected in tests; production spawns a real child with the same contract. */
export type ProcessRunner = (request: ProcessRunRequest) => Promise<ProcessRunResult>;

export interface ChildProcessLike {
  readonly stdout: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null;
  readonly stderr: { on(event: 'data', listener: (chunk: Buffer) => void): unknown } | null;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null) => void): unknown;
  kill(signal?: NodeJS.Signals | number): boolean;
}

export type SpawnProcess = (
  command: string,
  args: readonly string[],
  options: SpawnOptions,
) => ChildProcessLike;

const defaultSpawn: SpawnProcess = (command, args, options) => spawn(command, [...args], options);

/**
 * Spawn without a shell, close stdin, collect bounded diagnostics, and on
 * timeout kill with SIGKILL and wait for `close` before resolving.
 */
export function createNodeProcessRunner(spawnImpl: SpawnProcess = defaultSpawn): ProcessRunner {
  return (request) =>
    new Promise<ProcessRunResult>((resolve, reject) => {
      const child = spawnImpl(request.command, request.args, {
        cwd: request.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;

      const append = (stream: 'stdout' | 'stderr', chunk: Buffer): void => {
        const text = chunk.toString('utf8');
        if (stream === 'stdout') {
          if (stdout.length < MAX_DIAGNOSTIC_CHARS) {
            stdout += text.slice(0, MAX_DIAGNOSTIC_CHARS - stdout.length);
          }
        } else if (stderr.length < MAX_DIAGNOSTIC_CHARS) {
          stderr += text.slice(0, MAX_DIAGNOSTIC_CHARS - stderr.length);
        }
      };

      child.stdout?.on('data', (chunk: Buffer) => append('stdout', chunk));
      child.stderr?.on('data', (chunk: Buffer) => append('stderr', chunk));

      const timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        child.kill('SIGKILL');
      }, request.timeoutMs);
      timer.unref?.();

      child.on('error', (error: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });

      child.on('close', (code: number | null) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, timedOut, stdout, stderr });
      });
    });
}

export interface MediaToolsDeps {
  run?: ProcessRunner;
}

export interface ProbeMediaInput {
  directory: string;
}

export interface ProbeMediaSuccess {
  kind: 'ok';
  hasAudio: boolean;
  durationSeconds: number;
  videoIndex: number;
}

export type ProbeMediaResult = ProbeMediaSuccess | MediaToolsFailure;

export interface ExtractAudioInput {
  directory: string;
  /** Optional absolute stream index; resolved with ffprobe when omitted. */
  audioIndex?: number;
}

export interface ExtractAudioSuccess {
  kind: 'ok';
  path: string;
}

export type ExtractAudioResult = ExtractAudioSuccess | MediaToolsFailure;

export interface ExtractFramesInput {
  directory: string;
  /** Optional absolute stream index; resolved with ffprobe when omitted. */
  videoIndex?: number;
}

export interface ExtractedFrame {
  index: number;
  timestampSeconds: number;
  path: string;
}

export interface ExtractFramesSuccess {
  kind: 'ok';
  frames: ExtractedFrame[];
}

export type ExtractFramesResult = ExtractFramesSuccess | MediaToolsFailure;

interface ProbeDetails {
  hasAudio: boolean;
  durationSeconds: number;
  videoIndex: number;
  audioIndex: number | null;
}

type ProbeDetailsResult = { kind: 'ok'; details: ProbeDetails } | MediaToolsFailure;

function fail(reason: MediaToolsFailureReason): MediaToolsFailure {
  return { kind: 'failed', reason };
}

function probeArgs(): string[] {
  return [
    '-v',
    'error',
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    MEDIA_FORMAT_WHITELIST,
    '-show_entries',
    'format=duration:stream=index,codec_type:stream_disposition=attached_pic',
    '-of',
    'json',
    SOURCE_FILE,
  ];
}

function parseProbeJson(stdout: string): ProbeDetails | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;

  const format = (parsed as { format?: unknown }).format;
  const streams = (parsed as { streams?: unknown }).streams;
  if (typeof format !== 'object' || format === null) return null;
  if (!Array.isArray(streams)) return null;

  const rawDuration = (format as { duration?: unknown }).duration;
  const duration =
    typeof rawDuration === 'string' || typeof rawDuration === 'number'
      ? Number(rawDuration)
      : Number.NaN;
  if (!Number.isFinite(duration) || duration <= 0 || duration > 900) return null;

  let videoIndex: number | null = null;
  let audioIndex: number | null = null;

  for (const raw of streams) {
    if (typeof raw !== 'object' || raw === null) continue;
    const stream = raw as { index?: unknown; codec_type?: unknown; disposition?: unknown };
    if (typeof stream.index !== 'number' || !Number.isInteger(stream.index)) continue;

    if (stream.codec_type === 'video') {
      const disposition = stream.disposition;
      const attached =
        typeof disposition === 'object' && disposition !== null
          ? (disposition as { attached_pic?: unknown }).attached_pic
          : undefined;
      if (attached === 1 || attached === '1' || attached === true) continue;
      if (videoIndex === null) videoIndex = stream.index;
    } else if (stream.codec_type === 'audio' && audioIndex === null) {
      audioIndex = stream.index;
    }
  }

  if (videoIndex === null) return null;
  return { hasAudio: audioIndex !== null, durationSeconds: duration, videoIndex, audioIndex };
}

async function runProbe(directory: string, runner: ProcessRunner): Promise<ProbeDetailsResult> {
  let result: ProcessRunResult;
  try {
    result = await runner({
      command: 'ffprobe',
      args: probeArgs(),
      cwd: directory,
      timeoutMs: PROBE_TIMEOUT_MS,
    });
  } catch {
    return fail('media_process_failed');
  }

  if (result.timedOut) return fail('media_timeout');
  if (result.code !== 0) return fail('media_invalid');

  const details = parseProbeJson(result.stdout);
  return details === null ? fail('media_invalid') : { kind: 'ok', details };
}

export async function probeMedia(
  input: ProbeMediaInput,
  deps: MediaToolsDeps = {},
): Promise<ProbeMediaResult> {
  const runner = deps.run ?? createNodeProcessRunner();
  const result = await runProbe(input.directory, runner);
  if (result.kind === 'failed') return result;
  return {
    kind: 'ok',
    hasAudio: result.details.hasAudio,
    durationSeconds: result.details.durationSeconds,
    videoIndex: result.details.videoIndex,
  };
}

function audioArgs(audioIndex: number): string[] {
  return [
    '-nostdin',
    '-v',
    'error',
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    MEDIA_FORMAT_WHITELIST,
    '-i',
    SOURCE_FILE,
    '-map',
    `0:${audioIndex}`,
    '-vn',
    '-ac',
    '1',
    '-ar',
    '16000',
    '-c:a',
    'pcm_s16le',
    '-f',
    'wav',
    AUDIO_FILE,
  ];
}

function isWav(data: Buffer): boolean {
  return (
    data.length >= 12 &&
    data.toString('ascii', 0, 4) === 'RIFF' &&
    data.toString('ascii', 8, 12) === 'WAVE'
  );
}

export async function extractAudio(
  input: ExtractAudioInput,
  deps: MediaToolsDeps = {},
): Promise<ExtractAudioResult> {
  const runner = deps.run ?? createNodeProcessRunner();

  let audioIndex = input.audioIndex;
  if (audioIndex === undefined) {
    const probed = await runProbe(input.directory, runner);
    if (probed.kind === 'failed') return probed;
    if (probed.details.audioIndex === null) return fail('media_invalid');
    audioIndex = probed.details.audioIndex;
  }

  let result: ProcessRunResult;
  try {
    result = await runner({
      command: 'ffmpeg',
      args: audioArgs(audioIndex),
      cwd: input.directory,
      timeoutMs: AUDIO_TIMEOUT_MS,
    });
  } catch {
    return fail('media_process_failed');
  }

  if (result.timedOut) return fail('media_timeout');
  if (result.code !== 0) return fail('media_process_failed');

  const audioPath = path.join(input.directory, AUDIO_FILE);
  let data: Buffer;
  try {
    data = await readFile(audioPath);
  } catch {
    return fail('media_process_failed');
  }
  if (!isWav(data)) return fail('media_invalid');

  return { kind: 'ok', path: audioPath };
}

function frameArgs(videoIndex: number, filter: string, frameCount: number): string[] {
  return [
    '-nostdin',
    '-v',
    'info',
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    MEDIA_FORMAT_WHITELIST,
    '-i',
    SOURCE_FILE,
    '-map',
    `0:${videoIndex}`,
    '-an',
    '-vf',
    filter,
    '-fps_mode',
    'vfr',
    '-frames:v',
    String(frameCount),
    '-c:v',
    'mjpeg',
    '-q:v',
    '8',
    '-start_number',
    '0',
    FRAME_PATTERN,
  ];
}

async function listFrameFiles(directory: string): Promise<string[]> {
  let entries: string[];
  try {
    entries = await readdir(directory);
  } catch {
    return [];
  }

  const frames: Array<{ name: string; index: number }> = [];
  for (const name of entries) {
    const digits = FRAME_FILE.exec(name)?.[1];
    if (digits === undefined) continue;
    frames.push({ name, index: Number(digits) });
  }
  frames.sort((left, right) => left.index - right.index);
  return frames.map((entry) => entry.name);
}

function parseShowinfoTimestamps(stderr: string): number[] {
  const timestamps: number[] = [];
  for (const line of stderr.split('\n')) {
    if (!line.includes('Parsed_showinfo')) continue;
    const value = /pts_time:\s*([0-9]+(?:\.[0-9]+)?)/.exec(line)?.[1];
    if (value === undefined) continue;
    const timestamp = Number(value);
    if (Number.isFinite(timestamp)) timestamps.push(timestamp);
  }
  return timestamps;
}

/**
 * Read the SOF marker width from a JPEG. Returns null for anything that is not
 * a structurally valid JPEG header.
 */
function jpegWidth(buffer: Buffer): number | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;

  let offset = 2;
  while (offset + 1 < buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = buffer[offset + 1];
    if (marker === undefined) return null;

    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    if (offset + 4 > buffer.length) return null;

    const length = buffer.readUInt16BE(offset + 2);
    if (length < 2) return null;

    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 9 > buffer.length) return null;
      return buffer.readUInt16BE(offset + 7);
    }

    offset += 2 + length;
  }
  return null;
}

type FrameRun =
  { kind: 'ok'; code: number | null; names: string[]; timestamps: number[] } | MediaToolsFailure;

async function runFrames(
  directory: string,
  videoIndex: number,
  filter: string,
  frameCount: number,
  runner: ProcessRunner,
): Promise<FrameRun> {
  let result: ProcessRunResult;
  try {
    result = await runner({
      command: 'ffmpeg',
      args: frameArgs(videoIndex, filter, frameCount),
      cwd: directory,
      timeoutMs: FRAME_TIMEOUT_MS,
    });
  } catch {
    return fail('media_process_failed');
  }

  if (result.timedOut) return fail('media_timeout');

  return {
    kind: 'ok',
    code: result.code,
    names: await listFrameFiles(directory),
    timestamps: parseShowinfoTimestamps(result.stderr),
  };
}

async function validateFrames(
  directory: string,
  names: readonly string[],
  timestamps: readonly number[],
): Promise<ExtractFramesResult> {
  if (names.length === 0) return fail('media_no_frames');
  if (names.length !== timestamps.length) return fail('media_process_failed');

  const frames: ExtractedFrame[] = [];
  for (const [position, name] of names.entries()) {
    const timestamp = timestamps[position];
    if (timestamp === undefined) return fail('media_process_failed');

    const digits = FRAME_FILE.exec(name)?.[1];
    if (digits === undefined) return fail('media_invalid');

    const framePath = path.join(directory, name);
    let data: Buffer;
    try {
      data = await readFile(framePath);
    } catch {
      return fail('media_process_failed');
    }

    if (data.byteLength > MAX_FRAME_BYTES) return fail('media_invalid');
    if (jpegWidth(data) !== FRAME_WIDTH) return fail('media_invalid');

    frames.push({ index: Number(digits), timestampSeconds: timestamp, path: framePath });
  }

  return { kind: 'ok', frames };
}

export async function extractFrames(
  input: ExtractFramesInput,
  deps: MediaToolsDeps = {},
): Promise<ExtractFramesResult> {
  const runner = deps.run ?? createNodeProcessRunner();

  let videoIndex = input.videoIndex;
  if (videoIndex === undefined) {
    const probed = await runProbe(input.directory, runner);
    if (probed.kind === 'failed') return probed;
    videoIndex = probed.details.videoIndex;
  }

  const scene = await runFrames(input.directory, videoIndex, SCENE_FILTER, MAX_FRAMES, runner);
  if (scene.kind === 'failed') return scene;
  if (scene.names.length > 0) {
    if (scene.code !== 0) return fail('media_process_failed');
    return validateFrames(input.directory, scene.names, scene.timestamps);
  }

  // A still video has no scene change and ffmpeg may exit non-zero without
  // writing a frame. Keep one representative frame so OCR still sees on-screen
  // text: no scene change does not mean no text.
  const fallback = await runFrames(input.directory, videoIndex, FIRST_FRAME_FILTER, 1, runner);
  if (fallback.kind === 'failed') return fallback;
  if (fallback.names.length === 0) {
    return fail(fallback.code === 0 ? 'media_no_frames' : 'media_process_failed');
  }
  if (fallback.code !== 0) return fail('media_process_failed');

  return validateFrames(input.directory, fallback.names, fallback.timestamps);
}
