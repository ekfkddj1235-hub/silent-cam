/* 무음캠 — 브라우저 카메라로 소리 없이 사진·영상 촬영 (PWA) */
(() => {
  'use strict';

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.prototype.slice.call((root || document).querySelectorAll(sel));

  const els = {
    preview: $('#preview'),
    frame: $('#frame'),
    stage: $('#stage'),
    flash: $('#flash'),
    recBadge: $('#recBadge'),
    recTime: $('#recTime'),
    camError: $('#camError'),
    camErrorMsg: $('#camErrorMsg'),
    btnRetry: $('#btnRetry'),
    meta: $('#metaInfo'),
    modeBtns: $$('.seg-btn'),
    ratioChips: $$('.chip[data-ratio]'),
    filterChips: $$('.chip[data-filter]'),
    brightness: $('#brightness'),
    btnGallery: $('#btnGallery'),
    lastThumb: $('#lastThumb'),
    thumbEmpty: $('#thumbEmpty'),
    btnShutter: $('#btnShutter'),
    shutterLabel: $('#shutterLabel'),
    btnFlip: $('#btnFlip'),
    btnMic: $('#btnMic'),
    viewer: $('#viewer'),
    viewerName: $('#viewerName'),
    viewerImg: $('#viewerImg'),
    viewerVideo: $('#viewerVideo'),
    viewerStrip: $('#viewerStrip'),
    viewerClose: $('#viewerClose'),
    btnSave: $('#btnSave'),
    btnShare: $('#btnShare'),
    helpSheet: $('#helpSheet'),
    btnHelp: $('#btnHelp'),
    helpClose: $('#helpClose'),
    toast: $('#toast'),
  };

  const RATIO_OUT = {
    '9:16': [1080, 1920],
    '3:4': [1080, 1440],
    '1:1': [1080, 1080],
  };

  // 화면 필터 (미리보기 CSS filter ↔ 캔버스 ctx.filter 동일 문자열)
  const FILTERS = {
    plain: '',
    bright: 'brightness(1.14) contrast(1.03) saturate(1.10)',
    warm: 'sepia(0.20) saturate(1.18) brightness(1.05) hue-rotate(-6deg)',
  };

  const MAX_ITEMS = 24;
  const MAX_RECORD_SEC = 600;

  const state = {
    mode: 'photo',
    ratio: '9:16',
    facing: 'environment',
    filter: 'plain',
    brightness: 0,
    mic: false,
    recording: false,
    stream: null,
    audioStream: null,
    recorder: null,
    recStream: null,
    chunks: [],
    recStart: 0,
    recTimer: null,
    rafId: 0,
    items: [],
    viewerIndex: 0,
    starting: false,
    startingRec: false,
  };

  /* -------------------------------------------------- utils */

  let toastTimer = 0;
  function toast(msg, ms) {
    els.toast.textContent = msg;
    els.toast.classList.add('on');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => els.toast.classList.remove('on'), ms || 2300);
  }

  function pad2(n) { return String(n).padStart(2, '0'); }

  function stamp() {
    const d = new Date();
    return d.getFullYear() + pad2(d.getMonth() + 1) + pad2(d.getDate()) +
      '_' + pad2(d.getHours()) + pad2(d.getMinutes()) + pad2(d.getSeconds());
  }

  function aspectOf(ratio, vw, vh) {
    if (ratio === 'full') return (vw && vh) ? vw / vh : 4 / 3;
    const parts = ratio.split(':');
    return Number(parts[0]) / Number(parts[1]);
  }

  function outputSize() {
    const vw = els.preview.videoWidth || 0;
    const vh = els.preview.videoHeight || 0;
    if (state.ratio === 'full') return { w: vw, h: vh };
    const size = RATIO_OUT[state.ratio];
    return { w: size[0], h: size[1] };
  }

  function cropFor(vw, vh, targetAr) {
    if (!vw || !vh || !targetAr) return { sx: 0, sy: 0, sw: Math.max(1, vw), sh: Math.max(1, vh) };
    if (vw / vh > targetAr) {
      const sw = vh * targetAr;
      return { sx: (vw - sw) / 2, sy: 0, sw: sw, sh: vh };
    }
    const sh = vw / targetAr;
    return { sx: 0, sy: (vh - sh) / 2, sw: vw, sh: sh };
  }

  function filterCss() {
    const base = FILTERS[state.filter] || '';
    if (!state.brightness) return base;
    const mul = 1 + state.brightness / 100;
    return (base ? base + ' ' : '') + 'brightness(' + mul.toFixed(2) + ')';
  }

  function applyFilter() {
    const css = filterCss();
    els.preview.style.filter = css || 'none';
  }

  /* -------------------------------------------------- layout */

  function layout() {
    const rect = els.stage.getBoundingClientRect();
    const vw = els.preview.videoWidth || 0;
    const vh = els.preview.videoHeight || 0;
    const ar = aspectOf(state.ratio, vw, vh);
    const availW = Math.max(140, rect.width - 16);
    const availH = Math.max(140, rect.height - 12);
    let w = Math.min(availW, availH * ar);
    let h = w / ar;
    if (h > availH) { h = availH; w = h * ar; }
    els.frame.style.width = Math.round(w) + 'px';
    els.frame.style.height = Math.round(h) + 'px';
    updateMeta();
  }

  function updateMeta() {
    const size = outputSize();
    const label = state.ratio === 'full' ? '전체' : state.ratio;
    const dims = size.w && size.h ? size.w + '×' + size.h : '—';
    els.meta.textContent = label + ' · ' + dims;
  }

  /* -------------------------------------------------- camera */

  function releaseStream() {
    if (state.stream) {
      state.stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
      state.stream = null;
    }
    els.preview.srcObject = null;
  }

  function releaseAudio() {
    if (state.audioStream) {
      state.audioStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
      state.audioStream = null;
    }
  }

  function showError(msg) {
    els.camErrorMsg.textContent = msg;
    els.camError.hidden = false;
  }

  function hideError() {
    els.camError.hidden = true;
  }

  function handleCamError(err) {
    const name = (err && err.name) || '';
    let msg = '카메라를 열 수 없어요. 잠시 후 다시 시도해 주세요.';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      msg = '카메라 권한이 꺼져 있어요.\n주소창 옆 아이콘 → 권한 → 카메라를 “허용”으로 바꾸고 다시 시도해 주세요.';
    } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
      msg = '사용할 수 있는 카메라를 찾지 못했어요.';
    } else if (name === 'NotReadableError' || name === 'TrackStartError') {
      msg = '다른 앱이 카메라를 쓰고 있어요.\n카메라 앱을 닫고 다시 시도해 주세요.';
    }
    showError(msg);
  }

  async function startCamera() {
    hideError();
    releaseStream();
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      showError('이 브라우저에서는 카메라를 쓸 수 없어요.\nhttps:// 주소인지 확인해 주세요.');
      return false;
    }
    state.starting = true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: state.facing,
          width: { ideal: 1920 },
          height: { ideal: 1080 },
          frameRate: { ideal: 30 },
        },
        audio: false,
      });
      state.stream = stream;
      els.preview.srcObject = stream;
      els.preview.classList.toggle('mirror', state.facing === 'user');
      const myStream = stream;
      stream.getVideoTracks().forEach(t => {
        t.addEventListener('ended', () => {
          if (state.stream === myStream && !state.starting) {
            showError('카메라가 멈췄어요.\n아래 버튼으로 다시 열어 주세요.');
          }
        });
      });
      try { await els.preview.play(); } catch (e) {}
      layout();
      state.starting = false;
      return true;
    } catch (err) {
      state.starting = false;
      handleCamError(err);
      return false;
    }
  }

  async function flipCamera() {
    if (state.recording) { toast('녹화를 멈춘 뒤에 전환할 수 있어요'); return; }
    const before = state.facing;
    const next = before === 'environment' ? 'user' : 'environment';
    state.facing = next;
    const ok = await startCamera();
    if (!ok) {
      state.facing = before;
      toast('이 카메라로는 전환할 수 없어요');
      await startCamera();
    }
  }

  /* -------------------------------------------------- photo */

  function flash() {
    els.flash.classList.remove('on');
    void els.flash.offsetWidth;
    els.flash.classList.add('on');
  }

  function buzz(ms) {
    try { if (navigator.vibrate) navigator.vibrate(ms); } catch (e) {}
  }

  function takePhoto() {
    const vw = els.preview.videoWidth || 0;
    const vh = els.preview.videoHeight || 0;
    if (!vw || !vh) { toast('카메라 준비 중이에요. 잠깐만 기다려 주세요'); return; }

    const size = outputSize();
    const canvas = document.createElement('canvas');
    canvas.width = size.w;
    canvas.height = size.h;
    const ctx = canvas.getContext('2d');
    if (!ctx) { toast('사진을 만들 수 없어요'); return; }

    const crop = cropFor(vw, vh, size.w / size.h);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, size.w, size.h);
    const css = filterCss();
    if (css) ctx.filter = css;

    ctx.save();
    if (state.facing === 'user') {
      ctx.translate(size.w, 0);
      ctx.scale(-1, 1);
    }
    try {
      ctx.drawImage(els.preview, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, size.w, size.h);
    } catch (e) {}
    ctx.restore();
    flash();
    buzz(12);

    canvas.toBlob(blob => {
      if (!blob) { toast('사진 저장에 실패했어요'); return; }
      addItem(blob, 'photo', null);
      toast('사진 저장 완료\n휴대폰 다운로드 폴더에 있어요', 2600);
    }, 'image/jpeg', 0.92);
  }

  /* -------------------------------------------------- video */

  function pickMime(hasAudio) {
    if (typeof MediaRecorder === 'undefined') return '';
    // 오디오가 있으면 오디오까지 담을 수 있는 조합을 먼저 고른다(없는 코덱에 오디오 트랙을 넣으면 녹화가 실패한다).
    const withAudio = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9', 'video/webm'];
    const noAudio = ['video/mp4;codecs=avc1.42E01E', 'video/mp4',
      'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    const list = hasAudio ? withAudio : noAudio;
    for (let i = 0; i < list.length; i++) {
      try { if (MediaRecorder.isTypeSupported(list[i])) return list[i]; } catch (e) {}
    }
    return '';
  }

  async function ensureAudio() {
    if (state.audioStream && state.audioStream.getAudioTracks().some(t => t.readyState === 'live')) {
      return state.audioStream;
    }
    try {
      state.audioStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      return state.audioStream;
    } catch (e) {
      state.mic = false;
      syncMicUI();
      toast('마이크를 켤 수 없어요. 브라우저 권한을 확인해 주세요');
      return null;
    }
  }

  function drawFrameTo(ctx, w, h) {
    const vw = els.preview.videoWidth || 0;
    const vh = els.preview.videoHeight || 0;
    ctx.save();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    if (vw && vh) {
      const crop = cropFor(vw, vh, w / h);
      const css = filterCss();
      ctx.filter = css || 'none';
      if (state.facing === 'user') {
        ctx.translate(w, 0);
        ctx.scale(-1, 1);
      }
      try {
        ctx.drawImage(els.preview, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
      } catch (e) {}
    }
    ctx.restore();
  }

  function makePoster(w, h) {
    try {
      const c = document.createElement('canvas');
      const pw = 180;
      const ph = Math.max(1, Math.round(pw * h / w));
      c.width = pw;
      c.height = ph;
      const cx = c.getContext('2d');
      drawFrameTo(cx, pw, ph);
      return c.toDataURL('image/jpeg', 0.6);
    } catch (e) {
      return null;
    }
  }

  async function startRecording() {
    if (state.recording || state.startingRec) return;
    if (typeof MediaRecorder === 'undefined') {
      toast('이 브라우저는 동영상 녹화를 지원하지 않아요');
      return;
    }
    const vw = els.preview.videoWidth || 0;
    const vh = els.preview.videoHeight || 0;
    if (!vw || !vh) { toast('카메라 준비 중이에요. 잠깐만 기다려 주세요'); return; }
    state.startingRec = true;
    setTimeout(() => { state.startingRec = false; }, 8000);

    const size = outputSize();
    const w = size.w;
    const h = size.h;

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) { state.startingRec = false; toast('녹화를 시작할 수 없어요'); return; }

    drawFrameTo(ctx, w, h);
    const poster = makePoster(w, h);

    let stream;
    try {
      stream = canvas.captureStream(30);
    } catch (e) {
      state.startingRec = false;
      toast('이 브라우저는 동영상 녹화를 지원하지 않아요');
      return;
    }

    let audioTrack = null;
    if (state.mic) {
      const audio = await ensureAudio();
      if (audio) {
        audioTrack = audio.getAudioTracks()[0] || null;
        if (audioTrack) {
          try { stream.addTrack(audioTrack); } catch (e) { audioTrack = null; }
        }
      }
    }

    const mime = pickMime(!!audioTrack);
    let recorder;
    try {
      recorder = new MediaRecorder(stream, mime
        ? { mimeType: mime, videoBitsPerSecond: 8000000, audioBitsPerSecond: 128000 }
        : { videoBitsPerSecond: 8000000 });
    } catch (e) {
      try { recorder = new MediaRecorder(stream); }
      catch (e2) { state.startingRec = false; toast('녹화를 시작할 수 없어요'); return; }
    }

    state.chunks = [];
    recorder.ondataavailable = ev => {
      if (ev.data && ev.data.size) state.chunks.push(ev.data);
    };
    recorder.onerror = () => { toast('녹화 중 문제가 생겼어요'); };

    recorder.onstop = () => {
      const type = (recorder.mimeType || mime || 'video/webm');
      const blob = new Blob(state.chunks, { type: type });
      state.chunks = [];
      try { stream.getVideoTracks().forEach(t => t.stop()); } catch (e) {}
      state.recStream = null;
      if (blob.size > 0) {
        addItem(blob, 'video', poster);
        toast('동영상 저장 완료\n휴대폰 다운로드 폴더에 있어요', 2800);
      } else {
        toast('녹화된 영상이 없어요');
      }
    };

    state.recording = true;
    state.startingRec = false;
    state.recorder = recorder;
    state.recStream = stream;

    const loop = () => {
      if (!state.recording) return;
      drawFrameTo(ctx, w, h);
      state.rafId = requestAnimationFrame(loop);
    };
    loop();

    try {
      recorder.start(1000);
    } catch (e) {
      state.recording = false;
      state.startingRec = false;
      cancelAnimationFrame(state.rafId);
      setRecordingUI(false);
      toast('녹화를 시작할 수 없어요');
      return;
    }

    state.recStart = performance.now();
    startTimer();
    setRecordingUI(true);
    buzz(18);
  }

  function stopRecording() {
    if (!state.recording) return;
    state.recording = false;
    cancelAnimationFrame(state.rafId);
    stopTimer();
    setRecordingUI(false);
    try {
      if (state.recorder && state.recorder.state !== 'inactive') state.recorder.stop();
    } catch (e) {}
  }

  function startTimer() {
    stopTimer();
    els.recTime.textContent = '00:00';
    state.recTimer = setInterval(() => {
      const sec = Math.floor((performance.now() - state.recStart) / 1000);
      els.recTime.textContent = pad2(Math.floor(sec / 60)) + ':' + pad2(sec % 60);
      if (sec >= MAX_RECORD_SEC) {
        stopRecording();
        toast('10분까지 녹화돼서 자동으로 저장했어요', 3000);
      }
    }, 200);
  }

  function stopTimer() {
    if (state.recTimer) { clearInterval(state.recTimer); state.recTimer = null; }
  }

  function setRecordingUI(on) {
    document.body.dataset.rec = on ? '1' : '0';
    els.recBadge.hidden = !on;
    els.btnShutter.setAttribute('aria-label', on ? '녹화 정지' : '녹화 시작');
    els.btnFlip.disabled = on;
    els.btnMic.disabled = on;
    els.ratioChips.forEach(b => { b.disabled = on; });
  }

  function syncMicUI() {
    els.btnMic.classList.toggle('on', state.mic);
    els.btnMic.setAttribute('aria-label', state.mic ? '마이크 끄기' : '마이크 켜기');
  }

  async function toggleMic() {
    if (state.recording) { toast('녹화 중에는 마이크를 바꿀 수 없어요'); return; }
    if (!state.mic) {
      const audio = await ensureAudio();
      if (!audio) return;
      state.mic = true;
      toast('마이크 켜짐 · 소리도 같이 녹음돼요');
    } else {
      state.mic = false;
      releaseAudio();
      toast('마이크 꺼짐 · 무음 영상');
    }
    syncMicUI();
  }

  /* -------------------------------------------------- items */

  function addItem(blob, kind, poster) {
    const ext = kind === 'photo' ? 'jpg' : ((blob.type || '').indexOf('mp4') >= 0 ? 'mp4' : 'webm');
    const item = {
      id: 'm' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      blob: blob,
      kind: kind,
      name: '무음캠_' + stamp() + '.' + ext,
      url: URL.createObjectURL(blob),
      poster: poster || null,
    };
    state.items.unshift(item);
    while (state.items.length > MAX_ITEMS) {
      const old = state.items.pop();
      try { URL.revokeObjectURL(old.url); } catch (e) {}
    }
    renderThumb();
    saveItem(item);
  }

  function saveItem(item) {
    if (!item) return;
    try {
      const a = document.createElement('a');
      a.href = item.url;
      a.download = item.name;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      toast('저장에 실패했어요. 썸네일에서 다시 시도해 주세요');
    }
  }

  function renderThumb() {
    const latest = state.items[0];
    if (!latest) {
      els.lastThumb.hidden = true;
      els.lastThumb.removeAttribute('src');
      els.thumbEmpty.hidden = false;
      els.btnGallery.classList.remove('has');
      return;
    }
    const src = latest.poster || (latest.kind === 'photo' ? latest.url : null);
    if (src) {
      els.lastThumb.src = src;
      els.lastThumb.hidden = false;
      els.thumbEmpty.hidden = true;
      els.btnGallery.classList.add('has');
    }
    els.btnGallery.classList.remove('bump');
    void els.btnGallery.offsetWidth;
    els.btnGallery.classList.add('bump');
  }

  /* -------------------------------------------------- viewer */

  function openViewer(index) {
    if (!state.items.length) { toast('아직 찍은 사진이 없어요'); return; }
    els.viewer.hidden = false;
    renderStrip();
    showItem(typeof index === 'number' ? index : 0);
  }

  function closeViewer() {
    els.viewer.hidden = true;
    try { els.viewerVideo.pause(); } catch (e) {}
    els.viewerVideo.removeAttribute('src');
    els.viewerVideo.load();
    els.viewerImg.removeAttribute('src');
  }

  function renderStrip() {
    els.viewerStrip.textContent = '';
    state.items.forEach((item, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'strip-item' + (item.kind === 'video' ? ' video' : '') + (i === state.viewerIndex ? ' on' : '');
      b.setAttribute('aria-label', item.name);
      const img = document.createElement('img');
      img.alt = '';
      img.src = item.poster || item.url;
      b.appendChild(img);
      b.addEventListener('click', () => showItem(i));
      els.viewerStrip.appendChild(b);
    });
  }

  function showItem(i) {
    const item = state.items[i];
    if (!item) return;
    state.viewerIndex = i;
    els.viewerName.textContent = item.name + ' · ' + (item.kind === 'photo' ? '사진' : '영상');
    if (item.kind === 'photo') {
      try { els.viewerVideo.pause(); } catch (e) {}
      els.viewerVideo.hidden = true;
      els.viewerVideo.removeAttribute('src');
      els.viewerImg.hidden = false;
      els.viewerImg.src = item.url;
    } else {
      els.viewerImg.hidden = true;
      els.viewerImg.removeAttribute('src');
      els.viewerVideo.hidden = false;
      els.viewerVideo.src = item.url;
      els.viewerVideo.muted = true;
      try { els.viewerVideo.play().catch(() => {}); } catch (e) {}
    }
    Array.prototype.forEach.call(els.viewerStrip.children, (el, idx) => {
      el.classList.toggle('on', idx === i);
    });
  }

  async function shareCurrent() {
    const item = state.items[state.viewerIndex];
    if (!item) return;
    try {
      const file = new File([item.blob], item.name, { type: item.blob.type || (item.kind === 'photo' ? 'image/jpeg' : 'video/webm') });
      if (navigator.canShare && navigator.canShare({ files: [file] }) && navigator.share) {
        await navigator.share({ files: [file], title: '무음캠' });
        return;
      }
    } catch (e) {
      if (e && e.name === 'AbortError') return;
    }
    saveItem(item);
    toast('공유 대신 다운로드 폴더에 저장했어요');
  }

  /* -------------------------------------------------- mode / ratio / filter */

  function setMode(mode) {
    if (state.recording) { toast('녹화를 멈춘 뒤에 바꿀 수 있어요'); return; }
    state.mode = mode;
    document.body.dataset.mode = mode;
    els.modeBtns.forEach(b => b.classList.toggle('on', b.dataset.mode === mode));
    els.shutterLabel.textContent = mode === 'photo' ? '사진' : '영상';
    els.btnMic.hidden = mode !== 'video';
    els.btnShutter.setAttribute('aria-label', mode === 'photo' ? '사진 찍기' : '녹화 시작');
    if (mode === 'photo' && state.mic) {
      state.mic = false;
      releaseAudio();
      syncMicUI();
    }
  }

  function setRatio(ratio) {
    if (state.recording) { toast('녹화 중에는 비율을 바꿀 수 없어요'); return; }
    state.ratio = ratio;
    els.ratioChips.forEach(b => b.classList.toggle('on', b.dataset.ratio === ratio));
    layout();
  }

  function setFilter(name) {
    state.filter = name;
    els.filterChips.forEach(b => b.classList.toggle('on', b.dataset.filter === name));
    applyFilter();
  }

  /* -------------------------------------------------- init */

  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    const secure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!secure) return;
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {});
    });
  }

  function bind() {
    els.modeBtns.forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
    els.ratioChips.forEach(b => b.addEventListener('click', () => setRatio(b.dataset.ratio)));
    els.filterChips.forEach(b => b.addEventListener('click', () => setFilter(b.dataset.filter)));

    els.brightness.addEventListener('input', () => {
      state.brightness = Number(els.brightness.value) || 0;
      applyFilter();
    });

    els.btnShutter.addEventListener('click', () => {
      if (state.recording) stopRecording();
      else if (state.mode === 'photo') takePhoto();
      else startRecording();
    });

    els.btnFlip.addEventListener('click', flipCamera);
    els.btnMic.addEventListener('click', toggleMic);
    els.btnGallery.addEventListener('click', () => openViewer(0));

    els.viewerClose.addEventListener('click', closeViewer);
    els.btnSave.addEventListener('click', () => {
      const item = state.items[state.viewerIndex];
      if (item) { saveItem(item); toast('저장했어요\n휴대폰 다운로드 폴더에 있어요'); }
    });
    els.btnShare.addEventListener('click', shareCurrent);

    els.btnHelp.addEventListener('click', () => { els.helpSheet.hidden = false; });
    els.helpClose.addEventListener('click', () => { els.helpSheet.hidden = true; });
    els.helpSheet.addEventListener('click', ev => {
      if (ev.target === els.helpSheet) els.helpSheet.hidden = true;
    });

    els.btnRetry.addEventListener('click', startCamera);

    els.preview.addEventListener('loadedmetadata', layout);
    els.preview.addEventListener('resize', layout);

    let resizeTimer = 0;
    const onResize = () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(layout, 80);
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    if (window.ResizeObserver) {
      new ResizeObserver(onResize).observe(els.stage);
    }

    document.addEventListener('visibilitychange', () => {
      if (document.hidden && state.recording) {
        stopRecording();
        toast('화면을 벗어나서 녹화를 저장했어요', 3000);
      }
    });

    window.addEventListener('pagehide', () => {
      if (state.recording) stopRecording();
      releaseStream();
    });
    window.addEventListener('pageshow', ev => {
      if (ev.persisted || !state.stream) startCamera();
    });

    document.addEventListener('keydown', ev => {
      if (ev.key === 'Escape') {
        if (!els.viewer.hidden) closeViewer();
        else if (!els.helpSheet.hidden) els.helpSheet.hidden = true;
      }
      if (ev.key === ' ' || ev.key === 'Enter') {
        if (ev.target === document.body) {
          ev.preventDefault();
          els.btnShutter.click();
        }
      }
    });
  }

  function init() {
    setMode('photo');
    setFilter('plain');
    syncMicUI();
    applyFilter();
    layout();
    bind();
    registerSW();
    startCamera();
  }

  init();
})();
