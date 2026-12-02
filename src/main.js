import { processVideo, getFFmpeg, terminate, onLog } from './engine.js';

const $ = (id) => document.getElementById(id);
const AUDIO_RE = /\.(mp3|m4a|aac|wav|ogg|oga|flac|opus|wma)$/i;

const state = {
  videos: [], // { id, file, status, progress, note, el }
  music: [],
  outDir: null,
  running: false,
  stop: false,
  lastMusic: null,
};
let nextId = 1;

/** Cấu hình cố định: người dùng không chỉnh được. */
const SETTINGS = {
  // Vượt trùng lặp: mỗi video bốc ngẫu nhiên trong các khoảng này
  zoom: [3, 8], // %
  speed: [1.02, 1.06],
  eq: { bri: [-0.03, 0.04], con: [0.97, 1.06], sat: [1.0, 1.15] },
  bitrate: [3500, 6000], // kbps
  stripMeta: true,
  // Âm thanh: thay hoàn toàn bằng nhạc
  musicMode: 'replace',
  musicVol: 100,
  origVol: 0,
  // Xuất: giữ kích thước gốc
  outSize: 'orig',
  fitMode: 'fill',
  fps: 30,
  preset: 'veryfast',
  maxDur: 0,
};
const OUTPUT_SUFFIX = '_edit';

/* ---------------- Danh sách video ---------------- */
const fmtSize = (b) => (b > 1e9 ? `${(b / 1e9).toFixed(2)} GB` : `${(b / 1e6).toFixed(1)} MB`);
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const STATUS_TEXT = { pending: 'Chờ', processing: 'Đang xử lý', done: 'Xong', error: 'Lỗi' };

function addVideos(files) {
  for (const file of files) {
    if (!file.type.startsWith('video/') && !/\.(mp4|mov|m4v|webm|mkv|avi|3gp)$/i.test(file.name)) continue;
    const v = { id: nextId++, file, status: 'pending', progress: 0, note: fmtSize(file.size) };
    v.el = document.createElement('li');
    v.el.innerHTML = `
      <span class="name"></span>
      <span class="badge"></span>
      <button class="icon-btn" title="Bỏ video này">✕</button>
      <div class="bar"><div></div></div>
      <span class="meta"></span>`;
    v.el.querySelector('.name').textContent = file.name;
    v.el.querySelector('.name').title = file.name;
    v.el.querySelector('.icon-btn').onclick = () => removeVideo(v);
    state.videos.push(v);
    $('videoList').appendChild(v.el);
    renderVideo(v);
  }
  renderCount();
}

function removeVideo(v) {
  if (v.status === 'processing') return;
  state.videos = state.videos.filter((x) => x !== v);
  v.el.remove();
  renderCount();
}

function renderVideo(v) {
  v.el.className = v.status;
  v.el.querySelector('.badge').textContent =
    v.status === 'processing' && v.progress > 0 ? `${Math.round(v.progress * 100)}%` : STATUS_TEXT[v.status];
  v.el.querySelector('.bar div').style.width = `${v.status === 'done' ? 100 : v.progress * 100}%`;
  v.el.querySelector('.meta').textContent = v.note;
  v.el.querySelector('.icon-btn').disabled = v.status === 'processing';
}

function renderCount() {
  const done = state.videos.filter((v) => v.status === 'done').length;
  $('videoCount').textContent = `${state.videos.length} video${done ? ` · ${done} đã xong` : ''}`;
}

/* ---------------- Nhạc ---------------- */
function setMusic(files) {
  state.music = [...files].filter((f) => AUDIO_RE.test(f.name) || f.type.startsWith('audio/'));
  $('musicInfo').textContent = state.music.length
    ? `Đã có ${state.music.length} bài nhạc. Mỗi video sẽ được ghép một bài ngẫu nhiên.`
    : 'Không tìm thấy file nhạc (mp3, m4a, wav, ogg, flac…) trong thư mục.';
}

function pickMusic() {
  const list = state.music;
  if (!list.length) return null;
  let m;
  do {
    m = list[Math.floor(Math.random() * list.length)];
  } while (list.length > 1 && m === state.lastMusic);
  state.lastMusic = m;
  return m;
}

/* ---------------- Lưu file ---------------- */
async function pickOutDir() {
  try {
    state.outDir = await window.showDirectoryPicker({ mode: 'readwrite' });
    $('outDirInfo').textContent = `Lưu vào: ${state.outDir.name}/`;
  } catch { /* người dùng huỷ */ }
}

async function saveOutput(name, data) {
  if (state.outDir) {
    const fh = await state.outDir.getFileHandle(name, { create: true });
    const w = await fh.createWritable();
    await w.write(data);
    await w.close();
    return;
  }
  const url = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function outputName(file) {
  const base = file.name.replace(/\.[^.]+$/, '');
  return `${base}${OUTPUT_SUFFIX}.mp4`;
}

/* ---------------- Chạy hàng loạt ---------------- */
function setStatus(text) {
  $('status').textContent = text;
}
function setRunning(on) {
  state.running = on;
  $('startBtn').disabled = on;
  $('stopBtn').disabled = !on;
}
function updateOverall(queue, i, cur = 0) {
  $('overallBar').style.width = `${queue.length ? ((i + cur) / queue.length) * 100 : 0}%`;
}

function describe(p) {
  return p.music ? `🎵 ${p.music}` : '';
}

async function start() {
  const queue = state.videos.filter((v) => v.status === 'pending' || v.status === 'error');
  if (!queue.length) {
    setStatus(state.videos.length ? 'Tất cả video đã xong. Thêm video mới để tiếp tục.' : 'Hãy chọn video trước.');
    return;
  }
  if (!state.music.length) {
    setStatus('Hãy chọn thư mục nhạc trước.');
    return;
  }
  const settings = SETTINGS;
  setRunning(true);
  state.stop = false;

  try {
    setStatus('Đang tải FFmpeg (~30MB, chỉ lần đầu)…');
    await getFFmpeg();
  } catch (e) {
    setStatus(`Không tải được FFmpeg: ${e.message}`);
    setRunning(false);
    return;
  }

  let ok = 0;
  let fail = 0;
  for (let i = 0; i < queue.length; i++) {
    if (state.stop) break;
    const v = queue[i];
    const t0 = performance.now();
    v.status = 'processing';
    v.progress = 0;
    v.note = 'Đang chuẩn bị…';
    renderVideo(v);
    setStatus(`Đang xử lý ${i + 1}/${queue.length}: ${v.file.name}`);
    updateOverall(queue, i);

    try {
      const { data, params } = await processVideo(v.file, pickMusic(), settings, {
        onStage: (txt) => { v.note = txt; renderVideo(v); },
        onProgress: (p) => {
          v.progress = p;
          const elapsed = (performance.now() - t0) / 1000;
          const eta = p > 0.02 ? (elapsed / p) * (1 - p) : 0;
          v.note = `Đang edit… ${eta ? `còn khoảng ${fmtTime(eta)}` : ''}`;
          renderVideo(v);
          updateOverall(queue, i, p);
        },
      });
      const name = outputName(v.file);
      await saveOutput(name, data);
      v.status = 'done';
      v.note = [`→ ${name} (${fmtSize(data.byteLength)}, ${fmtTime((performance.now() - t0) / 1000)})`, describe(params)]
        .filter(Boolean)
        .join(' · ');
      ok++;
    } catch (e) {
      if (state.stop) {
        v.status = 'pending';
        v.progress = 0;
        v.note = 'Đã dừng';
      } else {
        v.status = 'error';
        v.note = `Lỗi: ${e?.message || e}`;
        fail++;
        console.error(e);
      }
    }
    renderVideo(v);
    renderCount();
  }

  updateOverall(queue, state.stop ? 0 : queue.length);
  setStatus(
    state.stop
      ? `Đã dừng. Xong ${ok} video.`
      : `Hoàn tất: ${ok} video thành công${fail ? `, ${fail} lỗi` : ''}.`,
  );
  setRunning(false);
}

function stop() {
  state.stop = true;
  terminate();
  setStatus('Đang dừng…');
}

/* ---------------- Log ---------------- */
const logBuf = [];
let logTimer = null;
onLog((m) => {
  logBuf.push(m);
  if (logBuf.length > 300) logBuf.splice(0, logBuf.length - 300);
  if (!logTimer) {
    logTimer = setTimeout(() => {
      logTimer = null;
      const el = $('log');
      el.textContent = logBuf.join('\n');
      el.scrollTop = el.scrollHeight;
    }, 300);
  }
});

/* ---------------- Gắn sự kiện ---------------- */
$('videoInput').addEventListener('change', (e) => {
  addVideos(e.target.files);
  e.target.value = '';
});
const drop = $('dropZone');
drop.addEventListener('dragover', (e) => { e.preventDefault(); drop.classList.add('over'); });
drop.addEventListener('dragleave', () => drop.classList.remove('over'));
drop.addEventListener('drop', (e) => {
  e.preventDefault();
  drop.classList.remove('over');
  addVideos(e.dataTransfer.files);
});

$('musicDirInput').addEventListener('change', (e) => setMusic(e.target.files));

if ('showDirectoryPicker' in window) {
  $('pickOutDir').addEventListener('click', pickOutDir);
} else {
  $('pickOutDir').disabled = true;
  $('outDirInfo').textContent = 'Trình duyệt này không hỗ trợ chọn thư mục: video sẽ được tải về Downloads.';
}

$('clearDone').addEventListener('click', () => {
  state.videos.filter((v) => v.status === 'done').forEach(removeVideo);
});
$('clearAll').addEventListener('click', () => {
  if (state.running) return;
  [...state.videos].forEach(removeVideo);
});
$('startBtn').addEventListener('click', start);
$('stopBtn').addEventListener('click', stop);

window.addEventListener('beforeunload', (e) => {
  if (state.running) e.preventDefault();
});
