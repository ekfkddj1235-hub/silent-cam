#!/usr/bin/env python3
"""2K(1440×2560) 스트림일 때 사진·영상이 2K로 저장되는지 확인하는 보조 검증.

헤드리스 크로미움의 가짜 카메라는 파일 피드를 받지 못하므로, 실제 4K 스트림을 연 뒤
videoWidth/videoHeight만 1440×2560으로 바꿔 2K 기기의 동작(크기 계산·캔버스·인코딩)을 확인한다.

사용법: python3 tests/qhd_check.py
"""
import base64
import functools
import http.server
import os
import socketserver
import threading

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
TMP = "/tmp/silentcam-qhd"
os.makedirs(TMP, exist_ok=True)


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".webmanifest": "application/manifest+json",
        ".js": "text/javascript",
        ".css": "text/css",
    }

    def log_message(self, *args):
        pass


class Server(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True


def start_server():
    handler = functools.partial(Handler, directory=ROOT)
    httpd = Server(("127.0.0.1", 0), handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    return httpd, httpd.server_address[1]


def grab(page, selector, name):
    with page.expect_download(timeout=40000) as info:
        page.click(selector)
    dl = info.value
    path = os.path.join(TMP, name)
    dl.save_as(path)
    return path, dl.suggested_filename


def main():
    httpd, port = start_server()
    ok_all = True
    with sync_playwright() as p:
        browser = p.chromium.launch(args=[
            "--use-fake-device-for-media-stream",
            "--use-fake-ui-for-media-stream",
            "--autoplay-policy=no-user-gesture-required",
        ])
        ctx = browser.new_context(viewport={"width": 390, "height": 844}, accept_downloads=True, locale="ko-KR")
        page = ctx.new_page()
        errors = []
        page.on("console", lambda m: errors.append(m.text) if m.type == "error" else None)
        page.on("pageerror", lambda e: errors.append(str(e)))
        page.goto(f"http://127.0.0.1:{port}/", wait_until="load")
        page.wait_for_function(
            "() => { const v=document.querySelector('#preview'); return v && v.videoWidth>0 && v.readyState>=2; }",
            timeout=20000,
        )
        real = page.evaluate("() => { const v=document.querySelector('#preview'); return [v.videoWidth,v.videoHeight]; }")
        print("actual stream:", real)

        # 2K 세로(1440×2560) 기기로 보이게 한다.
        page.evaluate(
            """() => {
              const v = document.querySelector('#preview');
              Object.defineProperty(v, 'videoWidth', {configurable: true, get: () => 1440});
              Object.defineProperty(v, 'videoHeight', {configurable: true, get: () => 2560});
              window.dispatchEvent(new Event('resize'));
            }"""
        )
        page.wait_for_timeout(500)
        meta = page.inner_text("#metaInfo")
        print("meta:", meta)
        ok_all &= "2K" in meta and "1440×2560" in meta

        path, name = grab(page, "#btnShutter", "photo.jpg")
        im = Image.open(path)
        size = os.path.getsize(path)
        print("photo:", name, im.size, size, "B")
        ok_all &= im.size == (1440, 2560)

        page.click('.seg-btn[data-mode="video"]')
        page.wait_for_timeout(300)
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
        path, name = grab(page, "#btnShutter", "video.mp4")
        fsize = os.path.getsize(path)
        opts = page.evaluate("() => window.__mrOpts || []")
        print("recorder opts:", opts)
        ok_all &= bool(opts) and (opts[0] or {}).get("videoBitsPerSecond") == 16000000
        info = page.evaluate(
            """async ({b64, mime}) => {
              const bin=atob(b64); const arr=new Uint8Array(bin.length);
              for (let i=0;i<bin.length;i++) arr[i]=bin.charCodeAt(i);
              const u=URL.createObjectURL(new Blob([arr],{type:mime}));
              const v=document.createElement('video'); v.muted=true; v.preload='metadata'; v.src=u;
              await new Promise(r=>{ v.onloadedmetadata=r; v.onerror=r; setTimeout(r,8000); });
              const o={w:v.videoWidth,h:v.videoHeight,d:v.duration}; URL.revokeObjectURL(u); return o;
            }""",
            {"b64": base64.b64encode(open(path, "rb").read()).decode(),
             "mime": "video/mp4" if name.endswith("mp4") or name.endswith("m4v") else "video/webm"},
        )
        mbps = round(fsize * 8 / max(info["d"], 0.1) / 1e6, 2) if info["d"] else 0
        print("video:", name, fsize, "B", info, "≈", mbps, "Mbps")
        ok_all &= (info["w"], info["h"]) == (1440, 2560)
        ok_all &= len(errors) == 0
        if errors:
            print("console errors:", errors[:5])

        # 16Mbps가 거부되는 기기에서 10Mbps로 내려서 녹화되는지
        page.evaluate(
            """() => {
              window.__mrOpts = [];
              const Orig = window.MediaRecorder;
              function Wrapped(stream, opts) {
                window.__mrOpts.push(opts ? JSON.parse(JSON.stringify(opts)) : null);
                if (opts && opts.videoBitsPerSecond && opts.videoBitsPerSecond > 10000000) {
                  throw new DOMException('unsupported bitrate', 'NotSupportedError');
                }
                return new Orig(stream, opts);
              }
              Wrapped.isTypeSupported = Orig.isTypeSupported.bind(Orig);
              window.MediaRecorder = Wrapped;
            }"""
        )
        page.click("#btnShutter")
        page.wait_for_timeout(1800)
        try:
            with page.expect_download(timeout=40000) as info:
                page.click("#btnShutter")
            fb = info.value
            fbpath = os.path.join(TMP, "fallback_video.mp4")
            fb.save_as(fbpath)
            fopts = page.evaluate("() => window.__mrOpts || []")
            print("fallback opts:", fopts, "file:", fb.suggested_filename, os.path.getsize(fbpath), "B")
            used = [(o or {}).get("videoBitsPerSecond") for o in fopts]
            ok_all &= 16000000 in used and 10000000 in used and os.path.getsize(fbpath) > 5000
            finfo = page.evaluate(
                """async ({b64, mime}) => {
                  const bin=atob(b64); const arr=new Uint8Array(bin.length);
                  for (let i=0;i<bin.length;i++) arr[i]=bin.charCodeAt(i);
                  const u=URL.createObjectURL(new Blob([arr],{type:mime}));
                  const v=document.createElement('video'); v.muted=true; v.preload='metadata'; v.src=u;
                  await new Promise(r=>{ v.onloadedmetadata=r; v.onerror=r; setTimeout(r,8000); });
                  const o={w:v.videoWidth,h:v.videoHeight,d:v.duration}; URL.revokeObjectURL(u); return o;
                }""",
                {"b64": base64.b64encode(open(fbpath, "rb").read()).decode(),
                 "mime": "video/mp4" if fb.suggested_filename.endswith("mp4") else "video/webm"},
            )
            print("fallback video dims:", finfo)
        except Exception as exc:  # noqa: BLE001
            print("fallback failed:", exc)
            ok_all = False
        try:
            thumb = page.evaluate("() => { const i=document.querySelector('#lastThumb'); return i.naturalWidth; }")
            print("thumb width:", thumb)
        except Exception:  # noqa: BLE001
            pass
        ctx.close()
        browser.close()
    httpd.shutdown()
    print("2K RESULT:", "PASS" if ok_all else "FAIL")
    return 0 if ok_all else 1


if __name__ == "__main__":
    raise SystemExit(main())
