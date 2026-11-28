#!/usr/bin/env python3
"""무음캠 로컬 검증 — headless Chromium(가짜 카메라)으로 핵심 기능을 확인한다."""
import base64
import functools
import http.server
import json
import os
import socketserver
import sys
import threading
import time

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, "docs")
TMP = "/tmp/silentcam-verify"
os.makedirs(SHOTS, exist_ok=True)
os.makedirs(TMP, exist_ok=True)

report = {"steps": [], "errors": [], "console": []}


def step(name, ok, detail=""):
    report["steps"].append({"name": name, "ok": bool(ok), "detail": detail})
    print(("PASS " if ok else "FAIL ") + name + (" — " + str(detail) if detail else ""))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".webmanifest": "application/manifest+json",
        ".js": "text/javascript",
        ".css": "text/css",
        ".png": "image/png",
    }

    def log_message(self, *args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def start_server(directory=ROOT):
    handler = functools.partial(Handler, directory=directory)
    httpd = Server(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]


def frame_box(page):
    return page.evaluate(
        "() => { const r = document.querySelector('#frame').getBoundingClientRect();"
        " return {x:r.x, y:r.y, w:r.width, h:r.height}; }"
    )


RATIO_AR = {"9:16": 9 / 16, "3:4": 3 / 4, "1:1": 1.0}
RATIO_MIN = {"9:16": 1920, "3:4": 1440, "1:1": 1080}


def cropped(vw, vh, ratio):
    ar = RATIO_AR[ratio]
    if vw / vh > ar:
        return vh * ar, float(vh)
    return float(vw), vw / ar


def even(n):
    v = round(n)
    return v + 1 if v % 2 else v


def expected_photo_dims(vw, vh, ratio):
    """사진은 크롭한 원본 픽셀을 유지(최소 규격까지만 확대), 긴 변 3840px 제한."""
    sw, sh = cropped(vw, vh, ratio)
    k = max(1.0, RATIO_MIN[ratio] / max(sw, sh))
    w, h = sw * k, sh * k
    long = max(w, h)
    if long > 3840:
        w *= 3840 / long
        h *= 3840 / long
    return (round(w), round(h))


def expected_video_dims(vw, vh, ratio):
    """2K(1440p) 스트림이면 9:16 1440×2560까지, 1080p면 1080×1920."""
    sw, sh = cropped(vw, vh, ratio)
    long = max(sw, sh)
    k = max(1.0, RATIO_MIN[ratio] / long)
    cap = 2560 if min(vw, vh) >= 1440 else max(RATIO_MIN[ratio], 1920)
    if long * k > cap:
        k = cap / long
    return (even(sw * k), even(sh * k))


def grab_download(page, click_selector, timeout=25000):
    with page.expect_download(timeout=timeout) as info:
        page.click(click_selector)
    dl = info.value
    path = os.path.join(TMP, dl.suggested_filename)
    dl.save_as(path)
    return {"name": dl.suggested_filename, "path": path, "size": os.path.getsize(path)}


def main():
    httpd, port = start_server()
    url = f"http://127.0.0.1:{port}/"
    print("serving", url)

    with sync_playwright() as p:
        browser = p.chromium.launch(
            args=[
                "--use-fake-device-for-media-stream",
                "--use-fake-ui-for-media-stream",
                "--autoplay-policy=no-user-gesture-required",
            ]
        )
        ctx = browser.new_context(
            viewport={"width": 390, "height": 844},
            device_scale_factor=2,
            is_mobile=True,
            has_touch=True,
            accept_downloads=True,
            locale="ko-KR",
        )
        page = ctx.new_page()

        console_errors = []
        page_errors = []
        page.on(
            "console",
            lambda m: console_errors.append(f"{m.type}: {m.text}") if m.type == "error" else None,
        )
        page.on("pageerror", lambda e: page_errors.append(str(e)))

        page.goto(url, wait_until="load")
        # 카메라 프리뷰
        try:
            page.wait_for_function(
                "() => { const v = document.querySelector('#preview');"
                " return !!v && v.videoWidth > 0 && v.readyState >= 2 && !v.paused; }",
                timeout=20000,
            )
            cam_ok = True
            vinfo = page.evaluate(
                "() => { const v=document.querySelector('#preview');"
                " return {w:v.videoWidth, h:v.videoHeight, paused:v.paused}; }"
            )
        except Exception as exc:  # noqa: BLE001
            cam_ok = False
            vinfo = str(exc)
        step("camera preview playing", cam_ok, vinfo)
        page.wait_for_timeout(700)

        # 9:16 기본 비율
        box = frame_box(page)
        ar = box["w"] / box["h"]
        step("default ratio 9:16", abs(ar - 9 / 16) < 0.02, f"{box['w']:.1f}x{box['h']:.1f} ar={ar:.3f}")
        page.screenshot(path=os.path.join(SHOTS, "01-photo-9x16.png"))

        # 비율 전환
        for ratio, expect_ar in [("1:1", 1.0), ("3:4", 3 / 4), ("9:16", 9 / 16)]:
            page.click(f'.chip[data-ratio="{ratio}"]')
            page.wait_for_timeout(320)
            b = frame_box(page)
            got = b["w"] / b["h"]
            step(f"ratio switch {ratio}", abs(got - expect_ar) < 0.02, f"ar={got:.3f} {b['w']:.1f}x{b['h']:.1f}")

        # 전체 비율 (카메라 화면 비율)
        page.click('.chip[data-ratio="full"]')
        page.wait_for_timeout(320)
        b = frame_box(page)
        vw, vh = vinfo["w"], vinfo["h"]
        step("ratio switch full", abs((b["w"] / b["h"]) - vw / vh) < 0.03, f"ar={b['w']/b['h']:.3f} cam={vw}x{vh}")
        page.click('.chip[data-ratio="9:16"]')
        page.wait_for_timeout(320)

        # 필터 · 밝기
        page.click('.chip[data-filter="warm"]')
        page.wait_for_timeout(150)
        fstyle = page.evaluate("() => document.querySelector('#preview').style.filter")
        step("filter applies to preview", "sepia" in fstyle, fstyle)
        page.fill("#brightness", "12") if False else page.evaluate(
            "() => { const el=document.querySelector('#brightness'); el.value='12';"
            " el.dispatchEvent(new Event('input',{bubbles:true})); }"
        )
        page.wait_for_timeout(120)
        fstyle2 = page.evaluate("() => document.querySelector('#preview').style.filter")
        step("brightness applies", "brightness(1.12)" in fstyle2, fstyle2)
        page.click('.chip[data-filter="plain"]')
        page.evaluate(
            "() => { const el=document.querySelector('#brightness'); el.value='0';"
            " el.dispatchEvent(new Event('input',{bubbles:true})); }"
        )

        # 사진 촬영 + 저장
        want = expected_photo_dims(vinfo["w"], vinfo["h"], "9:16")
        photo = grab_download(page, "#btnShutter")
        im = Image.open(photo["path"])
        step(
            "photo captured & saved",
            photo["size"] > 8000 and im.size == want,
            f"{photo['name']} {photo['size']}B {im.size} (stream {vinfo['w']}x{vinfo['h']}, want {want})",
        )
        report["photo"] = {"name": photo["name"], "size": photo["size"], "dims": im.size}

        page.wait_for_timeout(500)
        thumb_ok = page.evaluate(
            "() => { const img=document.querySelector('#lastThumb');"
            " return !img.hidden && img.naturalWidth > 0; }"
        )
        step("recent thumbnail shown", thumb_ok)

        # 1:1 사진 해상도 확인
        page.click('.chip[data-ratio="1:1"]')
        page.wait_for_timeout(300)
        want11 = expected_photo_dims(vinfo["w"], vinfo["h"], "1:1")
        photo2 = grab_download(page, "#btnShutter")
        im2 = Image.open(photo2["path"])
        step("photo 1:1 dims from stream", im2.size == want11, f"{im2.size} want {want11} {photo2['size']}B")
        page.click('.chip[data-ratio="9:16"]')
        page.wait_for_timeout(300)

        # 동영상 모드 (마이크 기본 꺼짐)
        page.click('.seg-btn[data-mode="video"]')
        page.wait_for_timeout(200)
        mode_ok = page.evaluate(
            "() => document.body.dataset.mode === 'video' && !document.querySelector('#btnMic').hidden"
        )
        step("video mode UI", mode_ok)

        # MediaRecorder에 넘긴 비트레이트 옵션을 기록해 두고 녹화한다.
        page.evaluate(
            """() => {
              window.__mrOpts = [];
              const Orig = window.MediaRecorder;
              function Wrapped(stream, opts) {
                window.__mrOpts.push(opts ? JSON.parse(JSON.stringify(opts)) : null);
                return new Orig(stream, opts);
              }
              Wrapped.isTypeSupported = Orig.isTypeSupported.bind(Orig);
              window.MediaRecorder = Wrapped;
            }"""
        )

        page.click("#btnShutter")
        page.wait_for_timeout(2600)
        timer_txt = page.inner_text("#recTime")
        badge_visible = page.evaluate("() => !document.querySelector('#recBadge').hidden")
        step("recording timer running", badge_visible and timer_txt.startswith("00:0"), timer_txt)
        page.screenshot(path=os.path.join(SHOTS, "02-recording.png"))

        vid = grab_download(page, "#btnShutter")
        ext = vid["name"].rsplit(".", 1)[-1]
        opts = page.evaluate("() => window.__mrOpts || []")
        bps = (opts[0] or {}).get("videoBitsPerSecond") if opts else None
        step(
            "video recorded & saved",
            vid["size"] > 15000 and ext in ("mp4", "webm") and bps == 16000000,
            f"{vid['name']} {vid['size']}B bitrate={bps} opts={opts}",
        )
        report["video"] = {"name": vid["name"], "size": vid["size"], "ext": ext}

        # 저장된 영상이 실제로 1080×1920 · 2초대로 담겼는지 브라우저로 다시 읽어 확인
        b64 = base64.b64encode(open(vid["path"], "rb").read()).decode()
        vmeta = page.evaluate(
            """async ({b64data, mime}) => {
              const bin = atob(b64data);
              const arr = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
              const url = URL.createObjectURL(new Blob([arr], {type: mime}));
              const v = document.createElement('video');
              v.muted = true; v.preload = 'metadata'; v.src = url;
              await new Promise((res) => {
                v.onloadedmetadata = res; v.onerror = res; setTimeout(res, 5000);
              });
              const out = {w: v.videoWidth, h: v.videoHeight, d: v.duration};
              URL.revokeObjectURL(url);
              return out;
            }""",
            {"b64data": b64, "mime": "video/mp4" if ext == "mp4" else "video/webm"},
        )
        step(
            "saved video is full quality",
            (vmeta["w"], vmeta["h"]) == expected_video_dims(vinfo["w"], vinfo["h"], "9:16"),
            f"{vmeta['w']}x{vmeta['h']} want {expected_video_dims(vinfo['w'], vinfo['h'], '9:16')} {vmeta['d']:.2f}s",
        )
        step(
            "saved video duration ~2s",
            1.3 <= (vmeta["d"] or 0) <= 4.5,
            f"{vmeta['d']:.2f}s",
        )

        # 마이크 켜고 짧게 녹화
        page.click("#btnMic")
        page.wait_for_timeout(700)
        mic_on = page.evaluate("() => document.querySelector('#btnMic').classList.contains('on')")
        step("mic toggles on", mic_on)
        page.click("#btnShutter")
        page.wait_for_timeout(1500)
        vid2 = grab_download(page, "#btnShutter")
        step("video with mic saved", vid2["size"] > 8000, f"{vid2['name']} {vid2['size']}B")

        # 카메라 전환
        page.click("#btnFlip")
        try:
            page.wait_for_function(
                "() => { const v=document.querySelector('#preview');"
                " return v.videoWidth > 0 && !v.paused && v.classList.contains('mirror'); }",
                timeout=15000,
            )
            flip_ok = True
        except Exception:  # noqa: BLE001
            flip_ok = False
        step("front camera flip (mirror)", flip_ok)
        page.screenshot(path=os.path.join(SHOTS, "03-front-camera.png"))
        page.click("#btnFlip")
        page.wait_for_timeout(900)

        page.click('.seg-btn[data-mode="photo"]')
        page.wait_for_timeout(200)

        # 최근 촬영 뷰어
        page.click("#btnGallery")
        page.wait_for_timeout(400)
        viewer_ok = page.evaluate(
            "() => !document.querySelector('#viewer').hidden &&"
            " document.querySelectorAll('.strip-item').length >= 3"
        )
        step("viewer opens with recent items", viewer_ok)
        page.screenshot(path=os.path.join(SHOTS, "04-viewer.png"))
        page.click("#btnSave")
        page.wait_for_timeout(600)
        page.click("#viewerClose")
        page.wait_for_timeout(300)

        # 도움말 시트
        page.click("#btnHelp")
        page.wait_for_timeout(350)
        page.screenshot(path=os.path.join(SHOTS, "05-help.png"))
        page.click("#helpClose")
        page.wait_for_timeout(200)

        # PWA: 매니페스트 · 서비스워커
        manifest = page.evaluate(
            "async () => { const r = await fetch('./manifest.webmanifest');"
            " const j = await r.json(); return {status: r.status, type: r.headers.get('content-type'), json: j}; }"
        )
        step(
            "manifest served",
            manifest["status"] == 200 and manifest["json"]["name"] and manifest["json"]["display"] == "standalone",
            f"{manifest['status']} {manifest['type']}",
        )
        try:
            page.wait_for_function(
                "async () => { const r = await navigator.serviceWorker.getRegistration();"
                " return !!r && !!r.active; }",
                timeout=15000,
            )
            sw_ok = True
        except Exception:  # noqa: BLE001
            sw_ok = False
        step("service worker active", sw_ok)

        # 레이아웃: 가로·세로 스크롤 없음 + 버튼 화면 안
        layout = page.evaluate(
            "() => { const de=document.documentElement, b=document.body;"
            " const r=document.querySelector('#btnShutter').getBoundingClientRect();"
            " return {sw:de.scrollWidth, iw:window.innerWidth, bsw:b.scrollWidth,"
            "  sh:de.scrollHeight, ih:window.innerHeight,"
            "  shutter:{x:r.x,y:r.y,w:r.width,h:r.height,bottom:r.bottom}}; }"
        )
        step(
            "no horizontal scroll",
            layout["sw"] <= layout["iw"] + 1 and layout["bsw"] <= layout["iw"] + 1,
            f"scrollWidth={layout['sw']} innerWidth={layout['iw']}",
        )
        step(
            "no vertical scroll",
            layout["sh"] <= layout["ih"] + 1,
            f"scrollHeight={layout['sh']} innerHeight={layout['ih']}",
        )
        sh_box = layout["shutter"]
        step(
            "shutter fully on screen",
            sh_box["bottom"] <= layout["ih"] and sh_box["x"] >= 0,
            f"y={sh_box['y']:.0f} bottom={sh_box['bottom']:.0f} h={layout['ih']}",
        )

        page.screenshot(path=os.path.join(SHOTS, "06-final.png"))

        # 작은 화면(360x640) 레이아웃 확인
        page.set_viewport_size({"width": 360, "height": 640})
        page.wait_for_timeout(600)
        small = page.evaluate(
            "() => ({sw:document.documentElement.scrollWidth, iw:window.innerWidth,"
            " sh:document.documentElement.scrollHeight, ih:window.innerHeight,"
            " b:document.querySelector('#btnShutter').getBoundingClientRect().bottom})"
        )
        step(
            "small screen 360x640 fits",
            small["sw"] <= small["iw"] + 1 and small["sh"] <= small["ih"] + 1 and small["b"] <= small["ih"],
            str(small),
        )
        page.screenshot(path=os.path.join(SHOTS, "07-small-screen.png"))
        page.set_viewport_size({"width": 390, "height": 844})
        page.wait_for_timeout(400)

        # GitHub Pages처럼 하위 경로(/silent-cam/)에서 열었을 때도 동작하는지
        httpd2, port2 = start_server(os.path.dirname(ROOT))
        sub = ctx.new_page()
        sub_errors = []
        sub.on("console", lambda m: sub_errors.append(f"{m.type}: {m.text}") if m.type == "error" else None)
        sub.on("pageerror", lambda e: sub_errors.append(str(e)))
        sub.goto(f"http://127.0.0.1:{port2}/silent-cam/", wait_until="load")
        try:
            sub.wait_for_function(
                "() => { const v = document.querySelector('#preview');"
                " return !!v && v.videoWidth > 0 && v.readyState >= 2; }"
                , timeout=20000)
            sub_ok = True
        except Exception:  # noqa: BLE001
            sub_ok = False
        sub_manifest = sub.evaluate(
            "async () => { const r = await fetch('./manifest.webmanifest'); return r.status; }"
        )
        step("works on /silent-cam/ subpath", sub_ok and sub_manifest == 200, f"manifest={sub_manifest} errors={sub_errors[:2]}")
        sub.close()
        httpd2.shutdown()

        report["console"] = console_errors
        report["pageerrors"] = page_errors
        step("no console errors", len(console_errors) == 0, console_errors[:5])
        step("no page errors", len(page_errors) == 0, page_errors[:5])

        ctx.close()
        browser.close()

    httpd.shutdown()
    ok = all(s["ok"] for s in report["steps"])
    report["all_passed"] = ok
    with open(os.path.join(ROOT, "docs", "verify-report.json"), "w", encoding="utf-8") as fh:
        json.dump(report, fh, ensure_ascii=False, indent=2)
    print("\nRESULT:", "ALL PASSED" if ok else "FAILURES PRESENT")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
