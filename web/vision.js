// Biometric lock screen and Vision AI camera HUD
(function () {
  const $ = (id) => document.getElementById(id);
  const store = { get: (s, k) => { try { return s.getItem(k); } catch (e) { return null; } },
                  set: (s, k, v) => { try { s.setItem(k, v); } catch (e) { alert("Browser storage is blocked."); } } };
  const post = async (path, body) => (await fetch(path, { method: "POST",
    headers: { "Content-Type": "application/json", "X-Jarvis-Token": window.__JARVIS_TOKEN__ },
    body: JSON.stringify(body) })).json();

  async function camera(video, facingMode) {
    stop(video);
    video.srcObject = await navigator.mediaDevices.getUserMedia({ video: { facingMode, width: { ideal: 960 } } });
    await video.play();
  }
  function stop(video) { video.srcObject?.getTracks().forEach((t) => t.stop()); video.srcObject = null; }
  function grab(video, max) {
    if (!video.videoWidth) throw new Error("Camera is not ready.");
    const c = document.createElement("canvas"), s = Math.min(1, max / video.videoWidth);
    c.width = video.videoWidth * s; c.height = video.videoHeight * s;
    c.getContext("2d").drawImage(video, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.8);
  }

  // ---------- Lock screen ----------
  document.body.insertAdjacentHTML("beforeend", `
  <div id="biometric-gate">
    <h2 id="gateTitle">BIOMETRIC SECURITY GATEWAY</h2>
    <div class="scan-ring"><video id="gateVideo" playsinline muted></video>
      <svg viewBox="0 0 100 100"><path d="M50 12 30 24 24 46 32 70 50 86 68 70 76 46 70 24Z M30 24 50 34 70 24 M24 46 38 42 50 34 62 42 76 46 M38 42 50 60 62 42 M32 70 50 60 68 70 M50 60V86"/>
        <circle cx="38" cy="42" r="6"/><circle cx="62" cy="42" r="6"/><path d="M29 42h18M38 33v18M53 42h18M62 33v18"/></svg><i></i></div>
    <svg class="ecg" viewBox="0 0 240 40"><polyline points="0,20 30,20 38,14 44,20 52,20 57,4 63,36 69,20 100,20 120,20 150,20 158,14 164,20 172,20 177,4 183,36 189,20 240,20"/></svg>
    <div id="gateStatus">CARDIAC PULSE <b id="bpm">75</b> BPM · visual effect</div>
    <button class="action-btn accent" id="scanFace">INITIATE BIOMETRIC SCAN</button>
    <div class="gate-row"><input type="password" id="gatePass" placeholder="Password override" /><button class="action-btn" id="gateUnlock">Unlock</button></div>
    <button class="action-btn hidden" id="regFace">Register Master Face</button>
    <button class="action-btn hidden" id="enter">Enter Jarvis</button>
  </div>`);
  const gate = $("biometric-gate"), shell = document.querySelector(".app-shell"), gv = $("gateVideo");
  const say = (t) => { $("gateStatus").textContent = t; };
  const pulse = setInterval(() => { if ($("bpm")) $("bpm").textContent = 72 + Math.floor(Math.random() * 7); }, 900);

  function keep(unlock) {
    document.cookie = `jv=${unlock}; path=/; SameSite=Strict${location.protocol === "https:" ? "; Secure" : ""}`;
    store.set(sessionStorage, "jarvis_unlock", unlock);
  }
  function enter() {
    stop(gv); clearInterval(pulse); shell.inert = false;
    gate.classList.add("open"); setTimeout(() => gate.remove(), 600);
  }

  const saved = store.get(sessionStorage, "jarvis_unlock");
  if (saved && parseInt(saved, 10) > Date.now() / 1000) { keep(saved); gate.remove(); clearInterval(pulse); }
  else {
    shell.inert = true;
    camera(gv, "user").catch(() => say("Camera unavailable. Use the password."));
  }

  if ($("biometric-gate")) {
    $("gateUnlock").onclick = async () => {
      const r = await post("/api/verify-password", { password: $("gatePass").value });
      if (!r.verified) return say("Wrong password, or too many attempts.");
      if (!r.required) return enter();
      keep(r.unlock);
      say("Password accepted. You may register your face.");
      $("regFace").classList.remove("hidden"); $("enter").classList.remove("hidden");
    };
    $("enter").onclick = enter;
    $("regFace").onclick = async () => {
      try {
        const master_image = grab(gv, 480);
        const r = await post("/api/register-face", { master_image });
        if (!r.ok) return say(r.error);
        store.set(localStorage, "jarvis_master_face", JSON.stringify({ master_image, signature: r.signature }));
        say("Master Face registered on this device.");
      } catch (e) { say(e.message); }
    };
    $("scanFace").onclick = async () => {
      const face = JSON.parse(store.get(localStorage, "jarvis_master_face") || "null");
      if (!face) return say("No Master Face yet. Unlock with the password, then register.");
      const stages = ["1. FACIAL GEOMETRY", "2. EYE RETINA RETICLE", "3. CARDIAC PULSE"];
      let i = 0;
      say(stages[0]);
      const timer = setInterval(() => say(stages[++i % 3]), 900);
      $("scanFace").disabled = true;
      gate.classList.remove("denied");
      try {
        const r = await post("/api/verify-face", { ...face, live_image: grab(gv, 480) });
        clearInterval(timer);
        if (!r.ok) say(r.error);
        else if (r.match) {
          keep(r.unlock); gate.classList.add("granted"); say("IDENTITY CONFIRMED");
          window.jarvisUI.speakText("Identity confirmed. Welcome back, Sir.", true);
          setTimeout(enter, 1500);
        } else {
          gate.classList.add("denied"); say("INTRUDER ALERT // FACE MISMATCH");
          speechSynthesis.speak(new SpeechSynthesisUtterance("Access denied. Unrecognized face detected."));
        }
      } catch (e) { say("Scan failed: " + e.message); }
      clearInterval(timer);
      $("scanFace").disabled = false;
    };
  }

  // ---------- Vision HUD ----------
  document.body.insertAdjacentHTML("beforeend", `
  <div id="vision-hud" class="hidden">
    <div class="vision-view"><video id="visionVideo" playsinline muted></video><span class="cross">⌖</span></div>
    <div id="visionResult">Point the camera at something and press Scan.</div>
    <div class="gate-row"><button class="action-btn accent" id="visionScan">🔍 Scan &amp; Identify</button>
      <button class="action-btn" id="visionMic">🎤 Ask</button><button class="action-btn" id="visionFlip">🔄 Camera</button>
      <button class="action-btn danger" id="visionClose">✕</button></div>
  </div>`);
  const hud = $("vision-hud"), vv = $("visionVideo"), out = $("visionResult");
  let facing = /Android|iPhone|iPad/i.test(navigator.userAgent) ? "environment" : "user";

  async function open() {
    hud.classList.remove("hidden");
    if (!vv.srcObject) await camera(vv, facing).catch((e) => { out.textContent = "Camera error: " + e.message; });
  }
  async function scan(prompt) {
    await open();
    try {
      const image = grab(vv, 1280);
      out.textContent = "Scanning…";
      const r = await post("/api/vision", { image, prompt, device_type: document.body.classList.contains("device-mobile") ? "mobile" : "pc" });
      out.textContent = r.ok ? r.text : r.error;
      if (r.ok) { window.jarvisUI.addMessage("jarvis", r.text, `Vision (${r.model})`); window.jarvisUI.speakText(r.text); }
    } catch (e) { out.textContent = e.message; }
  }
  window.jarvisVision = (text) => (/camera|कैमरा/i.test(text) ? open() : scan(text));
  $("visionTopBtn").onclick = open;
  $("visionScan").onclick = () => scan("Ye kya cheez hai?");
  $("visionFlip").onclick = () => { facing = facing === "user" ? "environment" : "user"; stop(vv); open(); };
  $("visionClose").onclick = () => { stop(vv); hud.classList.add("hidden"); };
  $("visionMic").onclick = () => {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) { out.textContent = "Voice input is not supported in this browser."; return; }
    const rec = new SR();
    rec.lang = "hi-IN";
    rec.onresult = (e) => scan(e.results[0][0].transcript);
    rec.start();
    out.textContent = "Listening…";
  };
})();
