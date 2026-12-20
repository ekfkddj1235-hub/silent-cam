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
    focusRing: $('#focusRing'),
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
    zoomChips: $('#zoomChips'),
    zoomBtns: $$('.zoom-btn'),
    viewer: $('#viewer'),
    viewerName: $('#viewerName'),
    viewerImg: $('#viewerImg'),
    viewerVideo: $('#viewerVideo'),
    viewerStrip: $('#viewerStrip'),
    viewerClose: $('#viewerClose'),
    btnSave: $('#btnSave'),
    btnShare: $('#btnShare'),
    btnGeo: $('#btnGeo'),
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

  // 1080p·30fps 기준 — 미리보기·사진·영상 모두 긴 변 1920px 안에서 처리해 발열과 버벅임을 줄인다.
  const PHOTO_MAX_LONG = 1920;
  const VIDEO_MAX_LONG = 1920;
  const PHOTO_QUALITY = 0.92;
  const REC_FPS = 30;
  // 하드웨어 인코더가 편하게 소화하는 1080p30 비트레이트: 8Mbps → 6Mbps → 브라우저 기본값.
  const VIDEO_BITRATES = [8000000, 6000000, 0];

  // 미리보기가 끊기지 않도록 4K/2K는 요구하지 않고 1080p → 720p → 기본 순으로만 연다.
  const RES_LADDER = [
    { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30, max: 30 } },
    { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } },
    { width: { ideal: 1920 }, height: { ideal: 1080 } },
  ];

  // 화면 필터 (미리보기 CSS filter ↔ 캔버스 ctx.filter 동일 문자열)
  const FILTERS = {
    plain: '',
    bright: 'brightness(1.14) contrast(1.03) saturate(1.10)',
    warm: 'sepia(0.20) saturate(1.18) brightness(1.05) hue-rotate(-6deg)',
  };

  const MAX_ITEMS = 24;
  const MAX_RECORD_SEC = 600;
  // 배율 단계(1x·2x·3x, 광각을 지원하는 기기는 0.6x도)
  const ZOOM_MIN_WIDE = 0.6;
  const ZOOM_DIGITAL_MAX = 8;

  const state = {
    mode: 'photo',
    ratio: '9:16',
    facing: 'environment',
    filter: 'plain',
    brightness: 0,
    mic: false,
    zoom: 1,          // 사용자가 고른 배율
    hwZoom: 1,        // 기기(하드웨어) 줌으로 실제 적용된 배율
    digital: 1,       // 하드웨어로 못 채운 나머지를 프리뷰·저장 캔버스 크롭으로 처리하는 배율
    zoomCaps: null,
    zoomToken: 0,
    camToken: 0,
    capturing: false,
    recording: false,
    stream: null,
    audioStream: null,
    recorder: null,
    recStream: null,
    recMode: '',
    recStopDraw: null,
    chunks: [],
    recStart: 0,
    recTimer: null,
    rafId: 0,
    rvfcId: 0,
    focusTimer: 0,
    items: [],
    viewerIndex: 0,
    starting: false,
    startingRec: false,
    // 촬영 위치(EXIF GPS) — 좌표는 메모리에만 두고 저장하지 않는다.
    geo: { on: false, watchId: null, fix: null, announced: false },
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

  // 디지털 배율 — 크롭 영역을 중앙 기준으로 좁혀 확대한다(프리뷰 scale 과 같은 배율).
  function zoomCrop(c) {
    const z = state.digital > 1 ? state.digital : 1;
    if (z <= 1.0001) return c;
    const sw = Math.max(1, c.sw / z);
    const sh = Math.max(1, c.sh / z);
    return {
      sx: c.sx + (c.sw - sw) / 2,
      sy: c.sy + (c.sh - sh) / 2,
      sw: sw,
      sh: sh,
    };
  }

  // 비율 크롭 + 배율 크롭. targetAr 이 없으면(null) 스트림 전체.
  function frameCrop(vw, vh, targetAr) {
    if (!vw || !vh) return { sx: 0, sy: 0, sw: 1, sh: 1 };
    const base = targetAr ? cropFor(vw, vh, targetAr) : { sx: 0, sy: 0, sw: vw, sh: vh };
    return zoomCrop(base);
  }

  function cropRect(ratio, vw, vh) {
    if (!vw || !vh) return { sx: 0, sy: 0, sw: Math.max(1, vw), sh: Math.max(1, vh) };
    const ar = ratio === 'full' ? null : aspectOf(ratio, vw, vh);
    return frameCrop(vw, vh, ar);
  }

  // 사진 저장 크기 — 크롭한 스트림 픽셀을 그대로 살리고(최소 규격까지만 확대), 긴 변 1920px(1080p)에서 멈춘다.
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

  function streamLabel() {
    const { w: vw, h: vh } = streamSize();
    const short = Math.min(vw, vh);
    if (short >= 1000) return '1080p';
    if (short >= 700) return '720p';
    return '';
  }

  // 캔버스로 녹화할 때의 크기 — 비율 크롭·디지털 배율을 반영하고 긴 변을 1920px(1080p)로 제한한다.
  function videoSize() {
    const { w: vw, h: vh } = streamSize();
    if (!vw || !vh) return { w: 0, h: 0 };
    const crop = cropRect(state.ratio, vw, vh);
    const cropLong = Math.max(crop.sw, crop.sh);
    const min = RATIO_OUT[state.ratio];
    let k = min ? Math.max(1, Math.max(min[0], min[1]) / cropLong) : 1;
    if (cropLong * k > VIDEO_MAX_LONG) k = VIDEO_MAX_LONG / cropLong;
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

  function zoomLabel(z) {
    return (Math.round(z * 10) / 10) + 'x';
  }

  function updateMeta() {
    const size = outputSize();
    const label = state.ratio === 'full' ? '전체' : state.ratio;
    const dims = size.w && size.h ? size.w + '×' + size.h : '—';
    els.meta.textContent = label + ' · ' + dims +
      (streamLabel() ? ' · ' + streamLabel() : '') +
      (Math.abs(state.zoom - 1) > 0.001 ? ' · ' + zoomLabel(state.zoom) : '');
  }

  /* -------------------------------------------------- camera */

  function stopTracks(stream) {
    if (!stream) return;
    try { stream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} }); } catch (e) {}
  }

  // 이전 스트림의 트랙을 모두 stop() 해 카메라 락·메모리를 확실히 풀어 준다.
  function releaseStream() {
    if (state.stream) {
      stopTracks(state.stream);
      state.stream = null;
    }
    try { els.preview.pause(); } catch (e) {}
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

  // 1080p → 720p → 해상도 미지정 순으로 시도한다. 4K/2K는 요청하지 않아 미리보기가 끊기지 않는다.
  async function openCameraStream() {
    let lastErr = null;
    for (let i = 0; i < RES_LADDER.length; i++) {
      const r = RES_LADDER[i];
      try {
        return await navigator.mediaDevices.getUserMedia({
          video: Object.assign({ facingMode: state.facing }, r),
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

  /* -------------------------------------------------- zoom */

  function currentTrack() {
    return state.stream ? (state.stream.getVideoTracks()[0] || null) : null;
  }

  // 이 카메라가 하드웨어 줌을 지원하는지(getCapabilities().zoom).
  function readZoomCaps(track) {
    const t = track || currentTrack();
    if (!t || !t.getCapabilities) return null;
    let caps = null;
    try { caps = t.getCapabilities(); } catch (e) { return null; }
    const z = caps && caps.zoom;
    if (!z || !isFinite(z.max) || !isFinite(z.min) || !(z.max > z.min)) return null;
    return { min: Number(z.min), max: Number(z.max), step: Number(z.step) || 0 };
  }

  function clampNum(v, lo, hi) { return Math.min(hi, Math.max(lo, v)); }

  function quantizeZoom(v, caps) {
    let out = clampNum(v, caps.min, caps.max);
    if (caps.step > 0) out = caps.min + Math.round((out - caps.min) / caps.step) * caps.step;
    return clampNum(Number(out.toFixed(3)), caps.min, caps.max);
  }

  // 0.6x는 기기가 1 미만(광각) 줌을 지원할 때만 보여준다.
  function updateZoomUI() {
    const caps = state.zoomCaps;
    const wide = !!caps && caps.min <= ZOOM_MIN_WIDE + 0.05;
    els.zoomBtns.forEach(b => {
      const lv = Number(b.dataset.zoom);
      if (lv < 1) b.hidden = !wide;
      const on = Math.abs(lv - state.zoom) < 0.001;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    els.frame.style.setProperty('--zoom', String(state.digital));
    let mode = 'off';
    if (Math.abs(state.zoom - 1) > 0.001) {
      mode = state.hwZoom !== 1 && state.digital > 1.0001 ? 'hybrid' : (state.digital > 1.0001 ? 'digital' : 'hardware');
    }
    document.body.dataset.zoom = zoomLabel(state.zoom);
    document.body.dataset.zoomMode = mode;
  }

  function sleep(ms) {
    return new Promise(res => setTimeout(res, ms));
  }

  // 하드웨어 줌을 몇 단계로 나눠 짧게 움직여 일반 카메라처럼 부드럽게 전환한다.
  async function animateHwZoom(track, from, to, caps, token) {
    const start = clampNum(from, caps.min, caps.max);
    if (Math.abs(to - start) < 0.001) {
      try { await track.applyConstraints({ advanced: [{ zoom: to }] }); return true; } catch (e) { return false; }
    }
    const steps = 5;
    let prev = null;
    for (let i = 1; i <= steps; i++) {
      if (token !== state.zoomToken) return true; // 새 배율 클릭이 이어받는다
      const p = i / steps;
      const eased = 1 - Math.pow(1 - p, 2.2);
      const v = i === steps ? to : quantizeZoom(start + (to - start) * eased, caps);
      if (v !== prev) {
        try { await track.applyConstraints({ advanced: [{ zoom: v }] }); } catch (e) { return false; }
        prev = v;
      }
      if (i < steps) await sleep(26);
    }
    return true;
  }

  // 배율을 적용한다. 하드웨어 줌이 있으면 먼저 쓰고, 남는 배율(또는 하드웨어가 없을 때 전부)은
  // 디지털 줌(프리뷰 scale + 저장 캔버스 크롭)으로 채운다. 미리보기 scale 전환은 CSS transition이 맡는다.
  async function applyZoom(level, opts) {
    const silent = !!(opts && opts.silent);
    let want = Number(level);
    if (!(want > 0)) want = 1;

    const track = currentTrack();
    const caps = readZoomCaps(track);
    state.zoomCaps = caps;

    // 이 카메라가 광각을 지원하지 않으면 1x로 되돌린다.
    if (caps && want < caps.min) {
      if (!silent && want < 1) toast('이 카메라에서는 광각을 쓸 수 없어요');
      want = 1;
    }
    if (!caps && want < 1) want = 1;

    const token = ++state.zoomToken;
    let target = 1;
    if (track && caps) {
      // 기기 범위를 넘는 배율은 최대치까지 하드웨어로, 나머지는 디지털로.
      const hwWant = want < 1 ? want : Math.min(want, caps.max);
      target = quantizeZoom(Math.max(hwWant, caps.min), caps);
    }

    if (track && caps) {
      let ok = false;
      try { ok = await animateHwZoom(track, state.hwZoom || 1, target, caps, token); } catch (e) { ok = false; }
      if (token !== state.zoomToken) return;
      if (!ok) {
        // 중간 단계가 거부되면 한 번에 적용해 보고, 그래도 안 되면 전부 디지털로 처리한다.
        try { await track.applyConstraints({ advanced: [{ zoom: target }] }); ok = true; } catch (e) { ok = false; }
      }
      if (!ok) {
        target = 1;
        try { await track.applyConstraints({ advanced: [{ zoom: quantizeZoom(1, caps) }] }); } catch (e2) {}
      }
    } else if (track && state.hwZoom !== 1) {
      // 카메라를 바꿔 줌 캡이 사라진 경우 등 — 이전에 건 하드웨어 배율을 푼다.
      try { await track.applyConstraints({ advanced: [{ zoom: 1 }] }); } catch (e) {}
      target = 1;
    }

    state.zoom = want;
    state.hwZoom = target;
    state.digital = clampNum(want / target, 1, ZOOM_DIGITAL_MAX);
    updateZoomUI();
    updateMeta();
  }

  async function startCamera() {
    const token = ++state.camToken;
    state.starting = true;
    hideError();
    releaseStream();
    state.hwZoom = 1;
    state.digital = 1;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      state.starting = false;
      showError('이 브라우저에서는 카메라를 쓸 수 없어요.\nhttps:// 주소인지 확인해 주세요.');
      return false;
    }
    try {
      const stream = await openCameraStream();
      if (token !== state.camToken) { stopTracks(stream); return false; }
      state.stream = stream;
      state.hwZoom = 1;
      await tuneVideoTrack(stream.getVideoTracks()[0]);
      if (token !== state.camToken) { stopTracks(stream); if (state.stream === stream) state.stream = null; return false; }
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
      await applyZoom(state.zoom, { silent: true });
      return true;
    } catch (err) {
      if (token !== state.camToken) return false;
      state.starting = false;
      handleCamError(err);
      return false;
    }
  }

  async function flipCamera() {
    if (state.recording) { toast('녹화를 멈춘 뒤에 전환할 수 있어요'); return; }
    if (state.starting) return;
    const before = state.facing;
    const next = before === 'environment' ? 'user' : 'environment';
    state.facing = next;
    const ok = await startCamera(); // startCamera가 이전 스트림 트랙을 모두 stop() 한 뒤 새로 연다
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

  function canvasToJpegBlob(canvas, quality) {
    if (canvas.convertToBlob) {
      try { return canvas.convertToBlob({ type: 'image/jpeg', quality }).catch(() => null); } catch (e) { return Promise.resolve(null); }
    }
    return new Promise(resolve => {
      try { canvas.toBlob(b => resolve(b), 'image/jpeg', quality); } catch (e) { resolve(null); }
    });
  }

  // 프레임 복사(createImageBitmap)와 JPEG 인코딩을 비동기로 돌려 셔터 때 화면이 멈추지 않게 한다.
  async function renderPhotoBlob(vw, vh, crop, size, css) {
    const mirror = state.facing === 'user';
    const sx = clampNum(Math.round(crop.sx), 0, Math.max(0, vw - 1));
    const sy = clampNum(Math.round(crop.sy), 0, Math.max(0, vh - 1));
    const sw = Math.max(1, Math.min(vw - sx, Math.round(crop.sw)));
    const sh = Math.max(1, Math.min(vh - sy, Math.round(crop.sh)));

    let bitmap = null;
    if (typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(els.preview, sx, sy, sw, sh, {
          resizeWidth: size.w, resizeHeight: size.h, resizeQuality: 'high',
        });
      } catch (e) { bitmap = null; }
    }

    const useOffscreen = !css && typeof OffscreenCanvas !== 'undefined';
    let canvas;
    if (useOffscreen) {
      canvas = new OffscreenCanvas(size.w, size.h);
    } else {
      canvas = document.createElement('canvas');
      canvas.width = size.w;
      canvas.height = size.h;
    }
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) { if (bitmap && bitmap.close) { try { bitmap.close(); } catch (e) {} } return null; }

    ctx.fillStyle = '#000';
    ctx.fillRect(0, 0, size.w, size.h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    if (css) ctx.filter = css;
    ctx.save();
    if (mirror) {
      ctx.translate(size.w, 0);
      ctx.scale(-1, 1);
    }
    try {
      if (bitmap) ctx.drawImage(bitmap, 0, 0, size.w, size.h);
      else ctx.drawImage(els.preview, sx, sy, sw, sh, 0, 0, size.w, size.h);
    } catch (e) {}
    ctx.restore();
    if (bitmap && bitmap.close) { try { bitmap.close(); } catch (e) {} }
    return canvasToJpegBlob(canvas, PHOTO_QUALITY);
  }

  async function takePhoto() {
    if (state.capturing) return;
    const { w: vw, h: vh } = streamSize();
    if (!vw || !vh) { toast('카메라 준비 중이에요. 잠깐만 기다려 주세요'); return; }
    state.capturing = true;
    const shotAt = new Date();
    flash();
    buzz(10);
    els.btnShutter.classList.remove('snap');
    void els.btnShutter.offsetWidth;
    els.btnShutter.classList.add('snap');

    try {
      const size = outputSize();
      const crop = cropRect(state.ratio, vw, vh);
      const blob = await renderPhotoBlob(vw, vh, crop, size, filterCss());
      if (!blob) { toast('사진 저장에 실패했어요'); return; }
      let out = blob;
      let withGeo = false;
      try {
        const fix = state.geo.on ? await currentFix() : null;
        out = await addJpegExif(blob, shotAt, fix);
        withGeo = !!fix;
      } catch (e) {
        out = blob;
      }
      addItem(out, 'photo', null);
      toast('사진 저장 완료 (' + size.w + '×' + size.h + ')' + (withGeo ? ' · 📍 위치' : '') +
        '\n휴대폰 다운로드 폴더에 있어요', 2500);
    } finally {
      state.capturing = false;
    }
  }

  /* -------------------------------------------------- tap to focus */

  function showFocusRing(clientX, clientY) {
    const ring = els.focusRing;
    if (!ring) return;
    const rect = els.frame.getBoundingClientRect();
    const x = clampNum(clientX - rect.left, 14, Math.max(14, rect.width - 14));
    const y = clampNum(clientY - rect.top, 14, Math.max(14, rect.height - 14));
    ring.style.left = x + 'px';
    ring.style.top = y + 'px';
    ring.classList.remove('on');
    void ring.offsetWidth;
    ring.classList.add('on');
  }

  // 화면에서 누른 곳을 영상 프레임의 정규화 좌표(0~1)로 바꾼다(비율 크롭·디지털 줌·전면 반전 반영).
  function tapPointToVideo(clientX, clientY) {
    const rect = els.frame.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    const fx = clampNum((clientX - rect.left) / rect.width, 0, 1);
    const fy = clampNum((clientY - rect.top) / rect.height, 0, 1);
    const { w: vw, h: vh } = streamSize();
    if (!vw || !vh) return null;
    const crop = cropRect(state.ratio, vw, vh);
    let vx = crop.sx + fx * crop.sw;
    if (state.facing === 'user') vx = vw - vx;
    const vy = crop.sy + fy * crop.sh;
    return { x: clampNum(vx / vw, 0, 1), y: clampNum(vy / vh, 0, 1) };
  }

  async function focusAt(pt) {
    const track = currentTrack();
    if (!track || !track.applyConstraints) return;
    let caps = null;
    try { caps = track.getCapabilities ? track.getCapabilities() : null; } catch (e) { return; }
    if (!caps) return;
    const modes = Array.isArray(caps.focusMode) ? caps.focusMode : (caps.focusMode ? [caps.focusMode] : []);
    if (!modes.length) return; // 이 기기는 포커스 제어를 지원하지 않는다 — 링만 보여 준다
    const poi = [{ x: Number(pt.x.toFixed(4)), y: Number(pt.y.toFixed(4)) }];
    const canSingle = modes.indexOf('single-shot') >= 0;
    const adv = { pointsOfInterest: poi };
    if (canSingle) adv.focusMode = 'single-shot';
    try {
      await track.applyConstraints({ advanced: [adv] });
    } catch (e) {
      try { await track.applyConstraints({ advanced: [{ pointsOfInterest: poi }] }); } catch (e2) { return; }
    }
    if (canSingle) {
      clearTimeout(state.focusTimer);
      const myTrack = track;
      state.focusTimer = setTimeout(() => {
        if (currentTrack() !== myTrack) return;
        try {
          const p = myTrack.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
          if (p && p.catch) p.catch(() => {});
        } catch (e) {}
      }, 1100);
    }
  }

  function handleStageTap(ev) {
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    const t = ev.target;
    if (t && t.closest && t.closest('button, input, .cam-error, .zoom')) return;
    showFocusRing(ev.clientX, ev.clientY);
    const pt = tapPointToVideo(ev.clientX, ev.clientY);
    if (pt) { focusAt(pt).catch(() => {}); }
  }

  /* -------------------------------------------------- video */

  function pickMime(hasAudio) {
    if (typeof MediaRecorder === 'undefined') return '';
    // 1080p30 하드웨어 인코딩에 맞는 H.264(AVC) 프로파일을 먼저 고른다(High → Main → Baseline @ Level 4.0).
    const avc = [
      'video/mp4;codecs=avc1.640028',
      'video/mp4;codecs=avc1.4D4028',
      'video/mp4;codecs=avc1.42E028',
      'video/mp4;codecs=avc1.42E01E',
    ];
    // 오디오가 있으면 오디오까지 담을 수 있는 조합을 먼저 고른다(없는 코덱에 오디오 트랙을 넣으면 녹화가 실패한다).
    const withAudio = avc.map(c => c + ',mp4a.40.2').concat([
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ]);
    const noAudio = avc.concat([
      'video/mp4',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ]);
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

  // 캔버스에 현재 프리뷰 프레임을 그린다(캔버스 녹화 폴백·포스터용). 영상용이라 보간 화질은 'medium'.
  function drawFrameTo(ctx, w, h) {
    const { w: vw, h: vh } = streamSize();
    if (!vw || !vh) return;
    const crop = frameCrop(vw, vh, w / h);
    const css = filterCss();
    ctx.save();
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.filter = css || 'none';
    if (state.facing === 'user') {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    try {
      ctx.drawImage(els.preview, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, w, h);
    } catch (e) {}
    ctx.restore();
  }

  function makePoster(w, h) {
    try {
      const c = document.createElement('canvas');
      const pw = 180;
      const ph = Math.max(1, Math.round(pw * h / w));
      c.width = pw;
      c.height = ph;
      const cx = c.getContext('2d', { alpha: false });
      drawFrameTo(cx, pw, ph);
      return c.toDataURL('image/jpeg', 0.6);
    } catch (e) {
      return null;
    }
  }

  // 캔버스 리드로우 없이 카메라 스트림을 그대로 녹화할 수 있는지.
  // 기본 상태(비율 일치 · 후면 · 기본 필터 · 디지털 줌 없음)에서는 스트림을 바로 하드웨어 인코더로 녹화한다.
  function canRecordDirect() {
    const { w: vw, h: vh } = streamSize();
    if (!vw || !vh) return false;
    if (state.facing === 'user') return false;                       // 미리보기 좌우 반전을 담으려면 캔버스가 필요
    if (state.digital > 1.0001) return false;                        // 디지털 줌 크롭이 필요
    if (state.filter !== 'plain' || state.brightness) return false;  // 필터·밝기 보정이 필요
    if (state.ratio === 'full') return true;
    return Math.abs((vw / vh) - aspectOf(state.ratio, vw, vh)) <= 0.02;
  }

  function startRecorderOn(stream, audioTrack, direct, w, h, poster) {
    const mime = pickMime(!!audioTrack);
    let recorder = null;

    for (let i = 0; i < VIDEO_BITRATES.length; i++) {
      const bps = VIDEO_BITRATES[i];
      const opts = {};
      if (mime) opts.mimeType = mime;
      if (bps) {
        opts.videoBitsPerSecond = bps;
        if (audioTrack) opts.audioBitsPerSecond = 128000;
      }
      let cand = null;
      try {
        cand = (mime || bps) ? new MediaRecorder(stream, opts) : new MediaRecorder(stream);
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
        if (state.recStopDraw) { try { state.recStopDraw(); } catch (e) {} state.recStopDraw = null; }
        if (!direct) {
          try { stream.getVideoTracks().forEach(t => t.stop()); } catch (e) {}
        }
        state.recStream = null;
        state.recMode = '';
        if (blob.size > 0) {
          addItem(blob, 'video', poster);
          toast('동영상 저장 완료 (' + w + '×' + h + ')\n휴대폰 다운로드 폴더에 있어요', 2600);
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
    return recorder;
  }

  // 카메라 스트림을 그대로 MediaRecorder에 넘긴다 — 프레임 복사·캔버스 리드로우가 없어 하드웨어 인코더로 바로 간다.
  function tryStartDirectRecorder(audioTrack) {
    const track = currentTrack();
    if (!track) return false;
    const { w: vw, h: vh } = streamSize();
    const stream = new MediaStream([track]);
    if (audioTrack) { try { stream.addTrack(audioTrack); } catch (e) {} }
    const rec = startRecorderOn(stream, audioTrack, true, vw, vh, makePoster(vw, vh));
    if (!rec) return false;
    state.recorder = rec;
    state.recStream = stream;
    state.recMode = 'direct';
    return true;
  }

  // 비율 크롭·필터·반전·디지털 줌이 필요할 때만 쓰는 캔버스 녹화 폴백(최대 1080p, 새 카메라 프레임마다 1회만 그림).
  function tryStartCanvasRecorder(audioTrack) {
    const size = videoSize();
    if (!size.w || !size.h) return false;
    const w = size.w;
    const h = size.h;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return false;

    drawFrameTo(ctx, w, h);
    const poster = makePoster(w, h);

    let stream;
    try {
      stream = canvas.captureStream(REC_FPS);
    } catch (e) {
      return false;
    }
    if (audioTrack) { try { stream.addTrack(audioTrack); } catch (e) {} }

    // 화면 주사율(60/120Hz)이 아니라 새 카메라 프레임이 들어올 때(약 30fps)만 다시 그린다.
    let alive = true;
    const video = els.preview;
    const stopDraw = () => {
      alive = false;
      if (state.rafId) { cancelAnimationFrame(state.rafId); state.rafId = 0; }
      if (state.rvfcId && video.cancelVideoFrameCallback) {
        try { video.cancelVideoFrameCallback(state.rvfcId); } catch (e) {}
        state.rvfcId = 0;
      }
    };
    const onFrame = () => {
      if (!alive) return;
      drawFrameTo(ctx, w, h);
      if (video.requestVideoFrameCallback) {
        state.rvfcId = video.requestVideoFrameCallback(onFrame);
      } else {
        state.rafId = requestAnimationFrame(onFrame);
      }
    };
    if (video.requestVideoFrameCallback) {
      state.rvfcId = video.requestVideoFrameCallback(onFrame);
    } else {
      state.rafId = requestAnimationFrame(onFrame);
    }
    state.recStopDraw = stopDraw;

    const rec = startRecorderOn(stream, audioTrack, false, w, h, poster);
    if (!rec) {
      stopDraw();
      state.recStopDraw = null;
      try { stream.getVideoTracks().forEach(t => t.stop()); } catch (e) {}
      return false;
    }
    state.recorder = rec;
    state.recStream = stream;
    state.recMode = 'canvas';
    return true;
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

    let started = false;
    if (canRecordDirect()) started = tryStartDirectRecorder(audioTrack);
    if (!started) started = tryStartCanvasRecorder(audioTrack);

    clearTimeout(guard);
    state.startingRec = false;
    if (!started) { toast('녹화를 시작할 수 없어요'); return; }

    state.recording = true;
    state.recStart = performance.now();
    startTimer();
    setRecordingUI(true);
    buzz(18);
  }

  function stopRecording() {
    if (!state.recording) return;
    state.recording = false;
    if (state.recStopDraw) { try { state.recStopDraw(); } catch (e) {} state.recStopDraw = null; }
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

  /* -------------------------------------------------- location (EXIF GPS) */

  // 저장하는 것은 켜짐/꺼짐 스위치뿐 — 좌표는 절대 localStorage에 남기지 않는다.
  const GEO_KEY = 'silentcam.geo';

  function geoSupported() {
    return typeof navigator !== 'undefined' && !!navigator.geolocation &&
      typeof navigator.geolocation.getCurrentPosition === 'function';
  }

  function loadGeoPref() {
    try { return localStorage.getItem(GEO_KEY) === '1'; } catch (e) { return false; }
  }

  function saveGeoPref(on) {
    try { localStorage.setItem(GEO_KEY, on ? '1' : '0'); } catch (e) {}
  }

  function syncGeoUI() {
    const b = els.btnGeo;
    document.body.dataset.geo = state.geo.on ? '1' : '0';
    document.body.dataset.geoFix = state.geo.fix ? '1' : '0';
    if (!b) return;
    b.classList.toggle('on', state.geo.on);
    b.classList.toggle('busy', state.geo.on && !state.geo.fix);
    b.setAttribute('aria-pressed', state.geo.on ? 'true' : 'false');
    b.setAttribute('aria-label', state.geo.on ? '사진 촬영 위치 저장 켜짐' : '사진 촬영 위치 저장 꺼짐');
  }

  function acceptFix(pos) {
    const c = pos && pos.coords;
    if (!c || typeof c.latitude !== 'number' || typeof c.longitude !== 'number') return;
    if (!isFinite(c.latitude) || !isFinite(c.longitude)) return;
    state.geo.fix = {
      lat: c.latitude,
      lon: c.longitude,
      alt: (typeof c.altitude === 'number' && isFinite(c.altitude)) ? c.altitude : null,
      acc: (typeof c.accuracy === 'number' && isFinite(c.accuracy)) ? c.accuracy : null,
      t: Date.now(),
    };
    syncGeoUI();
    if (!state.geo.announced) {
      state.geo.announced = true;
      toast('📍 위치 켜짐 · 사진에 촬영 장소가 함께 저장돼요');
    }
  }

  function stopGeoWatch(clearFix) {
    if (state.geo.watchId != null) {
      try { navigator.geolocation.clearWatch(state.geo.watchId); } catch (e) {}
      state.geo.watchId = null;
    }
    if (clearFix) state.geo.fix = null;
    state.geo.announced = false;
  }

  const GEO_OPTS = { enableHighAccuracy: true, maximumAge: 30000, timeout: 15000 };

  function geoDenied(err) {
    if (!state.geo.on) return;
    const denied = !!err && (err.code === 1 || err.code === err.PERMISSION_DENIED);
    if (!denied) return;
    state.geo.on = false;
    stopGeoWatch(true);
    saveGeoPref(false);
    syncGeoUI();
    toast('위치 권한이 거부됐어요.\n주소창 옆 아이콘 → 권한 → 위치를 “허용”으로 바꾸면 쓸 수 있고, 끈 채로 찍어도 돼요.', 3600);
  }

  function startGeoWatch() {
    stopGeoWatch(true);
    state.geo.on = true;
    syncGeoUI();
    try {
      navigator.geolocation.getCurrentPosition(acceptFix, geoDenied, GEO_OPTS);
      state.geo.watchId = navigator.geolocation.watchPosition(acceptFix, geoDenied, GEO_OPTS);
    } catch (e) {
      geoDenied({ code: 1 });
    }
  }

  function toggleGeo() {
    if (state.geo.on) {
      state.geo.on = false;
      stopGeoWatch(true);
      saveGeoPref(false);
      syncGeoUI();
      toast('위치 꺼짐 · 사진에 장소를 저장하지 않아요');
      return;
    }
    if (!geoSupported()) {
      toast('이 브라우저에서는 위치를 쓸 수 없어요');
      return;
    }
    saveGeoPref(true);
    toast('위치 확인 중…');
    startGeoWatch();
  }

  // 촬영 직전 좌표 — 최근 값이 있으면 그대로 쓰고, 없으면 2초 안에서 한 번 더 시도한다.
  function currentFix() {
    const fix = state.geo.fix;
    if (fix && Date.now() - fix.t < 120000) return Promise.resolve(fix);
    if (!geoSupported()) return Promise.resolve(fix || null);
    return new Promise(resolve => {
      let done = false;
      const finish = (v) => {
        if (done) return;
        done = true;
        resolve(v || state.geo.fix || null);
      };
      const timer = setTimeout(() => finish(state.geo.fix || null), 2200);
      try {
        navigator.geolocation.getCurrentPosition(
          pos => { clearTimeout(timer); acceptFix(pos); finish(state.geo.fix); },
          () => { clearTimeout(timer); finish(state.geo.fix || null); },
          { enableHighAccuracy: true, maximumAge: 30000, timeout: 2000 }
        );
      } catch (e) {
        clearTimeout(timer);
        finish(state.geo.fix || null);
      }
    });
  }

  /* -------------------------------------------------- EXIF writer (JPEG APP1) */
  // 캔버스가 만든 JPEG(SOI 0xFFD8 …)의 SOI 바로 뒤에 APP1 Exif 세그먼트를 끼워
  // DateTimeOriginal(Exif IFD)과 GPS IFD를 넣는다. 외부 라이브러리 없이 little-endian TIFF로 직접 쓴다.

  const EXIF_TYPE = { BYTE: 1, ASCII: 2, LONG: 4, RATIONAL: 5 };

  function exifDate(d) {
    return d.getFullYear() + ':' + pad2(d.getMonth() + 1) + ':' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function asciiBytes(s) {
    const out = new Uint8Array(s.length + 1);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i) & 0xFF;
    return out;
  }

  function u32le(v) {
    const b = new Uint8Array(4);
    new DataView(b.buffer).setUint32(0, v >>> 0, true);
    return b;
  }

  function rationalBytes(pairs) {
    const b = new Uint8Array(pairs.length * 8);
    const dv = new DataView(b.buffer);
    pairs.forEach((p, i) => {
      dv.setUint32(i * 8, p[0] >>> 0, true);
      dv.setUint32(i * 8 + 4, p[1] >>> 0, true);
    });
    return b;
  }

  // 도분초 RATIONAL 3쌍. 초는 1/10000초 단위 정수로 반올림해 60초를 넘지 않게 한다.
  function dmsRationals(v) {
    const units = Math.round(Math.abs(v) * 3600 * 10000);
    const deg = Math.floor(units / 36000000);
    let rest = units - deg * 36000000;
    const min = Math.floor(rest / 600000);
    const sec = rest - min * 600000;
    return [[deg, 1], [min, 1], [sec, 10000]];
  }

  function evenBytes(b) {
    if (b.length % 2 === 0) return b;
    const out = new Uint8Array(b.length + 1);
    out.set(b);
    return out;
  }

  function ifdBlockTotal(entries) {
    let total = 2 + 12 * entries.length + 4;
    entries.forEach(e => { if (e.data.length > 4) total += evenBytes(e.data).length; });
    return total;
  }

  // 하나의 IFD를 start 오프셋 기준으로 직렬화한다. 값이 4바이트 이하면 엔트리에 직접, 크면 뒤 데이터 영역에 쓴다.
  function ifdBlock(entries, start) {
    const headSize = 2 + 12 * entries.length + 4;
    const head = new Uint8Array(headSize);
    const dv = new DataView(head.buffer);
    dv.setUint16(0, entries.length, true);
    const datas = [];
    let off = start + headSize;
    entries.forEach((e, i) => {
      const p = 2 + 12 * i;
      dv.setUint16(p, e.tag, true);
      dv.setUint16(p + 2, e.type, true);
      dv.setUint32(p + 4, e.count, true);
      if (e.data.length <= 4) {
        head.set(e.data, p + 8);
      } else {
        dv.setUint32(p + 8, off, true);
        const d = evenBytes(e.data);
        datas.push(d);
        off += d.length;
      }
    });
    let len = 0;
    datas.forEach(d => { len += d.length; });
    const data = new Uint8Array(len);
    let pos = 0;
    datas.forEach(d => { data.set(d, pos); pos += d.length; });
    return { head: head, headSize: headSize, data: data, total: headSize + len };
  }

  // TIFF(Exif) 본문 — IFD0 · Exif SubIFD · (위치가 있으면) GPS IFD.
  function buildTiff(dateStr, fix) {
    const T = EXIF_TYPE;
    const dt = asciiBytes(dateStr);
    const sw = asciiBytes('SilentCam');
    const withGps = !!(fix && isFinite(fix.lat) && isFinite(fix.lon));

    const exifEntries = [
      { tag: 0x9003, type: T.ASCII, count: dt.length, data: dt }, // DateTimeOriginal
      { tag: 0x9004, type: T.ASCII, count: dt.length, data: dt }, // DateTimeDigitized
    ];

    let gpsEntries = null;
    if (withGps) {
      const hasAlt = typeof fix.alt === 'number' && isFinite(fix.alt);
      gpsEntries = [
        { tag: 0x0000, type: T.BYTE, count: 4, data: new Uint8Array([2, 3, 0, 0]) },            // GPSVersionID 2.3.0.0
        { tag: 0x0001, type: T.ASCII, count: 2, data: asciiBytes(fix.lat < 0 ? 'S' : 'N') },     // GPSLatitudeRef
        { tag: 0x0002, type: T.RATIONAL, count: 3, data: rationalBytes(dmsRationals(fix.lat)) }, // GPSLatitude
        { tag: 0x0003, type: T.ASCII, count: 2, data: asciiBytes(fix.lon < 0 ? 'W' : 'E') },     // GPSLongitudeRef
        { tag: 0x0004, type: T.RATIONAL, count: 3, data: rationalBytes(dmsRationals(fix.lon)) }, // GPSLongitude
        { tag: 0x0005, type: T.BYTE, count: 1, data: new Uint8Array([hasAlt && fix.alt < 0 ? 1 : 0]) }, // GPSAltitudeRef
      ];
      if (hasAlt) {
        gpsEntries.push({ tag: 0x0006, type: T.RATIONAL, count: 1,
          data: rationalBytes([[Math.round(Math.abs(fix.alt) * 1000), 1000]]) }); // GPSAltitude
      }
      const g = new Date(fix.t || Date.now());
      gpsEntries.push({ tag: 0x0007, type: T.RATIONAL, count: 3, data: rationalBytes([
        [g.getUTCHours(), 1], [g.getUTCMinutes(), 1], [g.getUTCSeconds(), 1],
      ]) }); // GPSTimeStamp (UTC)
      gpsEntries.push({ tag: 0x001D, type: T.ASCII, count: 11, data: asciiBytes(
        g.getUTCFullYear() + ':' + pad2(g.getUTCMonth() + 1) + ':' + pad2(g.getUTCDate())) }); // GPSDateStamp
    }

    const ifd0Entries = [
      { tag: 0x0131, type: T.ASCII, count: sw.length, data: sw },   // Software
      { tag: 0x0132, type: T.ASCII, count: dt.length, data: dt },   // DateTime
      { tag: 0x8769, type: T.LONG, count: 1, data: u32le(0) },      // ExifIFDPointer
    ];
    if (withGps) ifd0Entries.push({ tag: 0x8825, type: T.LONG, count: 1, data: u32le(0) }); // GPSIFDPointer

    const ifd0Start = 8;
    const exifStart = ifd0Start + ifdBlockTotal(ifd0Entries);
    const gpsStart = exifStart + ifdBlockTotal(exifEntries);
    ifd0Entries.forEach(e => {
      if (e.tag === 0x8769) e.data = u32le(exifStart);
      if (e.tag === 0x8825) e.data = u32le(gpsStart);
    });

    const ifd0 = ifdBlock(ifd0Entries, ifd0Start);
    const exifIfd = ifdBlock(exifEntries, exifStart);
    const gpsIfd = withGps ? ifdBlock(gpsEntries, gpsStart) : { head: new Uint8Array(0), headSize: 0, data: new Uint8Array(0), total: 0 };

    const total = 8 + ifd0.total + exifIfd.total + gpsIfd.total;
    const tiff = new Uint8Array(total);
    tiff[0] = 0x49; tiff[1] = 0x49; // 'II' little-endian
    const dv = new DataView(tiff.buffer);
    dv.setUint16(2, 42, true);
    dv.setUint32(4, ifd0Start, true);
    let p = ifd0Start;
    [ifd0, exifIfd, gpsIfd].forEach(block => {
      if (!block.total) return;
      tiff.set(block.head, p); p += block.headSize;
      tiff.set(block.data, p); p += block.data.length;
    });
    return tiff;
  }

  // APP1 Exif 세그먼트: FF E1 · 길이(2) · 'Exif\0\0' · TIFF
  function buildApp1(dateStr, fix) {
    const tiff = buildTiff(dateStr, fix);
    const len = 2 + 6 + tiff.length;
    if (len > 0xFFFF) return null;
    const app1 = new Uint8Array(4 + 6 + tiff.length);
    app1[0] = 0xFF; app1[1] = 0xE1;
    app1[2] = (len >> 8) & 0xFF;
    app1[3] = len & 0xFF;
    app1.set([0x45, 0x78, 0x69, 0x66, 0, 0], 4); // 'Exif\0\0'
    app1.set(tiff, 10);
    return app1;
  }

  // SOI 직후에 APP1을 넣고, 원본에 있던 APP1은 걷어낸다(나머지 세그먼트·스캔 데이터는 그대로).
  function insertApp1(bytes, app1) {
    const n = bytes.length;
    const parts = [bytes.subarray(0, 2), app1];
    let i = 2;
    while (i + 3 < n) {
      if (bytes[i] !== 0xFF) break;
      const m = bytes[i + 1];
      if (m === 0xFF) { parts.push(bytes.subarray(i, i + 1)); i += 1; continue; }
      if (m === 0x01 || m === 0xD8 || (m >= 0xD0 && m <= 0xD7)) { parts.push(bytes.subarray(i, i + 2)); i += 2; continue; }
      if (m === 0xDA) break; // SOS — 이후는 그대로 복사
      const len = (bytes[i + 2] << 8) | bytes[i + 3];
      if (len < 2 || i + 2 + len > n) break;
      if (m !== 0xE1) parts.push(bytes.subarray(i, i + 2 + len));
      i += 2 + len;
    }
    parts.push(bytes.subarray(i));
    let total = 0;
    parts.forEach(part => { total += part.length; });
    const out = new Uint8Array(total);
    let pos = 0;
    parts.forEach(part => { out.set(part, pos); pos += part.length; });
    return out;
  }

  function blobBytes(blob) {
    if (blob.arrayBuffer) return blob.arrayBuffer().then(buf => new Uint8Array(buf));
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(new Uint8Array(fr.result));
      fr.onerror = () => reject(fr.error);
      fr.readAsArrayBuffer(blob);
    });
  }

  // JPEG Blob에 촬영 시각(+위치) EXIF를 붙여 새 Blob으로 돌려준다. 실패하면 원본 그대로.
  async function addJpegExif(blob, date, fix) {
    try {
      if (!blob || blob.type !== 'image/jpeg') return blob;
      const app1 = buildApp1(exifDate(date), fix || null);
      if (!app1) return blob;
      const bytes = await blobBytes(blob);
      if (bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) return blob;
      return new Blob([insertApp1(bytes, app1)], { type: 'image/jpeg' });
    } catch (e) {
      return blob;
    }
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
      navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
        .then(reg => { try { reg.update(); } catch (e) {} })
        .catch(() => {});
    });
  }

  function bind() {
    els.modeBtns.forEach(b => b.addEventListener('click', () => setMode(b.dataset.mode)));
    els.ratioChips.forEach(b => b.addEventListener('click', () => setRatio(b.dataset.ratio)));
    els.filterChips.forEach(b => b.addEventListener('click', () => setFilter(b.dataset.filter)));

    els.zoomBtns.forEach(b => b.addEventListener('click', () => {
      const lv = Number(b.dataset.zoom);
      if (!(lv > 0) || Math.abs(lv - state.zoom) < 0.001) return;
      buzz(6);
      applyZoom(lv).catch(() => {});
    }));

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
    if (els.btnGeo) els.btnGeo.addEventListener('click', toggleGeo);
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
    els.frame.addEventListener('pointerdown', handleStageTap);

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

  function initGeo() {
    if (!els.btnGeo) return;
    syncGeoUI();
    if (!geoSupported()) {
      els.btnGeo.disabled = true;
      els.btnGeo.title = '이 브라우저에서는 위치를 쓸 수 없어요';
      return;
    }
    if (loadGeoPref()) startGeoWatch();
  }

  function init() {
    setMode('photo');
    setFilter('plain');
    syncMicUI();
    applyFilter();
    updateZoomUI();
    initGeo();
    layout();
    bind();
    registerSW();
    startCamera();
  }

  init();
})();
