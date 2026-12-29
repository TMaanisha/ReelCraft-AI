import { NextRequest, NextResponse } from 'next/server';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegPath from 'ffmpeg-static';
// @ts-ignore
import ffprobeStatic from 'ffprobe-static';
import fs from 'fs';
import path from 'path';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';

if (ffmpegPath) ffmpeg.setFfmpegPath(ffmpegPath);
if (ffprobeStatic?.path) ffmpeg.setFfprobePath(ffprobeStatic.path);

const TMP = '/tmp/story-to-video';

function ensureTmp(dir: string) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

async function downloadClip(url: string, dest: string): Promise<void> {
  if (url.startsWith('data:')) {
    const base64Str = url.split(',')[1];
    fs.writeFileSync(dest, Buffer.from(base64Str, 'base64'));
    return;
  }
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) throw new Error(`Download failed ${res.status}: ${url.slice(0, 80)}`);
  const fileStream = fs.createWriteStream(dest);
  // @ts-ignore
  await pipeline(Readable.fromWeb(res.body), fileStream);
}

function getClipDuration(filepath: string): Promise<number> {
  return new Promise((resolve) => {
    ffmpeg.ffprobe(filepath, (err: any, meta: any) => {
      if (err) resolve(5);
      else resolve(meta?.format?.duration || 5);
    });
  });
}

function reencodeClip(input: string, output: string, targetDuration: number): Promise<void> {
  return new Promise((resolve, reject) => {
    ffmpeg(input)
      .inputOptions(['-stream_loop -1'])
      .input('anullsrc')
      .inputFormat('lavfi')
      .videoCodec('libx264')
      .audioCodec('aac')
      .outputOptions([
        `-t ${targetDuration.toFixed(2)}`,
        '-r 24',
        '-vf scale=1344:768:force_original_aspect_ratio=decrease,pad=1344:768:(ow-iw)/2:(oh-ih)/2',
        '-pix_fmt yuv420p',
        '-crf 22',
        '-preset fast',
        '-movflags +faststart',
      ])
      .output(output)
      .on('end', () => resolve())
      .on('error', (e: Error) => reject(new Error(`Reencode error: ${e.message}`)))
      .run();
  });
}

function mergeVideoOnly(clips: string[], output: string, transition = 0.6): Promise<{ finalPath: string }> {
  return new Promise(async (resolve, reject) => {
    if (clips.length === 0) return reject(new Error('No clips to merge'));

    if (clips.length === 1) {
      fs.copyFileSync(clips[0], output);
      return resolve({ finalPath: output });
    }

    const durations: number[] = [];
    for (const c of clips) durations.push(await getClipDuration(c));

    let filterComplex = '';
    let vLabel = '[0:v]';
    let offset = 0;

    for (let i = 1; i < clips.length; i++) {
      offset += Math.max(1, durations[i - 1] - transition);
      const isLast = i === clips.length - 1;
      const vOut = isLast ? '[vfinal]' : `[v${i}]`;
      filterComplex += `${vLabel}[${i}:v]xfade=transition=fade:duration=${transition}:offset=${offset.toFixed(3)}${vOut};`;
      vLabel = vOut;
    }
    filterComplex = filterComplex.replace(/;$/, '');

    let cmd = ffmpeg();
    clips.forEach(c => cmd.input(c));

    cmd
      .complexFilter(filterComplex)
      .outputOptions(['-map [vfinal]', '-c:v libx264', '-crf 20', '-preset fast', '-pix_fmt yuv420p', '-movflags +faststart'])
      .output(output)
      .on('end', () => resolve({ finalPath: output }))
      .on('error', (e: Error) => reject(new Error(`FFmpeg merge error: ${e.message}`)))
      .run();
  });
}

// Builds ONE single sequential narration track with a 0.6s pause between scenes — 100% impossible to overlap!
function buildSequentialNarration(ttsFiles: string[], outputWav: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ttsFiles.length === 0) return reject(new Error('No TTS files'));

    let cmd = ffmpeg();
    ttsFiles.forEach(f => cmd.input(f));

    // Normalize every TTS clip to 44100Hz stereo and pad 0.6s silence at the end, then concat strictly in order
    let filter = '';
    let concatInputs = '';
    ttsFiles.forEach((_, idx) => {
      filter += `[${idx}:a]aresample=44100,aformat=channel_layouts=stereo,apad=pad_dur=0.6[v${idx}];`;
      concatInputs += `[v${idx}]`;
    });
    filter += `${concatInputs}concat=n=${ttsFiles.length}:v=0:a=1[narration]`;

    cmd
      .complexFilter(filter)
      .outputOptions(['-map [narration]', '-c:a pcm_s16le'])
      .output(outputWav)
      .on('end', () => resolve())
      .on('error', (e: Error) => reject(new Error(`Narration concat error: ${e.message}`)))
      .run();
  });
}

function mixFinalAudio(videoPath: string, narrationPath: string | null, bgmPath: string | null, outputPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!narrationPath && !bgmPath) {
      fs.copyFileSync(videoPath, outputPath);
      return resolve();
    }

    let cmd = ffmpeg(videoPath);
    let filter = '';

    if (narrationPath && bgmPath) {
      cmd.input(narrationPath);
      cmd.input(bgmPath).inputOptions(['-stream_loop -1']);
      filter = `[1:a]volume=1.15[voice];[2:a]volume=0.07,aresample=44100,aformat=channel_layouts=stereo[bgm];[voice][bgm]amix=inputs=2:duration=first:normalize=0[aout]`;
    } else if (narrationPath) {
      cmd.input(narrationPath);
      filter = `[1:a]volume=1.15[aout]`;
    } else if (bgmPath) {
      cmd.input(bgmPath).inputOptions(['-stream_loop -1']);
      filter = `[1:a]volume=0.12[aout]`;
    }

    cmd
      .complexFilter(filter)
      .outputOptions([
        '-map 0:v',
        '-map [aout]',
        '-c:v copy',
        '-c:a aac',
        '-b:a 192k',
        '-shortest',
        '-movflags +faststart',
      ])
      .output(outputPath)
      .on('end', () => resolve())
      .on('error', (e: Error) => reject(new Error(`Final mix error: ${e.message}`)))
      .run();
  });
}

export async function POST(req: NextRequest) {
  const sessionId = Date.now().toString();
  const rawDir = path.join(TMP, sessionId, 'raw');
  const encDir = path.join(TMP, sessionId, 'enc');
  const audioDir = path.join(TMP, sessionId, 'audio');
  ensureTmp(rawDir); ensureTmp(encDir); ensureTmp(audioDir);

  try {
    const { videos, audio = [] } = await req.json();
    const successful = videos.filter((v: any) => v.status === 'success' && v.video_url);

    if (successful.length === 0) {
      return NextResponse.json({ success: false, error: 'No successful video clips to merge' }, { status: 400 });
    }

    // 1. Download all audio tracks
    let bgmPath: string | null = null;
    const ttsByScene = new Map<number, { path: string; duration: number }>();

    for (let i = 0; i < audio.length; i++) {
      const a = audio[i];
      if (a.status === 'success' && a.audio_url) {
        const dest = path.join(audioDir, `audio_${i}.wav`);
        try {
          await downloadClip(a.audio_url, dest);
          const dur = await getClipDuration(dest);
          if (a.type === 'music' && !bgmPath) {
            bgmPath = dest;
          } else if (a.type === 'tts' && typeof a.scene_number !== 'undefined') {
            ttsByScene.set(a.scene_number, { path: dest, duration: dur });
          }
        } catch (downloadErr: any) {
          console.error(`[Audio Warning] Skipping track ${i}:`, downloadErr.message);
        }
      }
    }

    // 2. Re-encode each scene video to match its exact TTS duration + 0.6s pause (so video & voice stay in sync!)
    const encPaths: string[] = [];
    const orderedTtsFiles: string[] = [];

    for (let i = 0; i < successful.length; i++) {
      const sceneNum = successful[i].scene_number;
      const rawDest = path.join(rawDir, `clip_${i}.mp4`);
      const encDest = path.join(encDir, `clip_${i}_enc.mp4`);
      await downloadClip(successful[i].video_url, rawDest);

      const tts = ttsByScene.get(sceneNum);
      if (tts) orderedTtsFiles.push(tts.path);

      // Account for 0.6s xfade overlap so scene transitions line up with each voice clip
      const targetDur = Math.max(4.5, (tts?.duration || 4.0) + 1.2);
      await reencodeClip(rawDest, encDest, targetDur);
      encPaths.push(encDest);
    }

    // 3. Merge video clips
    const mergedVideoPath = path.join(TMP, sessionId, 'merged_video.mp4');
    await mergeVideoOnly(encPaths, mergedVideoPath, 0.6);

    // 4. Concatenate TTS narration strictly one-after-another (zero overlap!)
    let narrationPath: string | null = null;
    if (orderedTtsFiles.length > 0) {
      narrationPath = path.join(TMP, sessionId, 'narration.wav');
      await buildSequentialNarration(orderedTtsFiles, narrationPath);
    }

    // 5. Mix clean sequential voice + soft background music onto merged video
    const finalPath = path.join(TMP, sessionId, 'final.mp4');
    await mixFinalAudio(mergedVideoPath, narrationPath, bgmPath, finalPath);

    const buffer = fs.readFileSync(finalPath);
    const base64 = buffer.toString('base64');
    try { fs.rmSync(path.join(TMP, sessionId), { recursive: true, force: true }); } catch { }

    return NextResponse.json({
      success: true,
      video_base64: base64,
      mime_type: 'video/mp4',
      clip_count: successful.length,
    });

  } catch (err: any) {
    console.error('[API Error merge-videos]', err.message);
    try { fs.rmSync(path.join(TMP, sessionId), { recursive: true, force: true }); } catch { }
    return NextResponse.json({ success: false, error: err.message }, { status: 500 });
  }
}

