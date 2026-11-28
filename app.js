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

  // 화질 상한 — 사진은 원본 스트림 픽셀을 그대로(긴 변 3840px까지), 동영상은 2K(1440p) 스트림이면 1440×2560까지.
  const PHOTO_MAX_LONG = 3840;
  const VIDEO_MAX_LONG = 2560;
  const VIDEO_FULL_MAX_LONG = 1920;
  // 녹화 비트레이트: 16Mbps를 먼저, 안 되면 10Mbps, 그래도 안 되면 브라우저 기본값.
  const BITRATES = [16000000, 10000000, 0];

  // 기기가 허용하는 가장 높은 카메라 해상도를 4K → 2K → 1080p 순으로 요청한다.
  const RES_LADDER = [
    { width: 3840, height: 2160 },
    { width: 2560, height: 1440 },
    { width: 1920, height: 1080 },
  ];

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

  function streamSize() {
    return { w: els.preview.videoWidth || 0, h: els.preview.videoHeight || 0 };
  }

  function even(n) {
    const v = Math.round(n);
    return v % 2 ? v + 1 : v;
  }

  function cropRect(ratio, vw, vh) {
    if (ratio === 'full' || !vw || !vh) return { sx: 0, sy: 0, sw: Math.max(1, vw), sh: Math.max(1, vh) };
    return cropFor(vw, vh, aspectOf(ratio));
  }

  // 사진 저장 크기 — 크롭한 원본 픽셀을 그대로 살리고(최소 규격까지만 확대), 긴 변 3840px에서 멈춘다.
  function outputSize() {
    const { w: vw, h: vh } = streamSize();
    if (!vw || !vh) return { w: 0, h: 0 };
    const crop = cropRect(state.ratio, vw, vh);
    const min = RATIO_OUT[state.ratio];
    const cropLong = Math.max(crop.sw, crop.sh);
    const k = min ? Math.max(1, Math.max(min[0], min[1]) / cropLong) : 1;
    let w = crop.sw * k;
    let h = crop.sh * k;
    const long = Math.max(w, h);
    if (long > PHOTO_MAX_LONG) { const s = PHOTO_MAX_LONG / long; w *= s; h *= s; }
    return { w: Math.max(1, Math.round(w)), h: Math.max(1, Math.round(h)) };
  }

  // 2K(1440p) 이상 스트림이 들어오는지.
  function isQhdStream() {
    const { w: vw, h: vh } = streamSize();
    return !!vw && !!vh && Math.min(vw, vh) >= 1440;
  }

  function streamLabel() {
    const { w: vw, h: vh } = streamSize();
    const short = Math.min(vw, vh);
    if (short >= 2000) return '4K';
    if (short >= 1440) return '2K';
    return '';
  }

  // 동영상 녹화 캔버스 크기 — 2K 스트림이면 9:16 기준 1440×2560까지, 1080p 스트림이면 1080×1920.
  function videoSize() {
    const { w: vw, h: vh } = streamSize();
    if (!vw || !vh) return { w: 0, h: 0 };
    const crop = cropRect(state.ratio, vw, vh);
    const cropLong = Math.max(crop.sw, crop.sh);
    const min = RATIO_OUT[state.ratio];
    let k = min ? Math.max(1, Math.max(min[0], min[1]) / cropLong) : 1;
    const cap = state.ratio === 'full'
      ? VIDEO_FULL_MAX_LONG
      : (isQhdStream() ? VIDEO_MAX_LONG : Math.max(min ? Math.max(min[0], min[1]) : 0, 1920));
    if (cropLong * k > cap) k = cap / cropLong;
    return { w: even(crop.sw * k), h: even(crop.sh * k) };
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
    els.meta.textContent = label + ' · ' + dims + (streamLabel() ? ' · ' + streamLabel() : '');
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

  function isFatalCamError(err) {
    const name = (err && err.name) || '';
    return name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError' ||
      name === 'NotFoundError' || name === 'DevicesNotFoundError' ||
      name === 'NotReadableError' || name === 'TrackStartError';
  }

  // 4K → 2K → 1080p → 해상도 미지정 순으로 시도해 기기가 허용하는 가장 높은 화질로 연다.
  async function openCameraStream() {
    let lastErr = null;
    for (let i = 0; i < RES_LADDER.length; i++) {
      const r = RES_LADDER[i];
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: {
            facingMode: state.facing,
            width: { ideal: r.width },
            height: { ideal: r.height },
            frameRate: { ideal: 30 },
          },
          audio: false,
        });
      } catch (err) {
        lastErr = err;
        if (isFatalCamError(err)) throw err;
      }
    }
    try {
      return await navigator.mediaDevices.getUserMedia({ video: { facingMode: state.facing }, audio: false });
    } catch (err) {
      lastErr = err;
    }
    try {
      return await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    } catch (err) {
      throw lastErr || err;
    }
  }

  // 연속 자동초점을 지원하면 켜서 흐림을 줄인다.
  async function tuneVideoTrack(track) {
    if (!track) return;
    try {
      const caps = track.getCapabilities ? track.getCapabilities() : null;
      if (caps && caps.focusMode && Array.prototype.indexOf.call(caps.focusMode, 'continuous') >= 0) {
        await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
      }
    } catch (e) {}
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
      const stream = await openCameraStream();
      state.stream = stream;
      await tuneVideoTrack(stream.getVideoTracks()[0]);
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
    const { w: vw, h: vh } = streamSize();
    if (!vw || !vh) { toast('카메라 준비 중이에요. 잠깐만 기다려 주세요'); return; }

    const size = outputSize();
    const canvas = document.createElement('canvas');
    canvas.width = size.w;
    canvas.height = size.h;
    const ctx = canvas.getContext('2d');
    if (!ctx) { toast('사진을 만들 수 없어요'); return; }

    const crop = cropRect(state.ratio, vw, vh);
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, size.w, size.h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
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
      toast('사진 저장 완료 (' + size.w + '×' + size.h + ')\n휴대폰 다운로드 폴더에 있어요', 2600);
    }, 'image/jpeg', 0.96);
  }

  /* -------------------------------------------------- video */

  function pickMime(hasAudio, hiRes) {
    if (typeof MediaRecorder === 'undefined') return '';
    // 오디오가 있으면 오디오까지 담을 수 있는 조합을 먼저 고른다(없는 코덱에 오디오 트랙을 넣으면 녹화가 실패한다).
    const hiProfile = hiRes ? ['video/mp4;codecs=avc1.640034', 'video/mp4;codecs=avc1.640033'] : [];
    const withAudio = hiProfile.map(c => c + ',mp4a.40.2').concat([
      'video/mp4;codecs=avc1.42E01E,mp4a.40.2',
      'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9', 'video/webm']);
    const noAudio = hiProfile.concat([
      'video/mp4;codecs=avc1.42E01E', 'video/mp4',
      'video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm']);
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
    const { w: vw, h: vh } = streamSize();
    ctx.save();
    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, w, h);
    if (vw && vh) {
      const crop = cropFor(vw, vh, w / h);
      const css = filterCss();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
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
    const { w: vw, h: vh } = streamSize();
    if (!vw || !vh) { toast('카메라 준비 중이에요. 잠깐만 기다려 주세요'); return; }
    state.startingRec = true;
    const guard = setTimeout(() => { state.startingRec = false; }, 10000);

    let audioTrack = null;
    if (state.mic) {
      const audio = await ensureAudio();
      if (audio) audioTrack = audio.getAudioTracks()[0] || null;
    }

    // 먼저 기기·스트림에 맞는 최고 해상도로, 실패하면 1080×1920으로 자동 폴백.
    const primary = videoSize();
    const plans = [{ w: primary.w, h: primary.h }];
    if (primary.w !== 1080 || primary.h !== 1920) plans.push({ w: 1080, h: 1920 });

    let started = false;
    for (let i = 0; i < plans.length && !started; i++) {
      started = tryStartRecorder(plans[i].w, plans[i].h, audioTrack);
    }
    clearTimeout(guard);
    state.startingRec = false;
    if (!started) { toast('녹화를 시작할 수 없어요'); return; }

    state.recStart = performance.now();
    startTimer();
    setRecordingUI(true);
    buzz(18);
  }

  // 한 가지 해상도로 녹화를 시작해 본다. 비트레이트 16Mbps → 10Mbps → 기본값 순으로 시도.
  function tryStartRecorder(w, h, audioTrack) {
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return false;

    drawFrameTo(ctx, w, h);
    const poster = makePoster(w, h);

    let stream;
    try {
      stream = canvas.captureStream(30);
    } catch (e) {
      return false;
    }

    let track = audioTrack;
    if (track) {
      try { stream.addTrack(track); } catch (e) { track = null; }
    }

    const mime = pickMime(!!track, Math.max(w, h) > 1920);
    let recorder = null;

    for (let i = 0; i < BITRATES.length; i++) {
      const bps = BITRATES[i];
      const opts = {};
      let hasOpts = false;
      if (mime) { opts.mimeType = mime; hasOpts = true; }
      if (bps) {
        opts.videoBitsPerSecond = bps;
        if (track) opts.audioBitsPerSecond = 128000;
        hasOpts = true;
      }
      let cand = null;
      try {
        cand = hasOpts ? new MediaRecorder(stream, opts) : new MediaRecorder(stream);
      } catch (e) {
        cand = null;
      }
      if (!cand) continue;

      cand.ondataavailable = ev => {
        if (ev.data && ev.data.size) state.chunks.push(ev.data);
      };
      cand.onerror = () => { toast('녹화 중 문제가 생겼어요'); };
      cand.onstop = () => {
        const type = (cand.mimeType || mime || 'video/webm');
        const blob = new Blob(state.chunks, { type: type });
        state.chunks = [];
        try { stream.getVideoTracks().forEach(t => t.stop()); } catch (e) {}
        state.recStream = null;
        if (blob.size > 0) {
          addItem(blob, 'video', poster);
          toast('동영상 저장 완료 (' + w + '×' + h + ')\n휴대폰 다운로드 폴더에 있어요', 2800);
        } else {
          toast('녹화된 영상이 없어요');
        }
      };

      state.chunks = [];
      try {
        cand.start(1000);
      } catch (e) {
        continue;
      }
      recorder = cand;
      break;
    }

    if (!recorder) {
      try { stream.getVideoTracks().forEach(t => t.stop()); } catch (e) {}
      return false;
    }

    state.recording = true;
    state.recorder = recorder;
    state.recStream = stream;

    const loop = () => {
      if (!state.recording) return;
      drawFrameTo(ctx, w, h);
      state.rafId = requestAnimationFrame(loop);
    };
    loop();
    return true;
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
