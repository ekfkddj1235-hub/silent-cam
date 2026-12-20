#!/usr/bin/env python3
"""무음캠 로컬 검증 — headless Chromium(가짜 카메라)으로 핵심 기능을 확인한다."""
import base64
import functools
import http.server
import io
import json
import os
import re
import socketserver
import sys
import threading
import time

from PIL import Image, ImageChops, ImageStat
from playwright.sync_api import sync_playwright
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SHOTS = os.path.join(ROOT, "docs")
TMP = "/tmp/silentcam-verify"
os.makedirs(SHOTS, exist_ok=True)
os.makedirs(TMP, exist_ok=True)

report = {"steps": [], "errors": [], "console": []}
DOWNLOAD_SEQ = 0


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


def expected_photo_dims(vw, vh, ratio, zoom=1.0):
    """사진은 크롭한 스트림 픽셀을 유지(최소 규격까지만 확대), 긴 변 1920px(1080p) 제한."""
    sw, sh = cropped(vw, vh, ratio)
    sw, sh = sw / zoom, sh / zoom
    k = max(1.0, RATIO_MIN[ratio] / max(sw, sh))
    w, h = sw * k, sh * k
    long = max(w, h)
    if long > 1920:
        w *= 1920 / long
        h *= 1920 / long
    return (round(w), round(h))


def expected_video_dims(vw, vh, ratio, zoom=1.0):
    """긴 변 1920px(1080p) 상한, 비율 크롭·디지털 배율 반영."""
    sw, sh = cropped(vw, vh, ratio)
    sw, sh = sw / zoom, sh / zoom
    long = max(sw, sh)
    k = max(1.0, RATIO_MIN[ratio] / long)
    if long * k > 1920:
        k = 1920 / long
    return (even(sw * k), even(sh * k))


def preview_scale(page):
    return page.evaluate(
        "() => { const s = getComputedStyle(document.querySelector('#preview')).transform;"
        " if (!s || s === 'none') return 1;"
        " return Math.abs(new DOMMatrixReadOnly(s).a); }"
    )


def mean_abs(a, b):
    st = ImageStat.Stat(ImageChops.difference(a, b))
    return sum(st.mean) / len(st.mean)


def zoom_state(page):
    return page.evaluate(
        """() => {
          const btns = [...document.querySelectorAll('#zoomChips .zoom-btn')];
          const s = getComputedStyle(document.querySelector('#preview')).transform;
          const t = document.querySelector('#preview').srcObject;
          const track = t ? t.getVideoTracks()[0] : null;
          let caps = null;
          try { caps = track && track.getCapabilities ? (track.getCapabilities().zoom || null) : null; } catch (e) {}
          return {
            all: btns.map(b => b.dataset.zoom),
            visible: btns.filter(b => !b.hidden).map(b => b.dataset.zoom),
            on: btns.filter(b => b.classList.contains('on')).map(b => b.dataset.zoom),
            mode: document.body.dataset.zoomMode,
            zoom: document.body.dataset.zoom,
            scale: (!s || s === 'none') ? 1 : Math.abs(new DOMMatrixReadOnly(s).a),
            calls: (window.__zoomCalls || []).map(c => ((c.advanced || [])[0] || {}).zoom),
            caps: caps,
          };
        }"""
    )


def grab_download(page, click_selector, timeout=25000):
    global DOWNLOAD_SEQ
    with page.expect_download(timeout=timeout) as info:
        page.click(click_selector)
    dl = info.value
    # 파일 이름은 초 단위라 같은 초에 두 번 저장하면 겹친다 — 저장 경로만 따로 번호를 붙인다.
    DOWNLOAD_SEQ += 1
    path = os.path.join(TMP, f"{DOWNLOAD_SEQ:02d}_{dl.suggested_filename}")
    dl.save_as(path)
    return {"name": dl.suggested_filename, "path": path, "size": os.path.getsize(path)}


GPS_LAT, GPS_LON, GPS_LAT_REF, GPS_LON_REF = 2, 4, 1, 3
EXIF_DATETIME_ORIGINAL = 0x9003
EXIF_DATETIME = 0x0132


def read_exif(path):
    """저장된 JPEG에서 IFD0 · Exif SubIFD · GPS IFD를 읽는다."""
    with Image.open(path) as im:
        ex = im.getexif()
        sub = ex.get_ifd(0x8769) if ex else {}
        gps = ex.get_ifd(0x8825) if ex else {}
        return dict(ex), dict(gps), dict(sub)


def to_float(value):
    try:
        return float(value)
    except (TypeError, ValueError):
        pass
    if isinstance(value, (tuple, list)) and len(value) == 2:
        return float(value[0]) / float(value[1]) if value[1] else 0.0
    raise ValueError(f"not a rational: {value!r}")


def rational_triplet(value):
    """PIL이 돌려주는 RATIONAL 3개(IFDRational 또는 (분자,분모) 나열)를 실수 3개로."""
    if value is None:
        return None
    vals = list(value)
    try:
        if len(vals) == 3:
            return [to_float(v) for v in vals]
        if len(vals) == 6:
            return [float(vals[i]) / float(vals[i + 1]) if vals[i + 1] else 0.0 for i in (0, 2, 4)]
    except (TypeError, ValueError):
        return None
    return None


def gps_ref(value):
    if isinstance(value, bytes):
        return value.decode("ascii", "ignore").strip("\x00")
    return str(value).strip("\x00")


def gps_degrees(gps, deg_tag, ref_tag):
    triplet = rational_triplet(gps.get(deg_tag))
    if not triplet:
        return None
    deg, minute, sec = triplet
    out = deg + minute / 60.0 + sec / 3600.0
    if gps_ref(gps.get(ref_tag)).upper() in ("S", "W"):
        out = -out
    return out


def app1_info(path):
    """SOI(FFD8) 직후에 APP1(FFE1) Exif 세그먼트가 오는지, 길이가 파일 범위 안인지 본다."""
    with open(path, "rb") as fh:
        head = fh.read(64)
    size = os.path.getsize(path)
    if len(head) < 12 or head[0:2] != b"\xff\xd8":
        return {"soi": head[0:2].hex()}
    if head[2:4] != b"\xff\xe1":
        return {"soi": "ffd8", "app1_first": False, "marker": head[2:4].hex()}
    length = (head[4] << 8) | head[5]
    return {
        "soi": "ffd8",
        "app1_first": True,
        "length": length,
        "exif_id": head[6:12].decode("ascii", "replace"),
        "segment_end": 2 + length,
        "file_size": size,
    }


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
            geolocation={"latitude": 36.019, "longitude": 129.343, "accuracy": 8},
            permissions=["geolocation"],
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

        # -------------------------------------------------- 배율(줌) 버튼
        zs = zoom_state(page)
        step("zoom chips present", zs["all"] == ["0.6", "1", "2", "3"], str(zs["all"]))
        step(
            "zoom default 1x · 0.6x hidden (no wide cam)",
            zs["on"] == ["1"] and "0.6" not in zs["visible"] and abs(zs["scale"] - 1) < 0.02,
            f"visible={zs['visible']} on={zs['on']} caps={zs['caps']}",
        )

        # 하드웨어 줌이 없는 기기(가짜 카메라)에서는 디지털 줌으로 동작한다.
        for lv in ("2", "3"):
            page.click(f'#zoomChips .zoom-btn[data-zoom="{lv}"]')
            page.wait_for_timeout(340)
            st = zoom_state(page)
            step(
                f"zoom {lv}x preview scale (digital fallback)",
                abs(st["scale"] - float(lv)) < 0.06 and st["mode"] == "digital" and st["zoom"] == lv + "x",
                f"scale={st['scale']:.3f} mode={st['mode']} zoom={st['zoom']}",
            )
        page.screenshot(path=os.path.join(SHOTS, "08-zoom-3x.png"))

        # 하드웨어 줌이 있으면 먼저 쓴다 (가짜 카메라에 줌 캡을 심어 확인).
        page.evaluate(
            """() => {
              const t = document.querySelector('#preview').srcObject.getVideoTracks()[0];
              window.__zoomCalls = [];
              t.getCapabilities = () => ({ zoom: { min: 1, max: 2, step: 0.1 } });
              t.applyConstraints = (c) => { window.__zoomCalls.push(c); return Promise.resolve(); };
            }"""
        )
        page.click('#zoomChips .zoom-btn[data-zoom="1"]')
        page.wait_for_timeout(260)
        page.click('#zoomChips .zoom-btn[data-zoom="2"]')
        page.wait_for_timeout(320)
        hw2 = zoom_state(page)
        step(
            "hardware zoom used first (2x, smooth steps)",
            bool(hw2["calls"]) and hw2["calls"][0] == 1 and hw2["calls"][-1] == 2
            and hw2["calls"] == sorted(hw2["calls"]) and len(set(hw2["calls"])) >= 3
            and hw2["mode"] == "hardware" and abs(hw2["scale"] - 1) < 0.02,
            f"calls={hw2['calls']} mode={hw2['mode']} scale={hw2['scale']:.3f}",
        )

        # 기기 최대(2x)를 넘는 3x는 하드웨어 2x + 디지털 1.5x로 채운다.
        page.click('#zoomChips .zoom-btn[data-zoom="3"]')
        page.wait_for_timeout(320)
        hw3 = zoom_state(page)
        step(
            "3x beyond hardware max → hw 2x + digital 1.5x",
            hw3["calls"][-1] == 2 and hw3["mode"] == "hybrid" and abs(hw3["scale"] - 1.5) < 0.06,
            f"calls={hw3['calls']} mode={hw3['mode']} scale={hw3['scale']:.3f}",
        )

        # 1 미만(광각) 줌을 지원하는 기기에서만 0.6x가 나온다.
        page.evaluate(
            """() => {
              const t = document.querySelector('#preview').srcObject.getVideoTracks()[0];
              window.__zoomCalls = [];
              t.getCapabilities = () => ({ zoom: { min: 0.5, max: 8, step: 0.1 } });
            }"""
        )
        page.click('#zoomChips .zoom-btn[data-zoom="1"]')
        page.wait_for_timeout(320)
        wide = zoom_state(page)
        step("0.6x chip appears on wide camera", "0.6" in wide["visible"], str(wide["visible"]))
        page.click('#zoomChips .zoom-btn[data-zoom="0.6"]')
        page.wait_for_timeout(320)
        wide06 = zoom_state(page)
        step(
            "0.6x wide zoom applied",
            wide06["on"] == ["0.6"] and wide06["calls"][-1] == 0.6 and abs(wide06["scale"] - 1) < 0.02,
            f"on={wide06['on']} calls={wide06['calls']} mode={wide06['mode']}",
        )

        # 심은 캡을 걺어 실제 기기 상태로 돌리고 1x로 복귀
        page.evaluate(
            """() => {
              const t = document.querySelector('#preview').srcObject.getVideoTracks()[0];
              delete t.getCapabilities;
              delete t.applyConstraints;
            }"""
        )
        page.click('#zoomChips .zoom-btn[data-zoom="1"]')
        page.wait_for_timeout(350)
        back = zoom_state(page)
        step(
            "back to 1x after caps removed",
            back["mode"] == "off" and "0.6" not in back["visible"] and abs(back["scale"] - 1) < 0.02,
            f"mode={back['mode']} visible={back['visible']} scale={back['scale']:.3f}",
        )

        # 화면 탭 → 포커스 링 표시 + pointsOfInterest · single-shot 적용
        page.evaluate(
            """() => {
              const t = document.querySelector('#preview').srcObject.getVideoTracks()[0];
              window.__focusCalls = [];
              t.getCapabilities = () => ({ focusMode: ['continuous', 'single-shot'] });
              t.applyConstraints = (c) => { window.__focusCalls.push(c); return Promise.resolve(); };
            }"""
        )
        fb = frame_box(page)
        page.mouse.click(fb["x"] + fb["w"] / 2, fb["y"] + fb["h"] / 2)
        page.wait_for_timeout(180)
        focus = page.evaluate(
            """() => { const r = document.querySelector('#focusRing'); const b = r.getBoundingClientRect();
                 const f = document.querySelector('#frame').getBoundingClientRect();
                 return {on: r.classList.contains('on'), cx: b.x + b.width / 2 - f.x, cy: b.y + b.height / 2 - f.y,
                         w: f.width, h: f.height}; }"""
        )
        fcall = page.evaluate("() => (window.__focusCalls || [])[0] || null")
        adv = ((fcall or {}).get("advanced") or [{}])[0]
        poi = (adv.get("pointsOfInterest") or [{}])[0]
        step(
            "tap shows focus ring · applies pointsOfInterest + single-shot",
            focus["on"] and abs(focus["cx"] - focus["w"] / 2) < 3 and abs(focus["cy"] - focus["h"] / 2) < 3
            and adv.get("focusMode") == "single-shot"
            and abs(poi.get("x", -1) - 0.5) < 0.02 and abs(poi.get("y", -1) - 0.5) < 0.02,
            f"ring={ {k: (round(v, 1) if isinstance(v, float) else v) for k, v in focus.items()} } adv={adv}",
        )
        page.evaluate(
            """() => {
              const t = document.querySelector('#preview').srcObject.getVideoTracks()[0];
              delete t.getCapabilities;
              delete t.applyConstraints;
            }"""
        )
        page.wait_for_timeout(1300)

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

        # -------------------------------------------------- 사진 위치(EXIF GPS) · 촬영 시각
        geo0 = page.evaluate(
            """() => { const b = document.querySelector('#btnGeo');
                 return b ? {btn: true, on: document.body.dataset.geo,
                             pressed: b.getAttribute('aria-pressed'), label: b.innerText.trim()} : {btn: false}; }"""
        )
        step(
            "location toggle present · default off",
            geo0.get("btn") and geo0.get("on") == "0" and geo0.get("pressed") == "false",
            str(geo0),
        )

        # 위치 OFF 사진 — 촬영 시각은 들어가고 GPS 태그는 없어야 한다.
        off1 = grab_download(page, "#btnShutter")
        ex0, gps0, sub0 = read_exif(off1["path"])
        dt0 = sub0.get(EXIF_DATETIME_ORIGINAL) or ex0.get(EXIF_DATETIME)
        step(
            "exif DateTimeOriginal written",
            isinstance(dt0, str) and bool(re.match(r"^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$", dt0)),
            f"DateTimeOriginal={dt0!r}",
        )
        step(
            "location OFF → JPEG has no GPS tags",
            not gps0 or (GPS_LAT not in gps0 and GPS_LON not in gps0),
            f"gps keys={sorted(gps0.keys())}",
        )

        # 위치 ON — 가짜 위치(36.019, 129.343)가 실제 JPEG에 들어가는지 PIL로 확인
        page.click("#btnGeo")
        try:
            page.wait_for_function(
                "() => document.body.dataset.geo === '1' && document.body.dataset.geoFix === '1'",
                timeout=15000,
            )
            fix_ok = True
        except Exception:  # noqa: BLE001
            fix_ok = False
        page.wait_for_timeout(300)
        geo_ui = page.evaluate(
            """() => { const b = document.querySelector('#btnGeo');
                 return {on: document.body.dataset.geo, fix: document.body.dataset.geoFix,
                         pressed: b.getAttribute('aria-pressed'), cls: b.className}; }"""
        )
        step("location ON gets a fix", fix_ok and geo_ui["pressed"] == "true" and "on" in geo_ui["cls"], str(geo_ui))
        page.screenshot(path=os.path.join(SHOTS, "09-location-on.png"))

        on1 = grab_download(page, "#btnShutter")
        ex1, gps1, sub1 = read_exif(on1["path"])
        lat1 = gps_degrees(gps1, GPS_LAT, GPS_LAT_REF)
        lon1 = gps_degrees(gps1, GPS_LON, GPS_LON_REF)
        step(
            "GPS latitude in saved JPEG (36.019)",
            lat1 is not None and abs(lat1 - 36.019) < 3e-4,
            f"lat={lat1} ref={gps_ref(gps1.get(GPS_LAT_REF))!r} raw={gps1.get(GPS_LAT)}",
        )
        step(
            "GPS longitude in saved JPEG (129.343)",
            lon1 is not None and abs(lon1 - 129.343) < 3e-4,
            f"lon={lon1} ref={gps_ref(gps1.get(GPS_LON_REF))!r} raw={gps1.get(GPS_LON)}",
        )
        step(
            "GPS refs N/E · altitude tag present",
            gps_ref(gps1.get(GPS_LAT_REF)).upper() == "N"
            and gps_ref(gps1.get(GPS_LON_REF)).upper() == "E"
            and 5 in gps1,
            f"gps={ {k: v for k, v in gps1.items()} }"[:220],
        )
        dt1 = sub1.get(EXIF_DATETIME_ORIGINAL)
        step(
            "location photo keeps DateTimeOriginal",
            isinstance(dt1, str) and bool(re.match(r"^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$", dt1)),
            f"DateTimeOriginal={dt1!r}",
        )

        # 바이너리 구조: SOI 바로 뒤 APP1 Exif, 세그먼트 길이가 파일 안에 들어감
        app1 = app1_info(on1["path"])
        step(
            "EXIF APP1 sits right after SOI with valid length",
            app1.get("app1_first") and app1.get("exif_id") == "Exif\x00\x00"
            and 2 + app1.get("length", 0) <= app1.get("file_size", 0),
            str(app1),
        )
        on_im = Image.open(on1["path"])
        step(
            "EXIF photo keeps original pixels",
            on_im.size == expected_photo_dims(vinfo["w"], vinfo["h"], "9:16")
            and Image.open(off1["path"]).size == on_im.size,
            f"{on_im.size} vs off {Image.open(off1['path']).size}",
        )
        report.setdefault("exif", {})["app1"] = app1
        report["exif"] = {
            "off": {"gps": sorted(gps0.keys()), "datetime": str(dt0)},
            "on": {"lat": lat1, "lon": lon1, "datetime": str(dt1),
                   "gps_tags": sorted(gps1.keys())},
        }

        # 개인정보 — 저장소에는 좌표가 없고 스위치 상태만
        priv = page.evaluate(
            """() => { const all = {};
                 for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); all[k] = localStorage.getItem(k); }
                 return {all, geo: localStorage.getItem('silentcam.geo')}; }"""
        )
        blob_txt = json.dumps(priv["all"], ensure_ascii=False)
        step(
            "only the on/off switch is stored (no coordinates)",
            priv["geo"] == "1" and "36.019" not in blob_txt and "129.343" not in blob_txt,
            str(priv["all"]),
        )

        # 위치 OFF로 되돌리면 다음 사진에는 GPS가 빠진다.
        page.click("#btnGeo")
        page.wait_for_timeout(400)
        off_ui = page.evaluate(
            """() => ({on: document.body.dataset.geo, fix: document.body.dataset.geoFix,
                         geo: localStorage.getItem('silentcam.geo'), cls: document.querySelector('#btnGeo').className})"""
        )
        step("location OFF again", off_ui["on"] == "0" and off_ui["geo"] == "0" and "on" not in off_ui["cls"], str(off_ui))
        off2 = grab_download(page, "#btnShutter")
        ex2, gps2, sub2 = read_exif(off2["path"])
        step(
            "location OFF photo again has no GPS tags",
            not gps2 or (GPS_LAT not in gps2 and GPS_LON not in gps2),
            f"gps keys={sorted(gps2.keys())}",
        )

        # -------------------------------------------------- 저장 결과에 배율 반영
        # 가짜 카메라 화면은 거의 단색이라 크롭을 픽셀로 확인할 수 없다. 프리뷰에 1080p(1920×1080) 크기의
        # 알려진 무지개 패턴을 잠시 물려 1x·3x 를 촬영하고, 3x가 1x의 중앙 1/3 크롭인지 비교한다.
        pattern = page.evaluate(
            """() => {
              const v = document.querySelector('#preview');
              window.__origStream = v.srcObject;
              const c = document.createElement('canvas');
              c.width = 1920; c.height = 1080;
              const x = c.getContext('2d');
              const g = x.createLinearGradient(0, 0, c.width, c.height);
              g.addColorStop(0, '#1030ff'); g.addColorStop(0.5, '#20ff60'); g.addColorStop(1, '#ff2820');
              x.fillStyle = g; x.fillRect(0, 0, c.width, c.height);
              x.fillStyle = '#ffffff';
              [[0.1, 0.1], [0.9, 0.9]].forEach(pt => {
                x.beginPath(); x.arc(c.width * pt[0], c.height * pt[1], 90, 0, Math.PI * 2); x.fill();
              });
              x.fillStyle = '#000000';
              x.fillRect(c.width / 2 - 120, c.height / 2 - 120, 240, 240);
              window.__patternStream = c.captureStream(30);
              v.srcObject = window.__patternStream;
              v.muted = true;
              v.play().catch(() => {});
              return {w: c.width, h: c.height};
            }"""
        )
        try:
            page.wait_for_function(
                "() => { const v = document.querySelector('#preview');"
                " return v.videoWidth === 1920 && v.videoHeight === 1080; }",
                timeout=10000,
            )
            pattern_ok = True
        except Exception:  # noqa: BLE001
            pattern_ok = False
        step("test pattern attached to preview", pattern_ok, str(pattern))
        page.wait_for_timeout(600)

        pz1 = grab_download(page, "#btnShutter")
        page.click('#zoomChips .zoom-btn[data-zoom="3"]')
        page.wait_for_timeout(340)
        pz3 = grab_download(page, "#btnShutter")
        i1 = Image.open(pz1["path"]).convert("RGB")
        i3 = Image.open(pz3["path"]).convert("RGB")
        w1, h1 = i1.size
        want3 = expected_photo_dims(vinfo["w"], vinfo["h"], "9:16", 3.0)
        ref = i1.crop((w1 // 3, h1 // 3, w1 - w1 // 3, h1 - h1 // 3)).resize(i3.size, Image.BICUBIC)
        d_crop = mean_abs(ref, i3)
        d_full = mean_abs(i1.resize(i3.size, Image.BICUBIC), i3)
        step(
            "photo 3x saves center crop",
            i3.size == want3 and d_crop < 12 and d_crop * 3 < d_full,
            f"{i1.size}→{i3.size} want {want3} crop-diff={d_crop:.1f} full-diff={d_full:.1f}",
        )
        report["zoom_photo"] = {"one": list(i1.size), "three": list(i3.size),
                                "crop_diff": round(d_crop, 2), "full_diff": round(d_full, 2)}

        # 3x 동영상도 같은 크롭으로 담기는지 — 같은 프레임을 녹화해 중간 프레임과 비교한다.
        page.click('.seg-btn[data-mode="video"]')
        page.wait_for_timeout(220)
        page.click("#btnShutter")
        page.wait_for_timeout(1700)
        vz3 = grab_download(page, "#btnShutter")
        page.click('.seg-btn[data-mode="photo"]')
        page.wait_for_timeout(200)
        vframe = page.evaluate(
            """async ({b64, mime}) => {
              const bin = atob(b64);
              const arr = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
              const u = URL.createObjectURL(new Blob([arr], {type: mime}));
              const v = document.createElement('video');
              v.muted = true; v.preload = 'auto'; v.src = u;
              await new Promise((res) => { v.onloadeddata = res; v.onerror = res; setTimeout(res, 8000); });
              try { v.currentTime = 0.4; } catch (e) {}
              await new Promise((res) => { v.onseeked = res; setTimeout(res, 2500); });
              const c = document.createElement('canvas');
              c.width = v.videoWidth; c.height = v.videoHeight;
              c.getContext('2d').drawImage(v, 0, 0);
              const out = {w: c.width, h: c.height, url: c.toDataURL('image/png')};
              URL.revokeObjectURL(u);
              return out;
            }""",
            {
                "b64": base64.b64encode(open(vz3["path"], "rb").read()).decode(),
                "mime": "video/mp4" if vz3["name"].endswith("mp4") else "video/webm",
            },
        )
        vimg = Image.open(io.BytesIO(base64.b64decode(vframe["url"].split(",", 1)[1]))).convert("RGB")
        d_video = mean_abs(vimg, i3)
        wantv3 = expected_video_dims(vinfo["w"], vinfo["h"], "9:16", 3.0)
        step(
            "video 3x records center crop",
            (vframe["w"], vframe["h"]) == wantv3 and d_video < 22,
            f"{vframe['w']}x{vframe['h']} want {wantv3} diff-vs-3x-photo={d_video:.1f}",
        )
        report["zoom_video"] = {"dims": [vframe["w"], vframe["h"]], "diff": round(d_video, 2)}

        # 프리뷰를 원래 카메라로 돌리고 1x 복귀
        page.evaluate(
            """() => {
              const v = document.querySelector('#preview');
              v.srcObject = window.__origStream;
              v.play().catch(() => {});
              if (window.__patternStream) window.__patternStream.getTracks().forEach(t => t.stop());
            }"""
        )
        page.click('#zoomChips .zoom-btn[data-zoom="1"]')
        page.wait_for_timeout(600)
        step(
            "camera preview restored at 1x",
            abs(preview_scale(page) - 1) < 0.02
            and page.evaluate("() => document.querySelector('#preview').videoWidth") == vinfo["w"],
            f"scale={preview_scale(page):.3f}",
        )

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
              window.__mrStreams = [];
              const Orig = window.MediaRecorder;
              function Wrapped(stream, opts) {
                window.__mrOpts.push(opts ? JSON.parse(JSON.stringify(opts)) : null);
                window.__mrStreams.push({opts: opts ? JSON.parse(JSON.stringify(opts)) : null,
                  tracks: stream.getTracks().map(t => ({kind: t.kind, id: t.id}))});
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
            vid["size"] > 15000 and ext in ("mp4", "webm") and bps == 8000000,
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

        # 마이크를 끄고 '전체' 비율(스트림 비율과 일치)에서는 캔버스 리드로우 없이 카메라 스트림을 그대로 녹화하는지 확인
        page.click("#btnMic")
        page.wait_for_timeout(350)
        page.click('.chip[data-ratio="full"]')
        page.wait_for_timeout(350)
        page.evaluate("() => { window.__mrStreams = []; }")
        page.click("#btnShutter")
        page.wait_for_timeout(1800)
        vid3 = grab_download(page, "#btnShutter")
        mr3 = page.evaluate("() => window.__mrStreams || []")
        cam_id = page.evaluate("() => document.querySelector('#preview').srcObject.getVideoTracks()[0].id")
        direct_tracks = (mr3[0]["tracks"] if mr3 else [])
        direct_track = direct_tracks[0]["id"] if direct_tracks else None
        ext3 = vid3["name"].rsplit(".", 1)[-1]
        b64_3 = base64.b64encode(open(vid3["path"], "rb").read()).decode()
        vmeta3 = page.evaluate(
            """async ({b64data, mime}) => {
              const bin = atob(b64data);
              const arr = new Uint8Array(bin.length);
              for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
              const url = URL.createObjectURL(new Blob([arr], {type: mime}));
              const v = document.createElement('video');
              v.muted = true; v.preload = 'metadata'; v.src = url;
              await new Promise((res) => { v.onloadedmetadata = res; v.onerror = res; setTimeout(res, 5000); });
              const out = {w: v.videoWidth, h: v.videoHeight, d: v.duration};
              URL.revokeObjectURL(url);
              return out;
            }""",
            {"b64data": b64_3, "mime": "video/mp4" if ext3 == "mp4" else "video/webm"},
        )
        step(
            "full ratio records camera stream directly (no canvas re-draw)",
            direct_track == cam_id and len(direct_tracks) == 1 and vid3["size"] > 8000
            and (vmeta3["w"], vmeta3["h"]) == (vinfo["w"], vinfo["h"]),
            f"track={direct_track} cam={cam_id} tracks={direct_tracks} dims={vmeta3['w']}x{vmeta3['h']} size={vid3['size']}",
        )
        report["direct_video"] = {"tracks": direct_tracks, "dims": [vmeta3["w"], vmeta3["h"]], "size": vid3["size"]}
        page.click('.chip[data-ratio="9:16"]')
        page.wait_for_timeout(300)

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

        # 캐시 갱신 — 홈 화면 앱도 새 버전을 받도록 ?v=5 · CACHE silent-cam-v5
        cachev = page.evaluate(
            """async () => {
              const html = await (await fetch('./index.html', {cache: 'no-store'})).text();
              const sw = await (await fetch('./sw.js', {cache: 'no-store'})).text();
              const pick = (re) => { const m = html.match(re); return m ? m[1] : null; };
              return {css: pick(/style\\.css\\?v=(\\d+)/), app: pick(/app\\.js\\?v=(\\d+)/),
                      cache: (sw.match(/silent-cam-v(\\d+)/) || [])[1]};
            }"""
        )
        step("cache version bumped (?v=5 · silent-cam-v5)", cachev == {"css": "5", "app": "5", "cache": "5"}, str(cachev))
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

        # 배율 바: 프레임 안, 셔터 위쪽, 화면 밖으로 넘치지 않음
        zb = page.evaluate(
            """() => { const z = document.querySelector('#zoomChips').getBoundingClientRect();
                 const f = document.querySelector('#frame').getBoundingClientRect();
                 const s = document.querySelector('#btnShutter').getBoundingClientRect();
                 return {x: z.x, right: z.right, w: z.width, zbottom: z.bottom,
                         fx: f.x, fright: f.right, fw: f.width, stop: s.top, iw: window.innerWidth}; }"""
        )
        step(
            "zoom bar inside frame · above shutter (390)",
            zb["x"] >= zb["fx"] - 1 and zb["right"] <= zb["fright"] + 1
            and zb["w"] <= zb["fw"] and zb["zbottom"] <= zb["stop"] and zb["right"] <= zb["iw"],
            " ".join(f"{k}={round(v, 1)}" for k, v in zb.items()),
        )

        # 위치 토글: 상단 바 안, 도움말 버튼과 겹치지 않고 화면 밖으로 나가지 않음
        page.click("#btnGeo")
        page.wait_for_timeout(500)
        geo_bar = page.evaluate(
            """() => { const b = document.querySelector('#btnGeo').getBoundingClientRect();
                 const h = document.querySelector('#btnHelp').getBoundingClientRect();
                 const m = document.querySelector('#metaInfo').getBoundingClientRect();
                 return {x: b.x, right: b.right, y: b.y, w: b.width, h: b.height,
                         hLeft: h.left, mRight: m.right, iw: window.innerWidth, ih: window.innerHeight}; }"""
        )
        step(
            "location toggle on top bar (390)",
            geo_bar["x"] >= 0 and geo_bar["right"] <= geo_bar["hLeft"] + 0.5
            and geo_bar["w"] >= 24 and geo_bar["y"] >= 0 and geo_bar["w"] <= geo_bar["iw"],
            " ".join(f"{k}={round(v, 1)}" for k, v in geo_bar.items()),
        )
        page.click("#btnGeo")
        page.wait_for_timeout(300)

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
        zsmall = page.evaluate(
            """() => { const z = document.querySelector('#zoomChips').getBoundingClientRect();
                 const f = document.querySelector('#frame').getBoundingClientRect();
                 return {x: z.x, right: z.right, w: z.width, fx: f.x, fright: f.right, fw: f.width, iw: window.innerWidth}; }"""
        )
        step(
            "zoom bar fits 360px screen",
            zsmall["x"] >= zsmall["fx"] - 1 and zsmall["right"] <= zsmall["fright"] + 1
            and zsmall["w"] <= zsmall["fw"] and zsmall["right"] <= zsmall["iw"],
            " ".join(f"{k}={round(v, 1)}" for k, v in zsmall.items()),
        )
        # 광각(0.6x)까지 4칸이 나오는 기기에서도 360px 에서 넘치지 않는지
        zsmall4 = page.evaluate(
            """() => { const b = document.querySelector('#zoomChips .zoom-btn[data-zoom=\"0.6\"]');
                 const was = b.hidden; b.hidden = false;
                 const z = document.querySelector('#zoomChips').getBoundingClientRect();
                 const f = document.querySelector('#frame').getBoundingClientRect();
                 b.hidden = was;
                 return {x: z.x, right: z.right, w: z.width, fx: f.x, fright: f.right, fw: f.width, iw: window.innerWidth}; }"""
        )
        step(
            "zoom bar fits 360px with all 4 chips",
            zsmall4["x"] >= zsmall4["fx"] - 1 and zsmall4["right"] <= zsmall4["fright"] + 1
            and zsmall4["w"] <= zsmall4["fw"],
            " ".join(f"{k}={round(v, 1)}" for k, v in zsmall4.items()),
        )
        page.screenshot(path=os.path.join(SHOTS, "07-small-screen.png"))
        geo_small = page.evaluate(
            """() => { const b = document.querySelector('#btnGeo').getBoundingClientRect();
                 const h = document.querySelector('#btnHelp').getBoundingClientRect();
                 return {x: b.x, right: b.right, w: b.width, hLeft: h.left, iw: window.innerWidth}; }"""
        )
        step(
            "location toggle fits 360px top bar",
            geo_small["x"] >= 0 and geo_small["right"] <= geo_small["hLeft"] + 0.5
            and geo_small["w"] >= 22 and geo_small["right"] <= geo_small["iw"],
            " ".join(f"{k}={round(v, 1)}" for k, v in geo_small.items()),
        )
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
