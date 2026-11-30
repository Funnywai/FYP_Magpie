import { execFile, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { cleanupInstagramAttempt } from '../src/capture/instagram-download.js';
import {
  createNodeProcessRunner,
  extractAudio,
  extractFrames,
  probeMedia,
  type ChildProcessLike,
  type ProcessRunRequest,
  type ProcessRunResult,
  type ProcessRunner,
  type SpawnProcess,
} from '../src/capture/media-tools.js';

const execFileAsync = promisify(execFile);

const FORMAT_WHITELIST = 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm';
const SCENE_FILTER = "setpts=PTS-STARTPTS,select='gt(scene,0.3)',scale=480:-2,setsar=1,showinfo";
const FIRST_FRAME_FILTER = "setpts=PTS-STARTPTS,select='eq(n,0)',scale=480:-2,setsar=1,showinfo";

/** A real 480x2 JPEG generated once so the fake-runner tests need no ffmpeg. */
const TINY_JPEG = Buffer.from(
  '/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYzLjI0LjEwMAD/2wBDAAgQEBMQExYWFhYWFhoYGhsbGxoaGhobGxsdHR0iIiIdHR0bGx0dICAiIiUmJSMjIiMmJigoKDAwLi44ODpFRVP/xABKAAEAAAAAAAAAAAAAAAAAAAAAAQEAAAAAAAAAAAAAAAAAAAAAEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAAgHgAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/9k=',
  'base64',
);

const PROBE_JSON = JSON.stringify({
  format: { duration: '2.500000' },
  streams: [
    { index: 0, codec_type: 'video', disposition: { attached_pic: 0 } },
    { index: 1, codec_type: 'audio', disposition: { attached_pic: 0 } },
  ],
});

const PROBE_ARGS = [
  '-v',
  'error',
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  FORMAT_WHITELIST,
  '-show_entries',
  'format=duration:stream=index,codec_type:stream_disposition=attached_pic',
  '-of',
  'json',
  'source.video',
];

const AUDIO_ARGS = [
  '-nostdin',
  '-v',
  'error',
  '-protocol_whitelist',
  'file',
  '-format_whitelist',
  FORMAT_WHITELIST,
  '-i',
  'source.video',
  '-map',
  '0:1',
  '-vn',
  '-ac',
  '1',
  '-ar',
  '16000',
  '-c:a',
  'pcm_s16le',
  '-f',
  'wav',
  'audio.wav',
];

function frameArgs(filter: string, count: number): string[] {
  return [
    '-nostdin',
    '-v',
    'info',
    '-protocol_whitelist',
    'file',
    '-format_whitelist',
    FORMAT_WHITELIST,
    '-i',
    'source.video',
    '-map',
    '0:0',
    '-an',
    '-vf',
    filter,
    '-fps_mode',
    'vfr',
    '-frames:v',
    String(count),
    '-c:v',
    'mjpeg',
    '-q:v',
    '8',
    '-start_number',
    '0',
    'frame-%02d.jpg',
  ];
}

const SCENE_ARGS = frameArgs(SCENE_FILTER, 5);
const FIRST_FRAME_ARGS = frameArgs(FIRST_FRAME_FILTER, 1);

function showinfo(timestamp: number): string {
  return `[Parsed_showinfo_5 @ 0x1] n:   0 pts:    ${timestamp} pts_time:${timestamp} duration:1 pos:0 fmt:yuvj420p`;
}

function okResult(overrides: Partial<ProcessRunResult> = {}): ProcessRunResult {
  return { code: 0, timedOut: false, stdout: '', stderr: '', ...overrides };
}

interface FakeRunner {
  run: ProcessRunner;
  requests: ProcessRunRequest[];
}

function fakeRunner(
  handler: (request: ProcessRunRequest) => Promise<ProcessRunResult>,
): FakeRunner {
  const requests: ProcessRunRequest[] = [];
  return {
    requests,
    run: async (request) => {
      requests.push(request);
      return handler(request);
    },
  };
}

function setJpegWidth(source: Buffer, width: number): Buffer {
  const copy = Buffer.from(source);
  for (let offset = 2; offset + 9 < copy.length; offset += 1) {
    if (copy[offset] === 0xff && copy[offset + 1] === 0xc0) {
      copy.writeUInt16BE(width, offset + 7);
      return copy;
    }
  }
  throw new Error('SOF0 marker not found');
}

function jpegWidth(data: Buffer): number | null {
  let offset = 2;
  while (offset + 1 < data.length) {
    if (data[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    const marker = data[offset + 1];
    if (
      marker === 0xd8 ||
      marker === 0x01 ||
      (marker !== undefined && marker >= 0xd0 && marker <= 0xd7)
    ) {
      offset += 2;
      continue;
    }
    if (marker === undefined || marker === 0xd9 || marker === 0xda) return null;
    if (offset + 4 > data.length) return null;
    const length = data.readUInt16BE(offset + 2);
    if (length < 2) return null;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (offset + 9 > data.length) return null;
      return data.readUInt16BE(offset + 7);
    }
    offset += 2 + length;
  }
  return null;
}

async function isMissing(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return false;
  } catch {
    return true;
  }
}

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(path.join(os.tmpdir(), 'magpie-media-tools-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('probeMedia with a fake runner', () => {
  it('runs ffprobe with the exact argv and reports audio/video', async () => {
    const fake = fakeRunner(async () => okResult({ stdout: PROBE_JSON, stderr: 'ffprobe noise' }));

    const result = await probeMedia({ directory }, { run: fake.run });

    expect(result).toEqual({
      kind: 'ok',
      hasAudio: true,
      durationSeconds: 2.5,
      videoIndex: 0,
    });
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0];
    expect(request?.command).toBe('ffprobe');
    expect(request?.args).toEqual(PROBE_ARGS);
    expect(request?.cwd).toBe(directory);
    expect(request?.timeoutMs).toBe(10_000);
  });

  it('ignores attached_pic video streams and detects video-only media', async () => {
    const stdout = JSON.stringify({
      format: { duration: '1.0' },
      streams: [
        { index: 0, codec_type: 'video', disposition: { attached_pic: 1 } },
        { index: 1, codec_type: 'video', disposition: { attached_pic: 0 } },
      ],
    });
    const fake = fakeRunner(async () => okResult({ stdout }));

    const result = await probeMedia({ directory }, { run: fake.run });

    expect(result).toEqual({ kind: 'ok', hasAudio: false, durationSeconds: 1, videoIndex: 1 });
  });

  it('returns media_invalid for a non-zero exit, malformed JSON, or no video track', async () => {
    const nonZero = fakeRunner(async () => okResult({ code: 1 }));
    await expect(probeMedia({ directory }, { run: nonZero.run })).resolves.toEqual({
      kind: 'failed',
      reason: 'media_invalid',
    });

    const malformed = fakeRunner(async () => okResult({ stdout: 'not json' }));
    await expect(probeMedia({ directory }, { run: malformed.run })).resolves.toEqual({
      kind: 'failed',
      reason: 'media_invalid',
    });

    const noVideo = fakeRunner(async () =>
      okResult({
        stdout: JSON.stringify({
          format: { duration: '1' },
          streams: [{ index: 0, codec_type: 'audio' }],
        }),
      }),
    );
    await expect(probeMedia({ directory }, { run: noVideo.run })).resolves.toEqual({
      kind: 'failed',
      reason: 'media_invalid',
    });
  });

  it('returns media_timeout when the probe is killed', async () => {
    const fake = fakeRunner(async () => okResult({ code: null, timedOut: true }));
    await expect(probeMedia({ directory }, { run: fake.run })).resolves.toEqual({
      kind: 'failed',
      reason: 'media_timeout',
    });
  });
});

describe('extractAudio with a fake runner', () => {
  it('runs ffmpeg with the exact argv and validates the WAV output', async () => {
    const fake = fakeRunner(async (request) => {
      await writeFile(path.join(request.cwd, 'audio.wav'), 'RIFF0000WAVEfmt ');
      return okResult();
    });

    const result = await extractAudio({ directory, audioIndex: 1 }, { run: fake.run });

    expect(result).toEqual({ kind: 'ok', path: path.join(directory, 'audio.wav') });
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0];
    expect(request?.command).toBe('ffmpeg');
    expect(request?.args).toEqual(AUDIO_ARGS);
    expect(request?.cwd).toBe(directory);
    expect(request?.timeoutMs).toBe(45_000);
  });

  it('resolves the audio index with ffprobe when it is omitted', async () => {
    const fake = fakeRunner(async (request) => {
      if (request.command === 'ffprobe') return okResult({ stdout: PROBE_JSON });
      await writeFile(path.join(request.cwd, 'audio.wav'), 'RIFF0000WAVEfmt ');
      return okResult();
    });

    const result = await extractAudio({ directory }, { run: fake.run });

    expect(result.kind).toBe('ok');
    expect(fake.requests.map((request) => request.command)).toEqual(['ffprobe', 'ffmpeg']);
    expect(fake.requests[1]?.args).toEqual(AUDIO_ARGS);
  });

  it('returns media_invalid when no audio track exists', async () => {
    const stdout = JSON.stringify({
      format: { duration: '1' },
      streams: [{ index: 0, codec_type: 'video' }],
    });
    const fake = fakeRunner(async () => okResult({ stdout }));

    const result = await extractAudio({ directory }, { run: fake.run });

    expect(result).toEqual({ kind: 'failed', reason: 'media_invalid' });
  });

  it('returns media_invalid when the WAV output is malformed', async () => {
    const fake = fakeRunner(async (request) => {
      await writeFile(path.join(request.cwd, 'audio.wav'), 'not a wav');
      return okResult();
    });

    const result = await extractAudio({ directory, audioIndex: 1 }, { run: fake.run });

    expect(result).toEqual({ kind: 'failed', reason: 'media_invalid' });
  });

  it('returns media_process_failed when ffmpeg exits non-zero', async () => {
    const fake = fakeRunner(async () => okResult({ code: 2 }));
    const result = await extractAudio({ directory, audioIndex: 1 }, { run: fake.run });

    expect(result).toEqual({ kind: 'failed', reason: 'media_process_failed' });
  });
});

describe('extractFrames with a fake runner', () => {
  it('runs the scene pass with the exact argv and pairs timestamps one-to-one', async () => {
    const fake = fakeRunner(async (request) => {
      await writeFile(path.join(request.cwd, 'frame-00.jpg'), TINY_JPEG);
      return okResult({ stderr: showinfo(0) });
    });

    const result = await extractFrames({ directory, videoIndex: 0 }, { run: fake.run });

    expect(result).toEqual({
      kind: 'ok',
      frames: [{ index: 0, timestampSeconds: 0, path: path.join(directory, 'frame-00.jpg') }],
    });
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0];
    expect(request?.command).toBe('ffmpeg');
    expect(request?.args).toEqual(SCENE_ARGS);
    expect(request?.cwd).toBe(directory);
    expect(request?.timeoutMs).toBe(60_000);
  });

  it('falls back to the first frame when the scene pass produces none', async () => {
    let calls = 0;
    const fake = fakeRunner(async (request) => {
      calls += 1;
      if (calls === 1) return okResult();
      await writeFile(path.join(request.cwd, 'frame-00.jpg'), TINY_JPEG);
      return okResult({ stderr: showinfo(0) });
    });

    const result = await extractFrames({ directory, videoIndex: 0 }, { run: fake.run });

    expect(result.kind).toBe('ok');
    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0]?.args).toEqual(SCENE_ARGS);
    expect(fake.requests[1]?.args).toEqual(FIRST_FRAME_ARGS);
    if (result.kind === 'ok') expect(result.frames).toHaveLength(1);
  });

  it('returns media_no_frames when both passes produce nothing', async () => {
    const fake = fakeRunner(async () => okResult());
    const result = await extractFrames({ directory, videoIndex: 0 }, { run: fake.run });

    expect(result).toEqual({ kind: 'failed', reason: 'media_no_frames' });
    expect(fake.requests).toHaveLength(2);
  });

  it('returns media_process_failed when timestamps and files disagree', async () => {
    const fake = fakeRunner(async (request) => {
      await writeFile(path.join(request.cwd, 'frame-00.jpg'), TINY_JPEG);
      return okResult({ stderr: showinfo(0) + '\n' + showinfo(1) });
    });

    const result = await extractFrames({ directory, videoIndex: 0 }, { run: fake.run });

    expect(result).toEqual({ kind: 'failed', reason: 'media_process_failed' });
  });

  it('rejects a JPEG that is not exactly 480 px wide', async () => {
    const wrongWidth = setJpegWidth(TINY_JPEG, 320);
    const fake = fakeRunner(async (request) => {
      await writeFile(path.join(request.cwd, 'frame-00.jpg'), wrongWidth);
      return okResult({ stderr: showinfo(0) });
    });

    const result = await extractFrames({ directory, videoIndex: 0 }, { run: fake.run });

    expect(result).toEqual({ kind: 'failed', reason: 'media_invalid' });
  });

  it('returns media_process_failed when a listed frame cannot be read', async () => {
    const fake = fakeRunner(async (request) => {
      // readdir lists the name, but readFile fails on a directory.
      await mkdir(path.join(request.cwd, 'frame-00.jpg'));
      return okResult({ stderr: showinfo(0) });
    });
    const result = await extractFrames({ directory, videoIndex: 0 }, { run: fake.run });

    expect(result).toEqual({ kind: 'failed', reason: 'media_process_failed' });
  });
});

class FakeChild extends EventEmitter implements ChildProcessLike {
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn((_signal?: NodeJS.Signals | number) => {
    this.emit('close', null);
    return true;
  });
}

describe('createNodeProcessRunner', () => {
  it('disables stdin, avoids a shell, and kills plus awaits on timeout', async () => {
    const child = new FakeChild();
    const spawnImpl = vi.fn<SpawnProcess>(() => child);
    const run = createNodeProcessRunner(spawnImpl);

    vi.useFakeTimers();
    try {
      const promise = run({
        command: 'ffmpeg',
        args: ['-i', 'source.video'],
        cwd: '/tmp',
        timeoutMs: 500,
      });

      await vi.advanceTimersByTimeAsync(500);
      const result = await promise;

      expect(result.timedOut).toBe(true);
      expect(result.code).toBeNull();
      expect(child.kill).toHaveBeenCalledWith('SIGKILL');
      expect(spawnImpl).toHaveBeenCalledTimes(1);
      expect(spawnImpl).toHaveBeenCalledWith(
        'ffmpeg',
        ['-i', 'source.video'],
        expect.objectContaining({
          cwd: '/tmp',
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('collects bounded stdout and stderr and resolves on close', async () => {
    const child = new FakeChild();
    const run = createNodeProcessRunner(() => child);

    const promise = run({
      command: 'ffprobe',
      args: [],
      cwd: '/tmp',
      timeoutMs: 1_000,
    });

    child.stdout.write('probe output');
    child.stderr.write('probe diagnostics');
    child.emit('close', 0);

    const result = await promise;
    expect(result).toEqual({
      code: 0,
      timedOut: false,
      stdout: 'probe output',
      stderr: 'probe diagnostics',
    });
  });
});

const ffmpegAvailable =
  spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0 &&
  spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;

const AV_ARGS = [
  '-f',
  'lavfi',
  '-i',
  'color=c=blue:s=320x240:d=2:r=10',
  '-f',
  'lavfi',
  '-i',
  'sine=frequency=440:duration=2',
  '-c:v',
  'mpeg4',
  '-q:v',
  '5',
  '-pix_fmt',
  'yuv420p',
  '-c:a',
  'aac',
  '-shortest',
];

const VIDEO_ONLY_ARGS = [
  '-f',
  'lavfi',
  '-i',
  'color=c=red:s=320x240:d=1:r=10',
  '-c:v',
  'mpeg4',
  '-q:v',
  '5',
  '-pix_fmt',
  'yuv420p',
  '-an',
];

const STATIC_ARGS = [
  '-f',
  'lavfi',
  '-i',
  'color=c=black:s=320x240:d=2:r=10',
  '-c:v',
  'mpeg4',
  '-q:v',
  '5',
  '-pix_fmt',
  'yuv420p',
  '-an',
];

const MULTI_SCENE_ARGS = [
  '-f',
  'lavfi',
  '-i',
  'color=c=black:s=320x240:d=1:r=10',
  '-f',
  'lavfi',
  '-i',
  'color=c=white:s=320x240:d=1:r=10',
  '-f',
  'lavfi',
  '-i',
  'color=c=red:s=320x240:d=1:r=10',
  '-filter_complex',
  '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]',
  '-map',
  '[v]',
  '-c:v',
  'mpeg4',
  '-q:v',
  '5',
  '-pix_fmt',
  'yuv420p',
  '-an',
];

describe.skipIf(!ffmpegAvailable)('real ffmpeg pipeline', () => {
  let mediaRoot: string;
  let avDir: string;
  let videoOnlyDir: string;
  let staticDir: string;
  let multiDir: string;

  async function makeSource(name: string, args: readonly string[]): Promise<string> {
    const target = path.join(mediaRoot, name);
    await mkdir(target, { mode: 0o700 });
    await execFileAsync('ffmpeg', [
      '-nostdin',
      '-v',
      'error',
      '-y',
      ...args,
      '-f',
      'mp4',
      path.join(target, 'source.video'),
    ]);
    return target;
  }

  beforeAll(async () => {
    mediaRoot = await mkdtemp(path.join(os.tmpdir(), 'magpie-media-real-'));
    avDir = await makeSource('av', AV_ARGS);
    videoOnlyDir = await makeSource('video-only', VIDEO_ONLY_ARGS);
    staticDir = await makeSource('static', STATIC_ARGS);
    multiDir = await makeSource('multi', MULTI_SCENE_ARGS);
  }, 30_000);

  afterAll(async () => {
    await rm(mediaRoot, { recursive: true, force: true });
  });

  it('detects audio, extracts a parseable WAV, and validates 480-wide frames', async () => {
    const probe = await probeMedia({ directory: avDir });
    expect(probe.kind).toBe('ok');
    if (probe.kind !== 'ok') return;
    expect(probe.hasAudio).toBe(true);
    expect(probe.videoIndex).toBe(0);
    expect(probe.durationSeconds).toBeGreaterThan(1.5);
    expect(probe.durationSeconds).toBeLessThanOrEqual(3);

    const audio = await extractAudio({ directory: avDir });
    expect(audio.kind).toBe('ok');
    if (audio.kind !== 'ok') return;
    const wav = await readFile(audio.path);
    expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
    expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
    const dataIndex = wav.indexOf(Buffer.from('data'));
    expect(dataIndex).toBeGreaterThan(0);
    expect(wav.readUInt32LE(dataIndex + 4)).toBeGreaterThan(0);

    const frames = await extractFrames({ directory: avDir });
    expect(frames.kind).toBe('ok');
    if (frames.kind !== 'ok') return;
    expect(frames.frames.length).toBeGreaterThanOrEqual(1);
    expect(frames.frames.length).toBeLessThanOrEqual(5);
    for (const frame of frames.frames) {
      const jpeg = await readFile(frame.path);
      expect(jpeg.length).toBeLessThanOrEqual(1024 * 1024);
      expect(jpegWidth(jpeg)).toBe(480);
      expect(frame.timestampSeconds).toBeGreaterThanOrEqual(0);
    }
  }, 30_000);

  it('reports video-only media with no audio track', async () => {
    const probe = await probeMedia({ directory: videoOnlyDir });
    expect(probe.kind).toBe('ok');
    if (probe.kind !== 'ok') return;
    expect(probe.hasAudio).toBe(false);

    const audio = await extractAudio({ directory: videoOnlyDir });
    expect(audio).toEqual({ kind: 'failed', reason: 'media_invalid' });
  }, 30_000);

  it('falls back to one frame for a static scene', async () => {
    const frames = await extractFrames({ directory: staticDir });
    expect(frames.kind).toBe('ok');
    if (frames.kind !== 'ok') return;
    expect(frames.frames).toHaveLength(1);
    expect(frames.frames[0]?.index).toBe(0);
    expect(frames.frames[0]?.timestampSeconds).toBe(0);
    const jpeg = await readFile(frames.frames[0].path);
    expect(jpegWidth(jpeg)).toBe(480);
  }, 30_000);

  it('selects distinct scene frames with monotonic one-to-one timestamps', async () => {
    const frames = await extractFrames({ directory: multiDir });
    expect(frames.kind).toBe('ok');
    if (frames.kind !== 'ok') return;
    expect(frames.frames.length).toBeGreaterThanOrEqual(1);
    expect(frames.frames.length).toBeLessThanOrEqual(5);

    const timestamps = frames.frames.map((frame) => frame.timestampSeconds);
    expect(timestamps).toEqual([...timestamps].sort((left, right) => left - right));
    expect(new Set(frames.frames.map((frame) => frame.index)).size).toBe(frames.frames.length);

    for (const frame of frames.frames) {
      const jpeg = await readFile(frame.path);
      expect(jpegWidth(jpeg)).toBe(480);
    }
  }, 30_000);

  it('leaves no attempt directory after cleanup', async () => {
    const target = path.join(mediaRoot, 'cleanup');
    await mkdir(target, { mode: 0o700 });
    await writeFile(path.join(target, 'source.video'), 'partial');

    await cleanupInstagramAttempt(target);

    expect(await isMissing(target)).toBe(true);
  });
});
