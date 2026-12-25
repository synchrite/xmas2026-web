/* XMAS 2026 for the web: the page.  It loads the program and its data, starts it in a worker on
   the first tap (that tap is also what lets the browser make sound), draws the program's screen
   from its shared memory, and turns keys, the mouse, taps and the on-screen buttons into what the
   program reads under DOS: a key queue, a table of held keys, and a mouse. */
"use strict";
(function () {
  const $ = (id) => document.getElementById(id);
  const app = $("app"), stage = $("stage"), canvas = $("screen"), ctx2d = canvas.getContext("2d", { alpha: false });
  const startBtn = $("start"), startMsg = $("startmsg"), pad = $("pad"), tools = $("tools");
  const q = new URLSearchParams(location.search);
  const touch = q.get("touch") === "1" || (q.get("touch") !== "0" && (matchMedia("(pointer: coarse)").matches || "ontouchstart" in window));
  let touchOn = touch;

  /* ---- cross-origin isolation (shared memory needs it): sw.js adds the headers ---- */
  const cannot = (why) => {
    startMsg.innerHTML = "This browser cannot run it here (" + why + ").<br>Open the page in Safari, Chrome or Firefox itself &mdash; not inside another app.";
    startMsg.style.fontSize = "14px";
  };
  const ss = { get: (k) => { try { return sessionStorage.getItem(k); } catch (e) { return null; } },   // private modes and locked-down browsers throw
               set: (k, v) => { try { sessionStorage.setItem(k, v); } catch (e) {} }, del: (k) => { try { sessionStorage.removeItem(k); } catch (e) {} } };
  if (!self.crossOriginIsolated) {
    const tries = +(ss.get("xmas-sw-tries") || 0);
    if (!("serviceWorker" in navigator) || !window.isSecureContext) { cannot("no service workers"); return; }
    if (tries >= 2) { ss.del("xmas-sw-tries"); cannot("no shared memory"); return; }
    startMsg.textContent = "getting ready…";
    navigator.serviceWorker.register("sw.js").then(() => navigator.serviceWorker.ready).then(() => {
      ss.set("xmas-sw-tries", tries + 1);
      location.reload();
    }).catch((e) => { console.warn(e); cannot("service workers are switched off"); });
    return;
  }
  ss.del("xmas-sw-tries");
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js").catch(() => {});    // keep it fresh

  /* ---- load everything before the tap, so the tap starts at once ---- */
  const KEEP = /^(graphics|printer|lasttune|best)=/;      // and the five games' best scores
  const FILES = ["XMAS.DAT", "PC.DAT", "GIFT.DAT", "GIFT2.DAT", "CHIME.MOD", "DISKTV.DTV", "CATDISK.DGA", "FONTS.BIN", "XMAS.CFG", "SBTALKER.EXE", "XMASCAP.DRV"];
  let wasmModule = null, data = {}, loadErr = null, ver = "?v=0";
  const loading = (async () => {
    const v = ver = "?v=" + (await fetch("data/BUILD.TXT?" + Date.now(), { cache: "no-store" }).then((r) => r.text()).catch(() => "0"));
    $("build").textContent = v.slice(3);
    const got = await Promise.all([
      WebAssembly.compileStreaming(fetch("xmas.wasm" + v)).catch(async () => WebAssembly.compile(await (await fetch("xmas.wasm" + v)).arrayBuffer())),
      ...FILES.map((n) => fetch("data/" + n + v).then((r) => { if (!r.ok) throw new Error(n); return r.arrayBuffer(); })),
    ]);
    wasmModule = got[0];
    FILES.forEach((n, i) => (data[n] = got[i + 1]));
    // settings kept between visits: graphics, printer and the last tune, put into this build's own XMAS.CFG
    let kept = []; try { kept = (localStorage.getItem("xmas-cfg") || "").split(/\r?\n/).filter((l) => KEEP.test(l)); } catch (e) {}
    if (kept.length) {
      const lines = new TextDecoder().decode(data["XMAS.CFG"]).split(/\r?\n/);
      for (const l of kept) { const k = l.split("=")[0]; const i = lines.findIndex((x) => x.split("=")[0] === k); if (i >= 0) lines[i] = l; else lines.push(l); }
      data["XMAS.CFG"] = new TextEncoder().encode(lines.join("\n")).buffer;
    }
  })().then(() => { startBtn.disabled = false; startMsg.textContent = touch ? "TAP TO START" : "CLICK TO START"; },
    (e) => { loadErr = e; startMsg.textContent = "Could not load: " + e.message; });

  /* ---- shared memory and the program's WebShared block (web/web_plat.c) ---- */
  let memory, i32, u8, sp = 0, worker, audio, started = false;
  const S = { screen: 0, w: 1, h: 2, serial: 3, mode: 4, pal: 5, mx: 6, my: 7, buttons: 8, press0: 9, press1: 10, rel0: 11, rel1: 12,
              kqHead: 13, kqTail: 14, kq: 15, keys: 16, ring: 17, ringW: 18, ringR: 19, ringFrames: 20, rate: 21, wake: 22, quit: 23, ui: 24, fmWrites: 25, busy: 26, hits: 27, beat: 28 };
  const sh = (k) => Atomics.load(i32, sp / 4 + S[k]);
  const shSet = (k, v) => Atomics.store(i32, sp / 4 + S[k], v);
  const wake = () => { if (sp) { Atomics.add(i32, sp / 4 + S.wake, 1); Atomics.notify(i32, sp / 4 + S.wake); } };

  startBtn.addEventListener("click", start);
  async function start() {
    if (started || !wasmModule) return;
    started = true;
    startBtn.hidden = true;
    // sound: made and woken by this tap, which is the only thing phones accept
    try {
      if (navigator.audioSession) navigator.audioSession.type = "playback";
      audio = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: "interactive" });
      audio.resume();
      unlock();
    } catch (e) { audio = null; }
    const worklet = audio && audio.audioWorklet ? audio.audioWorklet.addModule("audio.js" + ver) : Promise.reject();
    try {
      memory = new WebAssembly.Memory({ initial: 1024, maximum: 4096, shared: true });
      i32 = new Int32Array(memory.buffer); u8 = new Uint8Array(memory.buffer);
      worker = new Worker("worker.js" + ver);
      worker.onmessage = onWorker;
      worker.onerror = (e) => { e.preventDefault(); failed("The program could not start" + (e.message ? ":<br><small>" + escapeHtml(e.message) + "</small>" : ".")); };
      const args = new URLSearchParams(location.search).getAll("arg");
      worker.postMessage({ type: "start", module: wasmModule, memory, files: data, args });
    } catch (e) { failed("This browser could not start the program:<br><small>" + escapeHtml(String(e && e.message || e)) + "</small>"); return; }
    watch();
    drain();
    worklet.then(() => {
      const node = new AudioWorkletNode(audio, "xmas-card", { numberOfInputs: 0, outputChannelCount: [2] });
      node.connect(audio.destination); workletOn = true;
      const send = () => node.port.postMessage({ memory, ring: sh("ring"), frames: sh("ringFrames"), rate: sh("rate") || 22050,
                                                 wIdx: sp / 4 + S.ringW, rIdx: sp / 4 + S.ringR });
      if (sp) send(); else audioWaiting = send;
    }).catch(() => console.warn("no audio"));
    pad.hidden = !touchOn; tools.hidden = true;     // #tools only holds the buttons not in use
    if (touchOn) book.hidden = true;                // on a phone, MANUAL among the buttons from now on
    fit();
    requestAnimationFrame(draw);
  }
  let audioWaiting = null, workletOn = false;

  /* iOS lets sound out only from a finger's touch: a silent clip on the start tap, and the context woken again on
     every finger-up as well as finger-down */
  function unlock() {
    try { const b = audio.createBuffer(1, 1, 22050), s = audio.createBufferSource(); s.buffer = b; s.connect(audio.destination); s.start(0); } catch (e) {}
  }
  const wakeSound = () => { if (audio && audio.state !== "running") { audio.resume().catch(() => {}); unlock(); } };
  addEventListener("pointerup", wakeSound, true); addEventListener("touchend", wakeSound, true);

  /* With no sound (no worklet, or the context still asleep) nothing takes the mixed sound away, and the program's music
     clock, which counts what has been played, would stand still with everything that keeps time by it.  Take it
     away here at the real rate instead, while the worklet is not doing it. */
  function drain() {
    let last = performance.now();
    setInterval(() => {
      const now = performance.now(), dt = now - last; last = now;
      if (!sp || (workletOn && audio && audio.state === "running")) return;
      const w = sh("ringW"), r = sh("ringR"), n = Math.min(w - r, Math.round((sh("rate") || 22050) * dt / 1000));
      if (n > 0) { shSet("ringR", r + n); wake(); }
    }, 25);
  }

  /* A start that goes wrong says so, and offers to start again: no "ready" from the worker in 20 s, or the picture
     standing still for 20 s while the page is in view. */
  let lastBeatAt = 0, lastBeat = -1;
  function watch() {
    const t0 = performance.now();
    setInterval(() => {
      if (document.hidden || $("notice").dataset.kind === "end") return;
      const now = performance.now();
      if (sp) { const b = sh("beat"); if (b !== lastBeat) { lastBeat = b; lastBeatAt = now; } }      // the program's own heartbeat (web_plat.c): alive whatever the picture or the sound do
      if (!sp && now - t0 > 20000) failed("The program did not start.");
      else if (sp && lastBeatAt && now - lastBeatAt > 20000) failed("The program has stopped answering.", "stuck");
      else if ($("notice").dataset.kind === "stuck" && now - lastBeatAt < 2000) { $("notice").hidden = true; $("notice").dataset.kind = ""; }
    }, 2000);
  }
  function failed(html, kind) {
    if (!$("notice").hidden && $("notice").dataset.kind === "end") return;
    notice(html, true); $("notice").dataset.kind = kind || "fail";
  }

  window.__xmas = { sh: (k) => (sp ? sh(k) : null), audio: () => audio, key: tap, mem: () => memory, worker: () => worker };
  function onWorker(ev) {
    const m = ev.data;
    if (m.type === "ready") { sp = m.shared; if (audioWaiting) { audioWaiting(); audioWaiting = null; } }
    else if (m.type === "file") onFile(m.name, m.data);
    else if (m.type === "event") { if (m.kind === 1) goodbye(); else if (m.kind === 2) location.reload(); }
    else if (m.type === "exit") goodbye();
    else if (m.type === "crash") failed("Something went wrong inside the program:<br><small>" + escapeHtml(m.message.split("\n")[0]) + "</small>");
    else if (m.type === "log") { if (/^XMAS 2026|error|fatal/i.test(m.line)) console.log(m.line); }
  }
  function escapeHtml(s) { return s.replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c])); }
  function notice(html, restart) {
    const n = $("notice");
    n.innerHTML = html + (restart ? '<br><button id="again">Start again</button>' : "");
    n.hidden = false;
    if (restart) $("again").onclick = () => location.reload();
  }
  function goodbye() { if (audio) audio.suspend(); notice("<b>MERRY CHRISTMAS 2026</b><br>Thank you for visiting.", true); $("notice").dataset.kind = "end"; }

  /* ---- the screen ---- */
  let lastSerial = -1, img = null, lut = new Uint32Array(256), lastW = 0, lastH = 0;
  function draw() {
    requestAnimationFrame(draw);
    if (!sp) return;
    const serial = sh("serial"), mode = sh("mode");
    if (serial === lastSerial && mode !== 1) return;     // the intro's half-size picture changes without telling
    lastSerial = serial;
    const w = sh("w"), h = sh("h"), scr = sh("screen"), pal = sh("pal");
    if (w !== lastW || h !== lastH) {
      canvas.width = lastW = w; canvas.height = lastH = h;
      img = ctx2d.createImageData(w, h); fit();
    }
    if (u8.buffer !== memory.buffer) u8 = new Uint8Array(memory.buffer);
    for (let i = 0; i < 256; i++) lut[i] = 0xFF000000 | (u8[pal + i * 3 + 2] << 16) | (u8[pal + i * 3 + 1] << 8) | u8[pal + i * 3];
    const d = new Uint32Array(img.data.buffer), n = w * h;
    for (let i = 0; i < n; i++) d[i] = lut[u8[scr + i]];
    ctx2d.putImageData(img, 0, 0);
    uiState(sh("ui"));
  }

  /* ---- the keyboard template and the operator's manual ----
     On a computer the keys are printed on a card under the picture, as Lotus 1-2-3 came with (template.js, the
     DOS site's own drawing): its bands choose a card, and it turns by itself to what is on the screen.  The manual
     (README.md, between the manual marks) is shut until the red book, the bar or MANUAL opens it; the book, the
     cross or Esc shuts it.  On a phone the touch buttons are the controls and the manual fills the screen. */
  const disks = $("disks");
  let typing = false;
  const T = window.xmasTemplate, tplBox = $("tpl"), tplSvg = $("tplkbd"), book = $("mbook"), manual = $("manual");
  let tplOn = false, tplRatio = 0.42, tplDrawnAt = 0, tplWant = "";
  function tplMeasure() { const v = (tplSvg.getAttribute("viewBox") || "0 0 248 104").split(/\s+/).map(Number); return v[3] / v[2]; }
  function tplShow(on) { tplOn = !!(on && T); tplBox.hidden = !tplOn; tplDrawnAt = 0; document.body.classList.toggle("touch", !tplOn); }
  tplSvg.addEventListener("click", (e) => { const t = e.target.closest(".tab"); if (t) T.turn(t.dataset.set); });
  function tplKey(code, on) { if (tplOn && code) tplSvg.querySelectorAll('g[data-c="' + code + '"]').forEach((g) => g.classList.toggle("dn", on)); }
  function manualShow(on) {
    manual.toggleAttribute("data-open", on); book.setAttribute("aria-expanded", on);
    if (on) manual.focus({ preventScroll: true }); else if (manual.contains(document.activeElement) || document.activeElement === manual) document.activeElement.blur();
  }
  book.addEventListener("click", () => manualShow(!manual.hasAttribute("data-open")));
  $("mclose").addEventListener("click", () => manualShow(false));
  $("mbtn").addEventListener("click", () => manualShow(true));
  manual.addEventListener("keydown", (e) => { e.stopPropagation(); if (e.key === "Escape") manualShow(false); });   // reading it, the keys are not the program's
  if (location.hash === "#manual") manualShow(true);
  tplShow(!touchOn);

  /* ---- layout: the picture as large as fits at 4:3, the controls round it ---- */
  let landscape = false, lastUi = -1;
  function fit() {
    const W = app.clientWidth, H = app.clientHeight;
    const portrait = H > W;
    let sw, sh_, sx, sy;
    const usePad = touchOn && !pad.hidden;
    landscape = usePad && !portrait;
    if (!usePad && tplOn) {
      /* a computer: the picture, and under it the keyboard template at the picture's width; both on the screen where
         the window is tall enough, else the picture stays a fair size and the card goes below, to scroll to */
      const H0 = innerHeight, big = Math.min(W - 16, H0 * 4 / 3);
      sw = Math.max(Math.min(big, 560), Math.min(big, (H0 - 26) / (0.75 + tplRatio)));
      tplBox.style.width = sw + "px";
      if (Math.abs(sw - tplDrawnAt) > 24) { T.draw(); tplDrawnAt = sw; tplRatio = tplMeasure(); }
      sh_ = sw * 3 / 4;
      const th = sw * tplRatio, tot = sh_ + 10 + th;
      sx = (W - sw) / 2; sy = Math.max(6, (H0 - tot) / 2);
      Object.assign(tplBox.style, { left: sx + "px", top: (sy + sh_ + 10) + "px" });
      let bottom = sy + tot + 8;
      Object.assign(disks.style, { left: "50%", top: bottom + "px", bottom: "", display: "" }); bottom += 26;
      book.className = sx >= 200 ? "side" : "bar";
      const ps = $("printside");
      if (sx >= 200) {
        const bt = sy + Math.min(70, sh_ * .12);
        Object.assign(book.style, { left: Math.max(16, sx - 190) + "px", top: bt + "px", bottom: "" });
        ps.className = ""; Object.assign(ps.style, { left: Math.max(16, sx - 182) + "px", top: (bt + 236) + "px" });
      } else {
        Object.assign(book.style, { left: "50%", top: bottom + "px", bottom: "" }); bottom += 44;
        ps.className = "bar"; Object.assign(ps.style, { left: "50%", top: bottom + "px" }); if (!ps.hidden) bottom += 46;
      }
      app.style.height = Math.max(H0, bottom) + "px";
    } else if (!usePad) {
      app.style.height = "";
      sw = Math.min(W, H * 4 / 3); sh_ = sw * 3 / 4; sx = (W - sw) / 2; sy = (H - sh_) / 2;
      book.className = "bar"; Object.assign(book.style, { left: "50%", top: "", bottom: "10px" });
      Object.assign(disks.style, { left: "50%", top: "", bottom: "58px", display: started ? "none" : "" });
    } else if (portrait) {
      disks.style.display = "none";
      sw = W; sh_ = sw * 3 / 4;
      if (sh_ > H * 0.58) { sh_ = H * 0.58; sw = sh_ * 4 / 3; }
      sx = (W - sw) / 2; sy = 0;
    } else {
      disks.style.display = "none";
      sh_ = H; sw = sh_ * 4 / 3;
      if (W - sw < 2 * 178) { sw = W - 2 * 178; sh_ = sw * 3 / 4; }
      sx = (W - sw) / 2; sy = (H - sh_) / 2;
    }
    Object.assign(stage.style, { left: sx + "px", top: sy + "px", width: sw + "px", height: sh_ + "px" });
    if (typing) {           // under the picture when upright; sideways the phone's keyboard covers the lower half, so over its top
      const tw = Math.min(sw - 16, 420), under = !landscape && sy + sh_ + 52 < H;
      Object.assign($("typein").style, { left: (sx + (sw - tw) / 2) + "px", top: (under ? sy + sh_ + 6 : sy + 6) + "px", width: tw + "px" });
    } else Object.assign($("typein").style, { left: "", top: "", width: "" });
    canvas.classList.toggle("sharp", sw >= canvas.width * 1.4);
    const dp = $("dpad"), act = $("act"), cx = $("ctx"), cx2 = $("ctx2");
    if (usePad && portrait) {
      const top = sy + sh_ + 8 + (typing ? 48 : 0);
      Object.assign(cx.style, { left: "8px", right: "8px", top: top + "px", width: "", maxHeight: Math.max(0, H - top - 172) + "px", justifyContent: "center" });
      cx2.style.display = "none";
      Object.assign(dp.style, { left: "16px", bottom: "22px" });
      Object.assign(act.style, { right: "14px", bottom: "22px", width: "190px" });
      $("hint").hidden = false;
    } else if (usePad) {
      $("hint").hidden = true;
      const side = sx - 8;
      Object.assign(cx.style, { left: "4px", right: "", top: "6px", width: side + "px", maxHeight: (H - 12) + "px", justifyContent: "flex-start" });
      Object.assign(cx2.style, { display: "", right: "4px", left: "", top: "6px", width: side + "px", maxHeight: (H - 12) + "px", justifyContent: "flex-end" });
      Object.assign(dp.style, { left: "calc(env(safe-area-inset-left, 0px) + " + Math.max(4, (sx - 168) / 2) + "px)", bottom: "14px" });
      Object.assign(act.style, { right: "calc(env(safe-area-inset-right, 0px) + 6px)", bottom: "14px", width: side + "px" });
    }
    lastUi = -1;
  }
  addEventListener("resize", fit);
  addEventListener("orientationchange", () => { setTimeout(fit, 150); setTimeout(fit, 500); });
  if (window.visualViewport) visualViewport.addEventListener("resize", fit);
  if (screen.orientation) screen.orientation.addEventListener("change", () => setTimeout(fit, 150));
  fit();

  /* ---- keys ---- */
  // DOS scan codes (set 1) and what getkey() returns for each key
  const SCAN = { Escape: 1, Digit1: 2, Digit2: 3, Digit3: 4, Digit4: 5, Digit5: 6, Digit6: 7, Digit7: 8, Digit8: 9, Digit9: 10, Digit0: 11,
    Minus: 12, Equal: 13, Backspace: 14, Tab: 15, KeyQ: 16, KeyW: 17, KeyE: 18, KeyR: 19, KeyT: 20, KeyY: 21, KeyU: 22, KeyI: 23, KeyO: 24, KeyP: 25,
    BracketLeft: 26, BracketRight: 27, Enter: 28, NumpadEnter: 28, ControlLeft: 29, ControlRight: 29, KeyA: 30, KeyS: 31, KeyD: 32, KeyF: 33, KeyG: 34,
    KeyH: 35, KeyJ: 36, KeyK: 37, KeyL: 38, Semicolon: 39, Quote: 40, Backquote: 41, ShiftLeft: 42, Backslash: 43, KeyZ: 44, KeyX: 45, KeyC: 46,
    KeyV: 47, KeyB: 48, KeyN: 49, KeyM: 50, Comma: 51, Period: 52, Slash: 53, ShiftRight: 54, NumpadMultiply: 55, AltLeft: 56, AltRight: 56,
    Space: 57, CapsLock: 58, F1: 59, F2: 60, F3: 61, F4: 62, F5: 63, F6: 64, F7: 65, F8: 66, F9: 67, F10: 68, Home: 71, ArrowUp: 72, PageUp: 73,
    NumpadSubtract: 74, ArrowLeft: 75, Numpad5: 76, ArrowRight: 77, NumpadAdd: 78, End: 79, ArrowDown: 80, PageDown: 81, Insert: 82, Delete: 83, F11: 87, F12: 88 };
  const EXT = { F1: 1, F2: 1, F3: 1, F4: 1, F5: 1, F6: 1, F7: 1, F8: 1, F9: 1, F10: 1, Home: 1, ArrowUp: 1, PageUp: 1, ArrowLeft: 1, ArrowRight: 1, End: 1,
    ArrowDown: 1, PageDown: 1, Insert: 1, Delete: 1 };
  function codeFor(code, key, ctrl) {
    if (code === "F11") return 0x185;
    if (code === "F12") return 0x186;
    if (EXT[code]) return 0x100 + SCAN[code];
    if (code === "Enter" || code === "NumpadEnter") return 13;
    if (code === "Escape") return 27;
    if (code === "Backspace") return 8;
    if (code === "Tab") return 9;
    if (key && key.length === 1) {
      const c = key.charCodeAt(0);
      if (ctrl && /[a-z]/i.test(key)) return c & 31;
      return c < 256 ? c : 0;
    }
    return 0;
  }
  function pushKey(c) {
    if (!sp || !c) return;
    const head = sh("kqHead"), tail = sh("kqTail");
    if (head - tail >= 63) return;
    i32[sh("kq") / 4 + (head & 63)] = c;
    shSet("kqHead", head + 1);
  }
  function keyState(scan, down) { if (sp && scan) { u8[sh("keys") + scan] = down ? 1 : 0; if (down) u8[sh("hits") + scan] = 1; } }
  function keyDown(code, key, ctrl) { keyState(SCAN[code], 1); pushKey(codeFor(code, key, ctrl)); wake(); }
  function keyUp(code) { keyState(SCAN[code], 0); }

  const GRAB = /^(Arrow|Space|Tab|Backspace|F\d|Enter|Escape|Home|End|Page|Quote|Slash)/;
  addEventListener("keydown", (e) => {
    if (!started) { if (e.code === "Enter" || e.code === "Space") { e.preventDefault(); start(); } return; }
    if (e.target === $("typein")) return;
    if (e.metaKey) return;
    if (GRAB.test(e.code) || (e.ctrlKey && /Key[A-Z]/.test(e.code) && !/Key[CVX]/.test(e.code))) e.preventDefault();
    if (e.repeat && !EXT[e.code] && e.code !== "Backspace") { return; }
    keyDown(e.code, e.key, e.ctrlKey); tplKey(e.code, true);
    if (audio && audio.state !== "running") audio.resume();
  });
  addEventListener("keyup", (e) => { tplKey(e.code, false); if (started && e.target !== $("typein")) keyUp(e.code); });
  addEventListener("blur", () => {           // the window lost the keyboard: nothing stays held down
    if (sp) for (let i = 0; i < 128; i++) u8[sh("keys") + i] = 0;
    if (sp && held) { if (held & 1) Atomics.add(i32, sp / 4 + S.rel0, 1); if (held & 2) Atomics.add(i32, sp / 4 + S.rel1, 1); held = 0; shSet("buttons", 0); wake(); }
    tplSvg.querySelectorAll("g.dn").forEach((g) => g.classList.remove("dn"));
    document.querySelectorAll("#pad button.held").forEach((b) => b.classList.remove("held"));
  });

  /* ---- the phone's own keyboard, for typing on the Dandy PC ---- */
  const typein = $("typein");
  typein.addEventListener("focus", () => { typing = true; document.body.classList.add("typing"); fit(); });
  typein.addEventListener("blur", () => { typing = false; document.body.classList.remove("typing"); fit(); });
  typein.addEventListener("input", (e) => {
    const t = e.inputType || "";
    if (t.startsWith("delete")) tap("Backspace");
    else if (t === "insertLineBreak") tap("Enter");
    else if (e.data) for (const ch of e.data) { const up = ch.toUpperCase(); const code = /[A-Z]/.test(up) ? "Key" + up : /\d/.test(ch) ? "Digit" + ch : ch === " " ? "Space" : ""; keyState(SCAN[code], 0); pushKey(ch.charCodeAt(0) < 256 ? ch.charCodeAt(0) : 63); wake(); }
    typein.value = "";
  });
  typein.addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); tap("Enter"); }
    else if (e.key === "Backspace" && !typein.value) { e.preventDefault(); tap("Backspace"); }
    else if (e.key === "Escape" || EXT[e.code]) { e.preventDefault(); tap(e.code); }
  });
  $("kbd").addEventListener("click", () => { if (document.activeElement === typein) typein.blur(); else { typein.value = ""; typein.focus(); } });
  function tap(code, key) { keyDown(code, key || keyChar(code)); setTimeout(() => keyUp(code), 90); }
  function keyChar(code) { return code.startsWith("Key") ? code.slice(3).toLowerCase() : code.startsWith("Digit") ? code.slice(5) : code === "Space" ? " " : ""; }

  /* ---- the mouse, and taps as the mouse ---- */
  function toScreen(e) {
    const r = canvas.getBoundingClientRect();
    return [Math.max(0, Math.min(799, Math.floor((e.clientX - r.left) / r.width * 800))), Math.max(0, Math.min(599, Math.floor((e.clientY - r.top) / r.height * 600)))];
  }
  let held = 0;
  canvas.addEventListener("pointerdown", (e) => {
    if (!sp) return;
    e.preventDefault();
    try { canvas.setPointerCapture(e.pointerId); } catch (err) {}
    if (audio && audio.state !== "running") audio.resume();
    const [x, y] = toScreen(e);
    shSet("mx", x); shSet("my", y);                         // a finger arrives where it lands, then presses
    const b = e.button === 2 ? 1 : 0;
    held |= 1 << b; shSet("buttons", held);
    Atomics.add(i32, sp / 4 + (b ? S.press1 : S.press0), 1);
    wake();
  });
  canvas.addEventListener("pointermove", (e) => { if (!sp) return; const [x, y] = toScreen(e); shSet("mx", x); shSet("my", y); });
  const release = (e) => {
    if (!sp) return;
    const b = e.button === 2 ? 1 : 0;
    if (!(held & (1 << b))) return;
    held &= ~(1 << b); shSet("buttons", held);
    Atomics.add(i32, sp / 4 + (b ? S.rel1 : S.rel0), 1);
    wake();
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
  canvas.addEventListener("contextmenu", (e) => e.preventDefault());

  /* ---- the on-screen controls, by what is on screen (WebShared.ui) ---- */
  // a button is [label, key code, extra]: hold buttons press while touched, the rest tap
  const K = (l, c, x) => ({ l, c, x: x || "" });
  const TITLE = [K("ENTER<small>go in</small>", "Enter", "go"), K("F<small>fire</small>", "KeyF"), K("G<small>aim</small>", "KeyG"), K("R<small>rescue</small>", "KeyR"),
    K("K<small>Katmai</small>", "KeyK"), K("D<small>car race</small>", "KeyD"), K("B<small>boat race</small>", "KeyB"), K("M<small>music</small>", "KeyM"), K("S<small>saver</small>", "KeyS"),
    K("O<small>keys</small>", "KeyO"), K("C<small>tree</small>", "KeyC"), K("A<small>aurora</small>", "KeyA"), K("X<small>no fireworks</small>", "KeyX"), K("N<small>snow</small>", "KeyN"), K("T<small>text</small>", "KeyT")];
  function layoutFor(ui) {
    if (ui & 0x100) {
      if (ui & 128) ui &= ~(2 | 4 | 8 | 16 | 32 | 0x400);     // the saver plays the games itself: the title's own keys stay, and any of them ends it
      if (ui & 2) return { dpad: 1, act: [K("FIRE", "Space"), K("MORTAR", "KeyZ")], ctx: [K("R<small>stop rescue</small>", "KeyR"), K("E<small>behind / front</small>", "KeyE"), K("ENTER<small>go in</small>", "Enter", "go")] };
      if (ui & 32) return { dpad: 1, act: [K("GO", "Space", "wide")], ctx: [K("B<small>quit</small>", "KeyB")] };
      if (ui & 4) return (ui & 0x400) ? { dpad: 1, act: [K("TURBO", "Space"), K("ROLL", "KeyZ")], ctx: [K("B<small>quit boat race</small>", "KeyB")] }
                                      : { dpad: 1, act: [], ctx: [K("D<small>quit car race</small>", "KeyD")] };
      if (ui & 8) return { dpad: 1, act: [K("COOKIE", "Space")], ctx: [K("K<small>stop</small>", "KeyK"), K("ENTER<small>go in</small>", "Enter", "go")] };
      if (ui & 16) return { dpad: 0, act: [K("FIRE", "Space")], ctx: [K("G<small>stop aiming</small>", "KeyG"), K("F", "KeyF"), K("ENTER<small>go in</small>", "Enter", "go")], note: "tap the sky to send a rocket" };
      const c = TITLE.slice();
      if (ui & 64) c.splice(c.findIndex((b) => b.c === "KeyK"), 1), c.splice(1, 0, K("K<small>play as Katmai!</small>", "KeyK", "on"));
      const w = (ui >> 16) & 0xff;            // a game key waiting for the camera (GET READY!): its button lights, again calls it off
      if (w) { const i = c.findIndex((b) => b.c === "Key" + String.fromCharCode(w).toUpperCase()); if (i >= 0) c[i] = K(c[i].c.slice(3) + "<small>get ready&hellip;</small>", c[i].c, "on"); }
      return { dpad: 0, act: [], ctx: c };
    }
    if (ui & 0x200) {
      if (ui & 32) return { dpad: 1, act: [K("ESC", "Escape")], ctx: [K("PgUp", "PageUp"), K("PgDn", "PageDown")] };
      if (ui & 1) return { dpad: 1, act: [K("OK", "Enter"), K("ESC", "Escape")], ctx: [] };
      if (ui & 4) return { dpad: 1, act: [K("Z", "KeyZ"), K("X", "KeyX"), K("START", "Enter"), K("ESC", "Escape")], ctx: [] };
      if (ui & 2) return { dpad: 1, act: [K("ENTER", "Enter"), K("ESC", "Escape")], ctx: [K("&#9000;<small>type</small>", "@kbd"), ...(lastLetter ? [K("PRINT<small>the letter</small>", "@print", "on")] : []), K("Space", "Space"), K("Bksp", "Backspace"), K("Tab", "Tab"),
        K("F1", "F1"), K("F2<small>print</small>", "F2"), K("F3", "F3"), K("F4", "F4"), K("PgUp", "PageUp"), K("PgDn", "PageDown"), K("S<small>read aloud</small>", "KeyS"),
        K("I<small>import</small>", "KeyI"), K("A<small>floppy</small>", "KeyA")] };
      const c = [K("ESC<small>menu</small>", "Escape"), K("C<small>Dandy PC</small>", "KeyC"), K("D<small>stereo</small>", "KeyD"), K("T<small>tapes</small>", "KeyT")];
      return { dpad: 0, act: [], ctx: c };
    }
    return { dpad: 0, act: [], ctx: [] };
  }
  function uiState(ui) {
    if (ui === lastUi) return;
    lastUi = ui;
    if (tplOn) {          // the card for what is on the screen: the opening scene and its games, the living room, the Dandy PC
      const want = ui & 0x200 ? (ui & 2 ? "pc" : "room") : ui & 0x100 ? "scene" : "";
      if (want && want !== tplWant) { tplWant = want; T.turn(want); }
    }
    const L = layoutFor(ui);
    $("dpad").style.display = L.dpad ? "" : "none";
    const game = (ui & 0x100) && !(ui & 128) && (ui & (2 | 4 | 8));
    $("hint").classList.toggle("big", !!game);
    $("hint").innerHTML = game ? "turn the phone sideways<br>to play" : "turn the phone sideways<br>for a bigger picture";
    fill($("act"), L.act, true);
    // in landscape the keys go half to each side of the picture; the d-pad and the action
    // buttons sit under them
    // the tool buttons go after the keys; the Dandy PC has its own "type" button instead of the keyboard one
    const tl = [(ui & 0x200) && (ui & 2) ? null : $("kbd"), $("allkeys"), $("full"), $("mbtn")].filter((b) => b && b.style.display !== "none");
    if ((ui & 0x200) && (ui & 2)) $("tools").appendChild($("kbd"));
    if (landscape) {
      const H = app.clientHeight;
      $("ctx").style.maxHeight = (L.dpad ? H - 196 : H - 12) + "px";
      $("ctx2").style.maxHeight = (L.act.length ? H - 14 - $("act").offsetHeight - 16 : H - 12) + "px";      // above the action buttons as they really wrap
      const half = Math.ceil((L.ctx.length + tl.length) / 2);
      fill($("ctx"), L.ctx.slice(0, half), false);
      fill($("ctx2"), L.ctx.slice(half), false);
      for (const b of tl) (($("ctx").children.length < half) ? $("ctx") : $("ctx2")).appendChild(b);
    } else {
      fill($("ctx"), L.ctx, false); fill($("ctx2"), [], false);
      for (const b of tl) $("ctx").appendChild(b);
    }
  }
  function fill(el, list, hold) {
    el.innerHTML = "";
    for (const k of list) {
      const b = document.createElement("button");
      b.innerHTML = k.l;
      if (k.x) b.classList.add(...k.x.split(" "));
      if (k.c === "@kbd") b.addEventListener("click", () => $("kbd").click());
      else if (k.c === "@print") b.addEventListener("click", () => { if (lastLetter) printLetter(lastLetter); });
      else if (hold) holdButton(b, k.c); else tapButton(b, k.c);
      el.appendChild(b);
    }
  }
  function holdButton(b, code) {
    let id = null;
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); id = e.pointerId; try { b.setPointerCapture(id); } catch (err) {} b.classList.add("held"); keyDown(code, keyChar(code)); });
    const up = () => { if (id === null) return; id = null; b.classList.remove("held"); keyUp(code); };
    b.addEventListener("pointerup", up); b.addEventListener("pointercancel", up); b.addEventListener("lostpointercapture", up);
  }
  function tapButton(b, code) {
    b.addEventListener("pointerdown", (e) => { e.preventDefault(); b.classList.add("held"); keyDown(code, keyChar(code)); });
    const up = () => { if (!b.classList.contains("held")) return; b.classList.remove("held"); keyUp(code); };
    b.addEventListener("pointerup", up); b.addEventListener("pointercancel", up); b.addEventListener("pointerleave", up);
  }
  /* A real game controller (Gamepad API, standard layout), as on the DOS page: the cross and the left stick are the
     arrows, the right stick moves the pointer, the right trigger (or pressing the right stick) clicks, and the buttons
     are the keys the games use: A Space, B Z, X E, Y F, LB R, RB D, LT B, Back Esc, Start Enter, left stick in K.
     Looked at once a frame, and only while one is plugged in. */
  (function gamePad() {
    const BTN = { 0: "Space", 1: "KeyZ", 2: "KeyE", 3: "KeyF", 4: "KeyR", 5: "KeyD", 6: "KeyB", 8: "Escape", 9: "Enter", 10: "KeyK",
                  12: "ArrowUp", 13: "ArrowDown", 14: "ArrowLeft", 15: "ArrowRight" };
    let run = 0, last = 0, down = new Set(), clicked = false, fx = 400, fy = 300;
    function set(want) {
      for (const c of [...down]) if (!want.has(c)) { down.delete(c); keyUp(c); tplKey(c, false); }
      for (const c of want) if (!down.has(c)) { down.add(c); keyDown(c, keyChar(c)); tplKey(c, true); }
    }
    function look(t) {
      const p = [...(navigator.getGamepads ? navigator.getGamepads() : [])].find((q) => q && q.connected && q.buttons.length > 9);
      if (!p) { run = 0; set(new Set()); return; }
      run = requestAnimationFrame(look);
      if (!sp || document.hidden || !document.hasFocus()) { set(new Set()); last = t; return; }
      const k = new Set(), ax = p.axes, dt = Math.min(50, t - last); last = t;
      p.buttons.forEach((b, i) => { if (BTN[i] && (b.pressed || b.value > .5)) k.add(BTN[i]); });
      if (ax[0] > .45) k.add("ArrowRight"); if (ax[0] < -.45) k.add("ArrowLeft");
      if (ax[1] > .45) k.add("ArrowDown"); if (ax[1] < -.45) k.add("ArrowUp");
      set(k);
      const push = (v) => Math.abs(v || 0) < .18 ? 0 : v * Math.abs(v) * dt * .7;      // gentle near the middle, across in about a second
      const dx = push(ax[2]), dy = push(ax[3]);
      if (dx || dy) {
        const mx = sh("mx"), my = sh("my");
        if ((fx | 0) !== mx) fx = mx; if ((fy | 0) !== my) fy = my;                     // the mouse or a finger moved it since
        fx = Math.max(0, Math.min(799, fx + dx)); fy = Math.max(0, Math.min(599, fy + dy));
        shSet("mx", fx | 0); shSet("my", fy | 0);
      }
      const c = !!((p.buttons[7] && p.buttons[7].value > .4) || (p.buttons[11] && p.buttons[11].pressed));
      if (c !== clicked) {
        clicked = c;
        held = c ? held | 1 : held & ~1; shSet("buttons", held);
        Atomics.add(i32, sp / 4 + (c ? S.press0 : S.rel0), 1);
      }
      if (k.size || dx || dy || c) wake();
      if (audio && audio.state !== "running") audio.resume().catch(() => {});
    }
    const start = () => { if (!run) run = requestAnimationFrame(look); };
    addEventListener("gamepadconnected", start);
    if (navigator.getGamepads && [...navigator.getGamepads()].some(Boolean)) start();
    addEventListener("blur", () => set(new Set()));
  })();

  /* the thumb stick: eight ways, slide to change direction, the arrow keys held while it points */
  (function stick() {
    const pad = $("dpad"), knob = $("knob"), held = new Set(), ar = { ArrowUp: ".u", ArrowDown: ".d", ArrowLeft: ".l", ArrowRight: ".r" };
    let id = null;
    function set(want) {
      for (const k of [...held]) if (!want.has(k)) { held.delete(k); keyUp(k); pad.querySelector(ar[k]).classList.remove("on"); }
      for (const k of want) if (!held.has(k)) { held.add(k); keyDown(k, ""); pad.querySelector(ar[k]).classList.add("on"); }
    }
    function move(e) {
      const r = pad.getBoundingClientRect(), R = r.width / 2;
      let dx = e.clientX - (r.left + R), dy = e.clientY - (r.top + R);
      const d = Math.hypot(dx, dy), want = new Set();
      if (d > R * 0.22) {
        const a = Math.atan2(dy, dx) * 180 / Math.PI;            // 0 right, 90 down
        if (a > -67.5 && a < 67.5) want.add("ArrowRight");
        if (a > 112.5 || a < -112.5) want.add("ArrowLeft");
        if (a > 22.5 && a < 157.5) want.add("ArrowDown");
        if (a < -22.5 && a > -157.5) want.add("ArrowUp");
      }
      const k = Math.min(d, R * 0.62) / (d || 1);
      knob.style.transform = "translate(" + dx * k + "px," + dy * k + "px)";
      set(want);
    }
    pad.addEventListener("pointerdown", (e) => { e.preventDefault(); id = e.pointerId; try { pad.setPointerCapture(id); } catch (err) {} move(e); if (audio && audio.state !== "running") audio.resume(); });
    pad.addEventListener("pointermove", (e) => { if (e.pointerId === id) move(e); });
    const end = (e) => { if (e.pointerId !== id) return; id = null; knob.style.transform = ""; set(new Set()); };
    addEventListener("blur", () => { id = null; knob.style.transform = ""; set(new Set()); });
    pad.addEventListener("pointerup", end); pad.addEventListener("pointercancel", end); pad.addEventListener("lostpointercapture", end);
  })();

  // every key, for anything the buttons above do not offer
  const SHEET = "Escape F1 F2 F3 F4 F5 F10 Tab Backspace Enter Digit1 Digit2 Digit3 Digit4 Digit5 Digit6 Digit7 Digit8 Digit9 Digit0 KeyQ KeyW KeyE KeyR KeyT KeyY KeyU KeyI KeyO KeyP KeyA KeyS KeyD KeyF KeyG KeyH KeyJ KeyK KeyL Space KeyZ KeyX KeyC KeyV KeyB KeyN KeyM ControlLeft PageUp PageDown".split(" ");
  const sheet = $("keysheet");
  for (const c of SHEET) {
    const b = document.createElement("button");
    b.textContent = c.replace(/^Key|^Digit/, "").replace("Escape", "Esc").replace("Backspace", "Bksp").replace("ControlLeft", "Ctrl").replace("PageUp", "PgUp").replace("PageDown", "PgDn");
    if (c === "Space" || c === "Enter") b.classList.add("x2");
    if (c === "ControlLeft") holdButton(b, c); else tapButton(b, c);
    sheet.appendChild(b);
  }
  const close = document.createElement("button"); close.textContent = "close"; close.className = "x2"; close.onclick = () => (sheet.hidden = true); sheet.appendChild(close);
  $("allkeys").addEventListener("click", () => (sheet.hidden = !sheet.hidden));
  $("full").addEventListener("click", () => {
    const d = document, el = d.documentElement;
    if (d.fullscreenElement || d.webkitFullscreenElement) (d.exitFullscreen || d.webkitExitFullscreen).call(d);
    else if (el.requestFullscreen) el.requestFullscreen({ navigationUI: "hide" }).then(() => { try { screen.orientation.lock("landscape").catch(() => {}); } catch (e) {} }).catch(() => {});
    else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
  });
  if (!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen)) $("full").style.display = "none";
  if (!touch) { $("kbd").style.display = "none"; }
  $("fullbtn").addEventListener("click", () => { manualShow(false); const el = $("app"); (el.requestFullscreen || el.webkitRequestFullscreen || (() => {})).call(el); });
  $("touchbtn").textContent = touchOn ? "Hide the touch buttons" : "Show the touch buttons";
  $("touchbtn").addEventListener("click", () => { manualShow(false); touchOn = !touchOn; pad.hidden = !touchOn || !started; tplShow(!touchOn); book.hidden = false; $("touchbtn").textContent = touchOn ? "Hide the touch buttons" : "Show the touch buttons"; fit(); });
  document.addEventListener("visibilitychange", () => { if (audio && !document.hidden && audio.state !== "running") audio.resume(); });

  /* ---- files the program writes: the letter (print it), a screenshot (save it), its settings ---- */
  let lastLetter = null;
  function onFile(name, bytes) {
    if (name === "XMAS.CFG") { try { localStorage.setItem("xmas-cfg", new TextDecoder().decode(bytes)); } catch (e) {} }
    else if (name === "LETTER.BMP") { lastLetter = bytes; $("printbtn").disabled = false; if (!touchOn) { $("printside").hidden = false; fit(); } lastUi = -1; printLetter(bytes); }
    else if (/^XMAS\d{4}\.BMP$/.test(name)) { const c = bmpToCanvas(bytes, false); if (c) c.toBlob((b) => { const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = name.replace(".BMP", ".png"); a.click(); }); }
  }
  $("printbtn").onclick = $("printside").onclick = () => { if (lastLetter) printLetter(lastLetter); };
  function bmpToCanvas(b, paperWhite) {
    const u32 = (o) => b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24);
    const off = u32(10), w = u32(18), h = u32(22), pal = 14 + u32(14);
    if (b[0] !== 0x42 || b[1] !== 0x4D || !w || !h) return null;
    const c = document.createElement("canvas"); c.width = w; c.height = h;
    const im = c.getContext("2d").createImageData(w, h), d = im.data, row = (w + 3) & ~3;
    let paper = -1;
    if (paperWhite) {   // the paper is whichever colour covers most of the page: it prints as white, not cream
      const count = new Uint32Array(256);
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) count[b[off + y * row + x]]++;
      paper = 0; for (let i = 1; i < 256; i++) if (count[i] > count[paper]) paper = i;
    }
    for (let y = 0; y < h; y++) {
      const src = off + (h - 1 - y) * row, dst = y * w * 4;
      for (let x = 0; x < w; x++) {
        const ix = b[src + x], p = pal + ix * 4, q = dst + x * 4;
        if (ix === paper) { d[q] = d[q + 1] = d[q + 2] = 255; d[q + 3] = 255; continue; }
        d[q] = b[p + 2]; d[q + 1] = b[p + 1]; d[q + 2] = b[p]; d[q + 3] = 255;
      }
    }
    c.getContext("2d").putImageData(im, 0, 0);
    return c;
  }
  function printLetter(bytes) {
    const c = bmpToCanvas(bytes, true);
    if (!c) return;
    const f = $("printframe"), doc = f.contentWindow.document;
    doc.open();
    doc.write('<!DOCTYPE html><html><head><meta charset="utf-8"><title>Christmas letter</title><style>' +
      "@page { size: letter portrait; margin: 0.25in; } html, body { margin: 0; background: #fff; }" +
      "body { display: flex; justify-content: center; } img { width: 8in; max-height: 10.5in; object-fit: contain; image-rendering: pixelated; }" +
      '</style></head><body><img src="' + c.toDataURL("image/png") + '"></body></html>');
    doc.close();
    window.__xmasPrinted = (window.__xmasPrinted || 0) + 1;
    if (q.get("noprint") === "1") return;                 // for testing: the page is made, the dialog is not opened
    setTimeout(() => { try { f.contentWindow.print(); } catch (e) {} window.focus(); }, 250);
  }
})();
