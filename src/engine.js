import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile, toBlobURL } from '@ffmpeg/util';
import coreURL from '@ffmpeg/core?url';
import wasmURL from '@ffmpeg/core/wasm?url';

let ffmpeg = null;
let loading = null;
let lineListener = null;
const logSubscribers = new Set();

export function onLog(fn) {
  logSubscribers.add(fn);
}

/** Tải FFmpeg (chỉ tải một lần, các lần sau dùng lại). */
export async function getFFmpeg() {
  if (ffmpeg?.loaded) return ffmpeg;
  if (loading) return loading;
  loading = (async () => {
    const ff = new FFmpeg();
    ff.on('log', ({ message }) => {
      lineListener?.(message);
      logSubscribers.forEach((fn) => fn(message));
    });
    await ff.load({
      coreURL: await toBlobURL(coreURL, 'text/javascript'),
      wasmURL: await toBlobURL(wasmURL, 'application/wasm'),
    });
    ffmpeg = ff;
    return ff;
  })();
  try {
    return await loading;
  } finally {
    loading = null;
  }
}

/** Dừng ngay lệnh đang chạy. Lần sau getFFmpeg() sẽ tải lại. */
export function terminate() {
  if (ffmpeg) {
    try { ffmpeg.terminate(); } catch { /* ignore */ }
  }
  ffmpeg = null;
  lineListener = null;
}

async function safeDelete(ff, name) {
  try { await ff.deleteFile(name); } catch { /* ignore */ }
}

/** Chạy ffmpeg và gom log của lệnh đó. */
async function run(ff, args, onLine) {
  const lines = [];
  lineListener = (m) => {
    lines.push(m);
    if (lines.length > 400) lines.shift();
    onLine?.(m);
  };
  try {
    const code = await ff.exec(args);
    return { code, lines };
  } finally {
    lineListener = null;
  }
}

/** Đọc thông tin file: thời lượng, kích thước, có âm thanh không. */
async function probe(ff, name) {
  const { lines } = await run(ff, ['-hide_banner', '-i', name]);
  const txt = lines.join('\n');
  const d = txt.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  const duration = d ? +d[1] * 3600 + +d[2] * 60 + parseFloat(d[3]) : 0;

  let width = 0;
  let height = 0;
  const videoLine = lines.find((l) => /Stream #\d+:\d+.*: Video:/.test(l));
  if (videoLine) {
    const m = videoLine.match(/, (\d{2,5})x(\d{2,5})/);
    if (m) { width = +m[1]; height = +m[2]; }
  }
  const rot = txt.match(/rotation of (-?[\d.]+)/) || txt.match(/rotate\s*:\s*(-?\d+)/);
  if (rot && Math.abs(Math.round(parseFloat(rot[1]))) % 180 === 90) {
    [width, height] = [height, width];
  }
  const hasAudio = lines.some((l) => /Stream #\d+:\d+.*: Audio:/.test(l));
  return { duration, width, height, hasAudio, hasVideo: !!videoLine };
}

const rand = (a, b) => a + Math.random() * (b - a);
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const fx = (n, d = 4) => Number(n).toFixed(d);
const extOf = (name) => (name.match(/\.([a-z0-9]{1,5})$/i)?.[1] || 'bin').toLowerCase();

/** Bốc thông số ngẫu nhiên cho một video theo cài đặt. */
function pickParams(s) {
  const r = (pair) => rand(Math.min(...pair), Math.max(...pair));
  return {
    zoom: s.zoom ? r(s.zoom) / 100 : 0,
    speed: s.speed ? r(s.speed) : 1,
    eq: s.eq ? { b: r(s.eq.bri), c: r(s.eq.con), s: r(s.eq.sat) } : null,
    bitrate: s.bitrate ? Math.round(r(s.bitrate) / 50) * 50 : 0,
  };
}

function buildVideoFilter(p, s, info) {
  let W, H;
  if (s.outSize === '1080') { W = 1080; H = 1920; }
  else if (s.outSize === '720') { W = 720; H = 1280; }
  else { W = even(info.width || 720); H = even(info.height || 1280); }

  const pre = [];
  if (p.speed !== 1) pre.push(`setpts=PTS/${fx(p.speed)}`);
  if (p.zoom > 0) {
    const k = fx(1 - p.zoom);
    pre.push(`crop=trunc(iw*${k}/2)*2:trunc(ih*${k}/2)*2`);
  }
  if (p.eq) pre.push(`eq=brightness=${fx(p.eq.b, 3)}:contrast=${fx(p.eq.c, 3)}:saturation=${fx(p.eq.s, 3)}`);
  const head = `[0:v]${pre.length ? pre.join(',') + ',' : ''}`;
  const tail = `setsar=1,fps=${s.fps},format=yuv420p[v]`;

  const fit = s.outSize === 'orig' ? 'fill' : s.fitMode;
  if (fit === 'fill') {
    return `${head}scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},${tail}`;
  }
  if (fit === 'fit') {
    return `${head}scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,${tail}`;
  }
  // Nền mờ: thu nhỏ -> làm mờ -> phóng to (nhanh hơn nhiều so với làm mờ ở độ phân giải gốc)
  const w8 = even(W / 8);
  const h8 = even(H / 8);
  return (
    `${head}split=2[bgsrc][fgsrc];` +
    `[bgsrc]scale=${w8}:${h8}:force_original_aspect_ratio=increase,crop=${w8}:${h8},boxblur=6:2,scale=${W}:${H}[bg];` +
    `[fgsrc]scale=${W}:${H}:force_original_aspect_ratio=decrease[fg];` +
    `[bg][fg]overlay=(W-w)/2:(H-h)/2,${tail}`
  );
}

/**
 * Edit một video. Trả về { data: Uint8Array, params, info }.
 * onProgress(0..1) được gọi trong lúc mã hoá.
 */
export async function processVideo(file, music, s, { onProgress, onStage } = {}) {
  const ff = await getFFmpeg();
  const inName = `in.${extOf(file.name)}`;
  const musicName = music ? `music.${extOf(music.name)}` : null;
  const outName = 'out.mp4';

  try {
    onStage?.('Đang đọc video…');
    await ff.writeFile(inName, await fetchFile(file));
    const info = await probe(ff, inName);
    if (!info.hasVideo || !info.duration) throw new Error('Không đọc được video (định dạng không hỗ trợ?)');

    const p = pickParams(s);
    let outDur = info.duration / p.speed;
    if (s.maxDur > 0) outDur = Math.min(outDur, s.maxDur);

    const args = ['-hide_banner', '-i', inName];

    // ----- Âm thanh -----
    let useMusic = !!music && s.musicMode !== 'keep';
    let audioFilter = null;
    const fadeOutStart = Math.max(0, outDur - 1.5);
    const fades = `afade=t=in:st=0:d=0.4,afade=t=out:st=${fx(fadeOutStart, 2)}:d=1.5`;
    const tempo = p.speed !== 1 ? `atempo=${fx(p.speed)},` : '';

    if (useMusic) {
      onStage?.('Đang đọc nhạc…');
      await ff.writeFile(musicName, await fetchFile(music));
      const mInfo = await probe(ff, musicName);
      if (!mInfo.duration) {
        useMusic = false;
      } else if (mInfo.duration > outDur + 1) {
        // Nhạc dài hơn video: bắt đầu ở vị trí ngẫu nhiên
        p.musicStart = rand(0, Math.min(mInfo.duration - outDur - 0.5, mInfo.duration * 0.6));
        args.push('-ss', fx(p.musicStart, 2), '-i', musicName);
      } else {
        // Nhạc ngắn hơn video: lặp lại
        p.musicStart = 0;
        args.push('-stream_loop', '-1', '-i', musicName);
      }
    }

    if (useMusic) {
      p.music = music.name;
      const mv = fx(s.musicVol / 100, 2);
      const musicChain = `[1:a]asetpts=PTS-STARTPTS,volume=${mv}`;
      if (s.musicMode === 'mix' && info.hasAudio) {
        const ov = fx(s.origVol / 100, 2);
        audioFilter =
          `[0:a]${tempo}volume=${ov}[oa];${musicChain}[ma];` +
          `[oa][ma]amix=inputs=2:duration=longest:dropout_transition=0,volume=2,${fades},aresample=44100[a]`;
      } else {
        audioFilter = `${musicChain},${fades},aresample=44100[a]`;
      }
    } else if (info.hasAudio) {
      audioFilter = `[0:a]${tempo}aresample=44100[a]`;
    }

    const filter = [buildVideoFilter(p, s, info), audioFilter].filter(Boolean).join(';');
    args.push('-filter_complex', filter, '-map', '[v]');
    if (audioFilter) args.push('-map', '[a]', '-c:a', 'aac', '-b:a', '128k', '-ac', '2');

    args.push('-c:v', 'libx264', '-preset', s.preset, '-profile:v', 'high', '-g', String(s.fps * 2));
    if (p.bitrate) {
      args.push('-b:v', `${p.bitrate}k`, '-maxrate', `${Math.round(p.bitrate * 1.5)}k`, '-bufsize', `${p.bitrate * 2}k`);
    } else {
      args.push('-crf', '23');
    }
    if (s.stripMeta) {
      args.push(
        '-map_metadata', '-1', '-map_chapters', '-1',
        '-fflags', '+bitexact', '-flags:v', '+bitexact', '-flags:a', '+bitexact',
      );
    }
    args.push('-t', fx(outDur, 3), '-movflags', '+faststart', '-y', outName);

    onStage?.('Đang edit…');
    const { code, lines } = await run(ff, args, (m) => {
      const t = m.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (t) {
        const sec = +t[1] * 3600 + +t[2] * 60 + parseFloat(t[3]);
        onProgress?.(Math.min(1, sec / outDur));
      }
    });
    if (code !== 0) {
      const errLine = [...lines].reverse().find((l) => /error|invalid|failed/i.test(l));
      throw new Error(errLine || `FFmpeg lỗi (mã ${code})`);
    }

    const data = await ff.readFile(outName);
    p.outDur = outDur;
    return { data, params: p, info };
  } finally {
    await safeDelete(ff, inName);
    if (musicName) await safeDelete(ff, musicName);
    await safeDelete(ff, outName);
  }
}
