(() => {
  let TOKEN = window.__JARVIS_TOKEN__ || "";
  async function refreshSessionToken() {
    try {
      const res = await fetch("/", { cache: "no-store" });
      if (!res.ok) return false;
      const html = await res.text();
      const m = html.match(/window\.__JARVIS_TOKEN__\s*=\s*"([^"]+)"/);
      if (m && m[1] && !m[1].includes("JARVIS_SESSION_TOKEN")) {
        TOKEN = m[1];
        window.__JARVIS_TOKEN__ = m[1];
        return true;
      }
    } catch {}
    return false;
  }
  const state = {
    mode: "idle", // idle | listening | thinking | speaking
    level: "auto",
    voiceEnabled: true,
    googleApps: [],
    history: [],
    status: null,
    recognition: null,
    isListening: false,
    // Gemini TTS streaming player state
    audioCtx: null,
    ttsAbort: null,
    activeSources: [],
    nextStartTime: 0,
    ttsRequestId: 0,
    autoRepair: localStorage.getItem("jarvis_auto_repair") !== "off",
    lastAutoRepairAt: 0,
    // Tactical Map state (Leaflet + Nominatim + Leaflet Routing Machine)
    map: null,
    mapMarkers: [],
    routingControl: null,
    darkTileLayer: null,
    satelliteGroup: null,
    mapLayerMode: "dark", // "dark" | "satellite"
    roadsOverlayLayer: null,
    roadsOverlayActive: false,
    watchId: null,
    liveTrackActive: false,
    autoFollowGps: false,
    liveGpsMarker: null,
    lastSpeedKmh: 0,
    lastHeadingText: "--",
    lastAccuracyM: null,
    speedLimitKmh: 80,
    lastOverspeedWarnAt: 0,
  };

  // DOM helpers
  const $ = (id) => document.getElementById(id);
  const chatFeed = $("chatFeed");
  const commandInput = $("commandInput");
  const stateLabel = $("stateLabel");

  // --- API Helpers ---
  async function apiGet(path) {
    const res = await fetch(path, { cache: "no-store" });
    return await res.json();
  }

  async function apiPost(path, body, retried = false) {
    const res = await fetch(path, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Jarvis-Token": TOKEN,
      },
      body: JSON.stringify(body || {}),
    });
    if (res.status === 403 && !retried) {
      const ok = await refreshSessionToken();
      if (ok) return await apiPost(path, body, true);
    }
    return await res.json();
  }

  // --- Reactor Canvas Animation ---
  const canvas = $("reactorCanvas");
  const ctx = canvas.getContext("2d");
  let phase = 0;

  function drawReactor() {
    const w = canvas.width;
    const h = canvas.height;
    const cx = w / 2;
    const cy = h / 2;
    ctx.clearRect(0, 0, w, h);

    const speed =
      state.mode === "thinking" ? 0.09 :
      state.mode === "speaking" ? 0.065 :
      state.mode === "listening" ? 0.05 : 0.018;
    phase += speed;

    const baseColor =
      state.mode === "listening" ? "244, 63, 94" :
      state.mode === "thinking" ? "251, 191, 36" :
      state.mode === "speaking" ? "52, 211, 153" : "0, 229, 255";

    const pulse = state.mode === "speaking"
      ? 1 + Math.sin(phase * 4.5) * 0.1
      : 1 + Math.sin(phase * 1.6) * 0.04;

    const grad = ctx.createRadialGradient(cx, cy, 8, cx, cy, 72 * pulse);
    grad.addColorStop(0, `rgba(${baseColor}, 0.85)`);
    grad.addColorStop(0.35, `rgba(${baseColor}, 0.25)`);
    grad.addColorStop(1, `rgba(${baseColor}, 0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, 72 * pulse, 0, Math.PI * 2);
    ctx.fill();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(phase);
    ctx.strokeStyle = `rgba(${baseColor}, 0.85)`;
    ctx.lineWidth = 4;
    for (let i = 0; i < 6; i++) {
      const a0 = (i * Math.PI) / 3 + 0.14;
      const a1 = ((i + 1) * Math.PI) / 3 - 0.14;
      ctx.beginPath();
      ctx.arc(0, 0, 56, a0, a1);
      ctx.stroke();
    }
    ctx.restore();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-phase * 1.5);
    ctx.setLineDash([7, 7]);
    ctx.strokeStyle = `rgba(${baseColor}, 0.55)`;
    ctx.lineWidth = 2.5;
    ctx.beginPath();
    ctx.arc(0, 0, 42, 0, Math.PI * 2);
    ctx.stroke();
    ctx.restore();

    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(phase * 0.8);
    ctx.strokeStyle = `rgba(255, 255, 255, 0.8)`;
    ctx.lineWidth = 2;
    ctx.beginPath();
    for (let i = 0; i < 6; i++) {
      const a = (i * Math.PI) / 3;
      const x = Math.cos(a) * 26 * pulse;
      const y = Math.sin(a) * 26 * pulse;
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.closePath();
    ctx.stroke();
    ctx.restore();

    ctx.fillStyle = `rgba(235, 252, 255, 0.95)`;
    ctx.shadowColor = `rgb(${baseColor})`;
    ctx.shadowBlur = 18;
    ctx.beginPath();
    ctx.arc(cx, cy, 13 * pulse, 0, Math.PI * 2);
    ctx.fill();
    ctx.shadowBlur = 0;

    requestAnimationFrame(drawReactor);
  }
  drawReactor();

  function setMode(mode, label) {
    state.mode = mode;
    const map = {
      idle: "STANDBY — READY",
      listening: "LISTENING TO VOICE...",
      thinking: "PROCESSING REQUEST...",
      speaking: "SPEAKING (GEMINI TTS · PUCK)...",
    };
    stateLabel.textContent = label || map[mode] || "READY";
  }

  // --- Gemini TTS Low-Latency Streaming Audio Player (Web Audio API) ---
  function ensureAudioContext() {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!state.audioCtx) {
      state.audioCtx = new AudioCtx();
    }
    if (state.audioCtx.state === "suspended") {
      state.audioCtx.resume().catch(() => {});
    }
    return state.audioCtx;
  }

  function stopSpeaking() {
    state.ttsRequestId += 1;
    if (state.ttsAbort) {
      try { state.ttsAbort.abort(); } catch {}
      state.ttsAbort = null;
    }
    for (const src of state.activeSources) {
      try { src.stop(); } catch {}
      try { src.disconnect(); } catch {}
    }
    state.activeSources = [];
    state.nextStartTime = 0;
    if (state.mode === "speaking") {
      setMode("idle");
    }
  }

  function int16BytesToFloat32(bytes) {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const sampleCount = Math.floor(bytes.byteLength / 2);
    const float32 = new Float32Array(sampleCount);
    for (let i = 0; i < sampleCount; i++) {
      float32[i] = view.getInt16(i * 2, true) / 32768.0;
    }
    return float32;
  }

  // Split long notes cleanly at paragraph/sentence boundaries so Jarvis speaks EVERY word (never truncates)
  function splitSpeechChunks(text, maxLen = 1000) {
    if (text.length <= maxLen) return [text];
    const chunks = [];
    const blocks = text.split(/\n+/).map((b) => b.trim()).filter(Boolean);
    let current = "";
    const pushPiece = (piece) => {
      if (!piece) return;
      if (!current) {
        current = piece;
      } else if (current.length + 1 + piece.length <= maxLen) {
        current += " " + piece;
      } else {
        chunks.push(current);
        current = piece;
      }
    };

    for (const block of blocks) {
      if (block.length <= maxLen) {
        pushPiece(block);
      } else {
        // Split oversized paragraph by sentence endings (English + Hindi purna viram ।)
        const sentences = block.match(/[^.!?।]+[.!?।]*\s*/g) || [block];
        for (const s of sentences) {
          const st = s.trim();
          if (!st) continue;
          if (st.length <= maxLen) {
            pushPiece(st);
          } else {
            // Hard wrap only if a single sentence has no punctuation at all
            for (let i = 0; i < st.length; i += maxLen) {
              pushPiece(st.slice(i, i + maxLen).trim());
            }
          }
        }
      }
    }
    if (current) chunks.push(current);
    return chunks.length ? chunks : [text];
  }

  async function speakText(text, force = false) {
    if ((!state.voiceEnabled && !force) || !text) return;

    // Cancel any ongoing speech immediately for responsive barge-in
    stopSpeaking();
    const myReqId = state.ttsRequestId;
    const ac = ensureAudioContext();
    const controller = new AbortController();
    state.ttsAbort = controller;

    const clean = text
      .replace(/```[\s\S]*?```/g, " code block omitted ")
      .replace(/[*_#`]/g, "")
      .replace(/https?:\/\/\S+/g, " link ")
      .replace(/\s+\n/g, "\n")
      .trim();
    if (!clean) return;

    const chunks = splitSpeechChunks(clean, 1000);
    state.nextStartTime = ac.currentTime + 0.06;
    let startedPlayback = false;
    let allChunksStreamed = false;

    try {
      for (let idx = 0; idx < chunks.length; idx++) {
        if (myReqId !== state.ttsRequestId) return;
        const partText = chunks[idx];
        const partLabel = chunks.length > 1 ? ` · ${idx + 1}/${chunks.length}` : "";
        if (!startedPlayback) {
          setMode("thinking", `STREAMING GEMINI TTS (PUCK${partLabel})...`);
        }

        let resp = await fetch("/api/tts/stream", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Jarvis-Token": TOKEN,
          },
          body: JSON.stringify({ text: partText }),
          signal: controller.signal,
        });

        if (resp.status === 403 && (await refreshSessionToken())) {
          resp = await fetch("/api/tts/stream", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-Jarvis-Token": TOKEN,
            },
            body: JSON.stringify({ text: partText }),
            signal: controller.signal,
          });
        }

        if (myReqId !== state.ttsRequestId) return;

        if (!resp.ok) {
          let errMsg = `Gemini TTS HTTP ${resp.status}`;
          try {
            const errJson = await resp.json();
            if (errJson.error) errMsg = errJson.error;
          } catch {}
          if (state.activeSources.length === 0) setMode("idle");
          if (force || resp.status === 401 || resp.status === 429) {
            addMessage("jarvis", errMsg, "Gemini TTS");
          }
          return;
        }

        const ctype = (resp.headers.get("Content-Type") || "").toLowerCase();
        const fmt = (resp.headers.get("X-TTS-Format") || (ctype.includes("mpeg") ? "mp3" : "pcm")).toLowerCase();
        const sampleRate = parseInt(resp.headers.get("X-Audio-Sample-Rate") || "24000", 10) || 24000;
        const usedModel = resp.headers.get("X-TTS-Model") || "gemini-tts";
        const usedVoice = resp.headers.get("X-TTS-Voice") || "Puck";
        const speakBanner = `SPEAKING (${usedModel.toUpperCase()} · ${usedVoice.toUpperCase()}${partLabel})...`;

        if (fmt === "mp3") {
          const arrBuf = await resp.arrayBuffer();
          if (myReqId !== state.ttsRequestId) return;
          const decoded = await ac.decodeAudioData(arrBuf.slice(0));
          if (myReqId !== state.ttsRequestId) return;
          const src = ac.createBufferSource();
          src.buffer = decoded;
          src.connect(ac.destination);
          const startAt = Math.max(ac.currentTime + 0.01, state.nextStartTime);
          src.start(startAt);
          state.nextStartTime = startAt + decoded.duration;
          state.activeSources.push(src);
          startedPlayback = true;
          setMode("speaking", speakBanner);
          src.onended = () => {
            state.activeSources = state.activeSources.filter((s) => s !== src);
            if (myReqId === state.ttsRequestId && state.activeSources.length === 0 && allChunksStreamed) {
              setMode("idle");
            }
          };
          continue;
        }

        // Raw 16-bit mono PCM low-latency streaming path (Gemini TTS Puck)
        const reader = resp.body.getReader();
        let leftover = null;

        while (true) {
          const { value, done } = await reader.read();
          if (myReqId !== state.ttsRequestId) {
            try { await reader.cancel(); } catch {}
            return;
          }
          if (done) break;
          if (!value || value.byteLength === 0) continue;

          let merged;
          if (leftover) {
            merged = new Uint8Array(leftover.byteLength + value.byteLength);
            merged.set(leftover, 0);
            merged.set(value, leftover.byteLength);
            leftover = null;
          } else {
            merged = value;
          }

          if (merged.byteLength % 2 === 1) {
            leftover = merged.slice(merged.byteLength - 1);
            merged = merged.subarray(0, merged.byteLength - 1);
          }
          if (merged.byteLength < 2) continue;

          const floats = int16BytesToFloat32(merged);
          const audioBuffer = ac.createBuffer(1, floats.length, sampleRate);
          audioBuffer.copyToChannel(floats, 0);

          const src = ac.createBufferSource();
          src.buffer = audioBuffer;
          src.connect(ac.destination);

          const startAt = Math.max(ac.currentTime + 0.01, state.nextStartTime);
          src.start(startAt);
          state.nextStartTime = startAt + audioBuffer.duration;
          state.activeSources.push(src);

          if (!startedPlayback || idx > 0) {
            startedPlayback = true;
            setMode("speaking", speakBanner);
          }

          src.onended = () => {
            state.activeSources = state.activeSources.filter((s) => s !== src);
            if (myReqId === state.ttsRequestId && state.activeSources.length === 0 && allChunksStreamed) {
              setMode("idle");
            }
          };
        }
      }

      allChunksStreamed = true;
      if (myReqId === state.ttsRequestId && state.activeSources.length === 0) {
        setMode("idle");
      }
    } catch (err) {
      if (err && err.name === "AbortError") return;
      if (myReqId === state.ttsRequestId) {
        if (state.activeSources.length === 0) setMode("idle");
        if (force) {
          addMessage("jarvis", `Gemini TTS streaming error: ${err.message}`, "Gemini TTS");
        }
      }
    } finally {
      if (state.ttsAbort === controller) {
        state.ttsAbort = null;
      }
    }
  }

  // --- Voice Input (Microphone SpeechRecognition) ---
  function initVoiceRecognition() {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) {
      $("micBtn").title = "Voice recognition requires Chrome or Edge";
      return;
    }
    const rec = new SR();
    rec.lang = "en-IN"; // Understands English & Hinglish nicely
    rec.interimResults = false;
    rec.maxAlternatives = 1;

    rec.onstart = () => {
      state.isListening = true;
      $("micBtn").classList.add("listening");
      $("mapJarvisOrb")?.classList.add("listening");
      setMode("listening");
    };
    rec.onend = () => {
      state.isListening = false;
      $("micBtn").classList.remove("listening");
      $("mapJarvisOrb")?.classList.remove("listening");
      if (state.mode === "listening") setMode("idle");
    };
    rec.onerror = (ev) => {
      state.isListening = false;
      $("micBtn").classList.remove("listening");
      $("mapJarvisOrb")?.classList.remove("listening");
      setMode("idle");
      if (ev.error !== "no-speech" && ev.error !== "aborted") {
        addMessage("jarvis", `Voice input notice: ${ev.error}. You can also type your command below.`, "Voice Input");
      }
    };
    rec.onresult = (ev) => {
      const transcript = ev.results?.[0]?.[0]?.transcript || "";
      if (transcript.trim()) {
        commandInput.value = transcript.trim();
        handleCommand(transcript.trim());
      }
    };
    state.recognition = rec;
  }

  // --- Chat UI ---
  function addMessage(role, text, sourceLabel = "", extras = {}) {
    const div = document.createElement("div");
    div.className = `msg ${role}`;

    const meta = document.createElement("div");
    meta.className = "msg-meta";
    const who = document.createElement("span");
    who.textContent = role === "user"
      ? `YOU · ${new Date().toLocaleTimeString()}`
      : `${(state.status?.assistantName || "J.A.R.V.I.S.").toUpperCase()}${sourceLabel ? " · " + sourceLabel : ""}`;
    meta.appendChild(who);

    if (role === "jarvis") {
      const actions = document.createElement("div");
      actions.className = "msg-actions";
      const spkBtn = document.createElement("button");
      spkBtn.className = "msg-mini-btn";
      spkBtn.textContent = "🔊 Speak (Puck)";
      spkBtn.onclick = () => speakText(text, true);
      const cpyBtn = document.createElement("button");
      cpyBtn.className = "msg-mini-btn";
      cpyBtn.textContent = "Copy";
      cpyBtn.onclick = () => navigator.clipboard?.writeText(text);
      actions.appendChild(spkBtn);
      actions.appendChild(cpyBtn);
      meta.appendChild(actions);
    }

    const body = document.createElement("div");
    body.textContent = text;

    div.appendChild(meta);
    div.appendChild(body);

    if (extras.image && extras.image.url) {
      const wrap = document.createElement("div");
      wrap.className = "msg-image-wrap";
      const img = document.createElement("img");
      img.className = "msg-gen-img";
      img.src = extras.image.url;
      img.alt = extras.image.prompt || "Generated image";
      img.title = "Click to open full size";
      img.onclick = () => window.open(extras.image.url, "_blank", "noopener");

      const act = document.createElement("div");
      act.className = "img-actions";
      const dl = document.createElement("a");
      dl.href = extras.image.url;
      dl.download = extras.image.filename || "jarvis_image.png";
      dl.textContent = "💾 Download";
      const folderBtn = document.createElement("button");
      folderBtn.textContent = "📁 Open Folder";
      folderBtn.onclick = () => runAction({ action: "open_path", path: "images" });
      act.appendChild(dl);
      act.appendChild(folderBtn);

      wrap.appendChild(img);
      wrap.appendChild(act);
      div.appendChild(wrap);
    }

    if (extras.results && extras.results.length) {
      const list = document.createElement("div");
      list.className = "file-results";
      extras.results.forEach((item) => {
        const b = document.createElement("button");
        b.className = "file-result-btn";
        b.textContent = `${item.isDir ? "📁" : "📄"} ${item.name} — ${item.path}`;
        b.onclick = () => runAction({ action: "open_path", path: item.path });
        list.appendChild(b);
      });
      div.appendChild(list);
    }

    if (extras.references && extras.references.length) {
      const refs = document.createElement("div");
      refs.className = "msg-refs";
      extras.references.forEach((r) => {
        const a = document.createElement("a");
        a.href = r.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        a.textContent = `🔗 ${r.title}`;
        refs.appendChild(a);
      });
      div.appendChild(refs);
    }

    chatFeed.appendChild(div);
    chatFeed.scrollTop = chatFeed.scrollHeight;
  }

  // --- Image Generation Helper ---
  async function generateImage(promptText) {
    const p = promptText.trim();
    if (!p) {
      addMessage("jarvis", "Please describe what image you want me to create.", "Image Generator");
      return;
    }
    setMode("thinking", "GENERATING IMAGE...");
    try {
      const res = await apiPost("/api/image/generate", { prompt: p });
      setMode("idle");
      if (res.ok) {
        const label = res.usedFallback
          ? `${res.model} (Free Fallback)`
          : `Gemini Image (${res.model})`;
        let caption = `Here is your generated image for: "${p}"\nSaved locally as: ${res.filename}`;
        if (res.note) caption += `\n(${res.note})`;
        addMessage("jarvis", caption, label, {
          image: { url: res.url, filename: res.filename, prompt: p },
        });
        speakText("Your image is ready, Boss! I have displayed it on screen and saved it locally.");
      } else {
        addMessage("jarvis", res.error || "Could not generate that image.", "Image Error");
        speakText("Sorry Boss, I could not generate that image right now.");
      }
    } catch (err) {
      setMode("idle");
      addMessage("jarvis", `Image generation error: ${err.message}`, "Image Error");
    }
  }

  // --- Self-Repair / Auto-Heal Mode ---
  async function runSelfRepair(options = {}) {
    const { silent = false, clearCooldowns = true } = options;
    if (silent) {
      const now = Date.now();
      if (now - state.lastAutoRepairAt < 30000) return null; // debounce 30s
      state.lastAutoRepairAt = now;
    } else {
      setMode("thinking", "RUNNING SELF-REPAIR DIAGNOSTICS...");
    }
    try {
      const res = await apiPost("/api/repair", { clearCooldowns });
      if (!silent) setMode("idle");
      if (res && res.ok) {
        const lines = (res.checks || []).join("\n");
        const title = res.fixedCount > 0 ? `Auto-Repair (${res.fixedCount} Fixed)` : "Self-Check Healthy";
        if (!silent || res.fixedCount > 0) {
          addMessage("jarvis", `${res.message}\n\n${lines}`, title);
          if (!silent) speakText(res.message);
        }
        await loadStatus();
        return res;
      }
      if (!silent) addMessage("jarvis", res?.error || "Self-repair returned an error.", "Self-Repair");
    } catch (err) {
      if (!silent) {
        setMode("idle");
        addMessage("jarvis", `Self-repair could not reach server: ${err.message}`, "Self-Repair");
      }
    }
    return null;
  }

  // Background Auto-Repair watchdog (every 45s while Auto-Repair mode is ON)
  setInterval(async () => {
    if (!state.autoRepair) return;
    try {
      const h = await apiGet("/api/tts/health");
      if (!h || !h.ok) {
        await runSelfRepair({ silent: true, clearCooldowns: false });
      }
    } catch {
      await refreshSessionToken();
      await runSelfRepair({ silent: true, clearCooldowns: false });
    }
  }, 45000);

  // =====================================================================
  // In-Built Futuristic Tactical Map & Voice Turn-by-Turn Navigation
  // (Leaflet.js + CartoDB dark_all + OpenStreetMap Nominatim + LRM)
  // =====================================================================
  function setMapStatus(label) {
    const el = $("mapStatusTitle");
    if (el) el.textContent = label;
  }

  function showMapPanel() {
    const panel = $("jarvisMapPanel");
    if (!panel) return false;
    panel.classList.remove("hidden");
    window.jarvisGlobe?.hide(); // every map action returns to the flat map

    if (typeof L === "undefined") {
      addMessage("jarvis", "Map library (Leaflet.js) could not load. Please check your internet connection.", "Tactical Map");
      return false;
    }

    if (!state.map) {
      const mapEl = $("jarvisMap");
      if (mapEl) mapEl.classList.toggle("dark-mode", state.mapLayerMode === "dark");
      state.map = L.map("jarvisMap", {
        zoomControl: true, maxZoom: 21, minZoom: 3, maxBounds: [[-90, -180], [90, 180]], maxBoundsViscosity: 1.0,
      }).setView([20.5937, 78.9629], 5);
      window.jarvisGlobe?.attach(state.map);

      state.darkTileLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
        attribution: "&copy; OpenStreetMap contributors",
        noWrap: true,
        maxNativeZoom: 19,
        maxZoom: 21,
      });

      const esriSatellite = L.tileLayer(
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        {
          attribution: "Tiles &copy; Esri",
          noWrap: true,
          maxNativeZoom: 18,
          maxZoom: 21,
          className: "jarvis-sat-tiles",
        }
      );
      const esriRoads = L.tileLayer(
        "https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Transportation/MapServer/tile/{z}/{y}/{x}",
        {
          noWrap: true,
          maxNativeZoom: 18,
          maxZoom: 21,
          opacity: 0.9,
        }
      );
      const esriLabels = L.tileLayer(
        "https://services.arcgisonline.com/ArcGIS/rest/services/Reference/World_Boundaries_and_Places/MapServer/tile/{z}/{y}/{x}",
        {
          noWrap: true,
          maxNativeZoom: 18,
          maxZoom: 21,
          opacity: 0.95,
        }
      );
      state.satelliteGroup = L.layerGroup([esriSatellite, esriRoads, esriLabels]);

      if (state.mapLayerMode === "satellite") {
        state.satelliteGroup.addTo(state.map);
      } else {
        state.darkTileLayer.addTo(state.map);
      }

      // Free high-detail transportation & transit overlay (memomaps.de)
      state.roadsOverlayLayer = L.tileLayer("https://tile.memomaps.de/tilegen/{z}/{x}/{y}.png", {
        attribution: "&copy; MeMoMaps &copy; OpenStreetMap",
        noWrap: true,
        maxNativeZoom: 18,
        maxZoom: 21,
        opacity: 0.65,
      });
      if (state.roadsOverlayActive) {
        state.roadsOverlayLayer.addTo(state.map);
      }
    }

    // Always invalidate size after unhiding so grey/broken tiles never appear
    requestAnimationFrame(() => {
      if (state.map) state.map.invalidateSize(true);
    });
    setTimeout(() => {
      if (state.map) state.map.invalidateSize(true);
    }, 220);
    return true;
  }

  function closeMapPanel() {
    const panel = $("jarvisMapPanel");
    if (panel) panel.classList.add("hidden");
  }

  function clearMapLayers() {
    if (!state.map) return;
    if (state.routingControl) {
      try { state.map.removeControl(state.routingControl); } catch {}
      state.routingControl = null;
    }
    for (const mk of state.mapMarkers) {
      try { state.map.removeLayer(mk); } catch {}
    }
    state.mapMarkers = [];
    if (state.liveGpsMarker) {
      try { state.map.removeLayer(state.liveGpsMarker); } catch {}
      state.liveGpsMarker = null;
    }
  }

  function makeMapIcon(cls) {
    return L.divIcon({
      className: "",
      html: `<div class="${cls}"></div>`,
      iconSize: [18, 18],
      iconAnchor: [9, 9],
      popupAnchor: [0, -10],
    });
  }

  function getLiveGpsPosition() {
    return new Promise((resolve, reject) => {
      if (!navigator.geolocation) {
        reject(new Error("Geolocation is not supported by this browser."));
        return;
      }
      navigator.geolocation.getCurrentPosition(
        (pos) => resolve({
          lat: pos.coords.latitude,
          lon: pos.coords.longitude,
          acc: pos.coords.accuracy,
          accuracy: pos.coords.accuracy,
          speed: pos.coords.speed,
          heading: pos.coords.heading,
        }),
        (err) => {
          if (err.code === 1) reject(new Error("Location permission denied. Please allow location access in your browser."));
          else if (err.code === 2) reject(new Error("GPS signal unavailable right now."));
          else reject(new Error("Timed out while acquiring your live GPS location."));
        },
        { enableHighAccuracy: true, timeout: 12000, maximumAge: 15000 }
      );
    });
  }

  async function geocodeNominatim(place) {
    const url = `https://nominatim.openstreetmap.org/search?format=json&limit=1&q=${encodeURIComponent(place)}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) throw new Error(`Map search service returned HTTP ${res.status}.`);
    const data = await res.json();
    if (!Array.isArray(data) || data.length === 0) return null;
    return {
      lat: parseFloat(data[0].lat),
      lon: parseFloat(data[0].lon),
      displayName: data[0].display_name || place,
    };
  }

  function formatEta(totalSeconds) {
    const mins = Math.max(1, Math.round(totalSeconds / 60));
    if (mins < 60) return `${mins} minutes`;
    const hrs = Math.floor(mins / 60);
    const rem = mins % 60;
    return rem > 0 ? `${hrs} hours ${rem} minutes` : `${hrs} hours`;
  }

  async function showLiveGpsOnMap() {
    if (!showMapPanel()) return;
    clearMapLayers();
    setMapStatus("ACQUIRING LIVE GPS...");
    try {
      const gps = await getLiveGpsPosition();
      state.map.flyTo([gps.lat, gps.lon], 15, { duration: 1.2 });
      const marker = L.marker([gps.lat, gps.lon], { icon: makeMapIcon("jarvis-gps-marker") })
        .addTo(state.map)
        .bindPopup(`<b>Live GPS Location</b><br/>Lat: ${gps.lat.toFixed(5)}<br/>Lon: ${gps.lon.toFixed(5)}`)
        .openPopup();
      state.mapMarkers.push(marker);
      setMapStatus(`LIVE GPS LOCKED · ${gps.lat.toFixed(4)}, ${gps.lon.toFixed(4)}`);
      const msg = `Live GPS location locked at latitude ${gps.lat.toFixed(3)}, longitude ${gps.lon.toFixed(3)}.`;
      addMessage("jarvis", msg, "Tactical Map · GPS");
      speakText(msg);
    } catch (err) {
      setMapStatus("GPS ACCESS UNAVAILABLE");
      const msg = `Could not get your live GPS location. ${err.message}`;
      addMessage("jarvis", msg, "Tactical Map · Warning");
      speakText(msg);
    }
  }

  async function searchPlaceOnMap(query) {
    const q = (query || "").trim();
    if (!q) {
      addMessage("jarvis", "Please tell me which place you want to see on the map.", "Tactical Map");
      return;
    }
    if (!showMapPanel()) return;
    clearMapLayers();
    setMapStatus(`SCANNING: ${q.toUpperCase()}...`);
    try {
      const hit = await geocodeNominatim(q);
      if (!hit) {
        setMapStatus("TARGET NOT FOUND");
        const msg = `Sorry, I could not find "${q}" on the map. Please try a more specific place name.`;
        addMessage("jarvis", msg, "Tactical Map");
        speakText(msg);
        return;
      }
      state.map.flyTo([hit.lat, hit.lon], 13, { duration: 1.4 });
      const marker = L.marker([hit.lat, hit.lon], { icon: makeMapIcon("jarvis-target-marker") })
        .addTo(state.map)
        .bindPopup(`<b>Target: ${q}</b><br/>${hit.displayName}`)
        .openPopup();
      state.mapMarkers.push(marker);
      setMapStatus(`TARGET LOCKED · ${q.toUpperCase()}`);
      const shortName = hit.displayName.split(",").slice(0, 2).join(", ");
      const msg = `Target locked. Showing map of ${shortName}.`;
      addMessage("jarvis", `${msg}\n${hit.displayName}`, "Tactical Map");
      speakText(msg);
    } catch (err) {
      setMapStatus("MAP SEARCH ERROR");
      const msg = `Map search error: ${err.message}`;
      addMessage("jarvis", msg, "Tactical Map · Error");
      speakText(msg);
    }
  }

  async function navigateToPlaceOnMap(destination) {
    const q = (destination || "").trim();
    if (!q) {
      addMessage("jarvis", "Please tell me where you want to navigate.", "Tactical Map");
      return;
    }
    if (!showMapPanel()) return;
    if (typeof L.Routing === "undefined") {
      addMessage("jarvis", "Leaflet Routing Machine could not load. Please check your internet connection.", "Tactical Map");
      return;
    }
    clearMapLayers();
    setMapStatus(`CALCULATING ROUTE TO: ${q.toUpperCase()}...`);
    try {
      const [gps, dest] = await Promise.all([getLiveGpsPosition(), geocodeNominatim(q)]);
      if (!dest) {
        setMapStatus("DESTINATION NOT FOUND");
        const msg = `Sorry, I could not find the destination "${q}".`;
        addMessage("jarvis", msg, "Navigation");
        speakText(msg);
        return;
      }

      const startMarker = L.marker([gps.lat, gps.lon], { icon: makeMapIcon("jarvis-gps-marker") })
        .addTo(state.map)
        .bindPopup("<b>Live GPS Location</b>");
      const endMarker = L.marker([dest.lat, dest.lon], { icon: makeMapIcon("jarvis-target-marker") })
        .addTo(state.map)
        .bindPopup(`<b>Destination: ${q}</b><br/>${dest.displayName}`);
      state.mapMarkers.push(startMarker, endMarker);

      state.routingControl = L.Routing.control({
        waypoints: [L.latLng(gps.lat, gps.lon), L.latLng(dest.lat, dest.lon)],
        routeWhileDragging: false,
        showAlternatives: false,
        addWaypoints: false,
        fitSelectedRoutes: true,
        createMarker: () => null,
        lineOptions: {
          styles: [{ color: "#00f3ff", opacity: 0.92, weight: 5, className: "jarvis-route-line" }],
        },
      })
        .on("routesfound", (e) => {
          const route = e.routes && e.routes[0];
          if (!route || !route.summary) return;
          const distKm = (route.summary.totalDistance / 1000).toFixed(1);
          const etaText = formatEta(route.summary.totalTime);
          const firstInstr = route.instructions && route.instructions[0]
            ? route.instructions[0].text
            : "proceed along the highlighted route";
          setMapStatus(`ROUTE LOCKED · ${distKm} KM · ${etaText.toUpperCase()}`);
          const spokenSummary = `Route locked. Total distance is ${distKm} kilometers, estimated time is ${etaText}. Head ${firstInstr}.`;
          addMessage("jarvis", `🧭 ${spokenSummary}\nDestination: ${dest.displayName}`, "Turn-by-Turn Navigation");
          speakText(spokenSummary);
        })
        .on("routingerror", () => {
          setMapStatus("ROUTING UNAVAILABLE");
          const msg = `Could not calculate a driving route to ${q}.`;
          addMessage("jarvis", msg, "Navigation Error");
          speakText(msg);
        })
        .addTo(state.map);

      requestAnimationFrame(() => state.map && state.map.invalidateSize(true));
    } catch (err) {
      setMapStatus("NAVIGATION FAILED");
      const msg = `Navigation error. ${err.message}`;
      addMessage("jarvis", msg, "Navigation Warning");
      speakText(msg);
    }
  }

  function setMapLayerMode(mode, announce = true) {
    const targetMode = mode === "satellite" ? "satellite" : "dark";
    state.mapLayerMode = targetMode;
    if (!showMapPanel()) return;

    const mapEl = $("jarvisMap");
    const btn = $("mapLayerBtn");
    if (targetMode === "satellite") {
      if (mapEl) mapEl.classList.remove("dark-mode");
      if (state.map.hasLayer(state.darkTileLayer)) state.map.removeLayer(state.darkTileLayer);
      if (!state.map.hasLayer(state.satelliteGroup)) state.satelliteGroup.addTo(state.map);
      if (btn) {
        btn.textContent = "🗺️ Dark Map";
        btn.classList.add("satellite-active");
      }
      setMapStatus("SATELLITE VIEW · WORLD IMAGERY");
      if (announce) {
        const msg = "Satellite view activated.";
        addMessage("jarvis", msg, "Tactical Map");
        speakText(msg);
      }
    } else {
      if (mapEl) mapEl.classList.add("dark-mode");
      if (state.map.hasLayer(state.satelliteGroup)) state.map.removeLayer(state.satelliteGroup);
      if (!state.map.hasLayer(state.darkTileLayer)) state.darkTileLayer.addTo(state.map);
      if (btn) {
        btn.textContent = "🛰️ Satellite";
        btn.classList.remove("satellite-active");
      }
      setMapStatus("DARK MAP VIEW · OPENSTREETMAP");
      if (announce) {
        const msg = "Dark map view restored.";
        addMessage("jarvis", msg, "Tactical Map");
        speakText(msg);
      }
    }
    requestAnimationFrame(() => state.map && state.map.invalidateSize(true));
  }

  function headingToCompass(deg) {
    if (deg === null || deg === undefined || Number.isNaN(deg)) return "--";
    const dirs = ["N", "NE", "E", "SE", "S", "SW", "W", "NW"];
    const idx = Math.round(((deg % 360) + 360) % 360 / 45) % 8;
    return dirs[idx];
  }

  function updateSpeedometerHud(coords) {
    const speedMs = coords && typeof coords.speed === "number" && coords.speed >= 0 ? coords.speed : 0;
    const speedKmh = Math.round(speedMs * 3.6);
    const compass = headingToCompass(coords ? coords.heading : null);
    const acc = coords && typeof coords.accuracy === "number" ? Math.round(coords.accuracy) : null;

    state.lastSpeedKmh = speedKmh;
    state.lastHeadingText = compass;
    state.lastAccuracyM = acc;

    const hud = $("speedometerHud");
    const valEl = $("speedoValue");
    const hdEl = $("speedoHeading");
    const acEl = $("speedoAccuracy");
    if (valEl) valEl.textContent = String(speedKmh);
    if (hdEl) hdEl.textContent = `🧭 ${compass}`;
    if (acEl) acEl.textContent = acc !== null ? `📡 ±${acc} m` : "📡 ±-- m";

    if (hud) {
      if (speedKmh > state.speedLimitKmh) {
        hud.classList.add("overspeed");
        const now = Date.now();
        if (now - state.lastOverspeedWarnAt >= 30000) {
          state.lastOverspeedWarnAt = now;
          const warnMsg = `Warning: Speed exceeds ${state.speedLimitKmh} kilometers per hour. Please drive safely.`;
          addMessage("jarvis", `🚨 ${warnMsg} (Current: ${speedKmh} km/h)`, "Over-Speed Alert");
          speakText(warnMsg, true);
        }
      } else {
        hud.classList.remove("overspeed");
      }
    }
  }

  function updateLiveMarker(lat, lon, acc, centerCamera = false) {
    if (!state.map) return;
    if (!state.liveGpsMarker) {
      state.liveGpsMarker = L.marker([lat, lon], { icon: makeMapIcon("jarvis-gps-marker") })
        .addTo(state.map)
        .bindPopup(`<b>Live GPS Location</b><br/>Speed: ${state.lastSpeedKmh} km/h<br/>Accuracy: ±${Math.round(acc || 0)} m`);
    } else {
      state.liveGpsMarker.setLatLng([lat, lon]);
      state.liveGpsMarker.setPopupContent(`<b>Live GPS Location</b><br/>Speed: ${state.lastSpeedKmh} km/h<br/>Accuracy: ±${Math.round(acc || 0)} m`);
    }
    if (centerCamera) {
      state.map.panTo([lat, lon], { animate: true, duration: 0.6 });
    }
  }

  function startLiveTracking(autoFollow = true, announce = true) {
    if (!showMapPanel()) return;
    if (!navigator.geolocation) {
      const msg = "Geolocation is not supported by this browser.";
      addMessage("jarvis", msg, "Live GPS");
      speakText(msg);
      return;
    }

    state.autoFollowGps = autoFollow;
    if (state.watchId !== null) {
      if (announce) {
        const msg = "Live GPS tracking is already active.";
        addMessage("jarvis", msg, "Live Tracking");
        speakText(msg);
      }
      return;
    }

    state.liveTrackActive = true;
    const btn = $("mapTrackBtn");
    if (btn) {
      btn.classList.add("track-active");
      btn.textContent = "📡 Tracking ON";
    }
    setMapStatus("LIVE GPS TRACKING ACTIVE...");

    let firstFix = true;
    state.watchId = navigator.geolocation.watchPosition(
      (pos) => {
        updateSpeedometerHud(pos.coords);
        if (firstFix && state.map) {
          firstFix = false;
          state.map.flyTo([pos.coords.latitude, pos.coords.longitude], 16, { duration: 1.0 });
        }
        updateLiveMarker(pos.coords.latitude, pos.coords.longitude, pos.coords.accuracy, state.autoFollowGps && !firstFix);
        setMapStatus(`LIVE TRACK · ${state.lastSpeedKmh} KM/H · ${state.lastHeadingText}`);
      },
      (err) => {
        const errMsg = err.code === 1
          ? "Location permission denied. Please allow location access in your browser."
          : "Live GPS signal unavailable right now.";
        setMapStatus("GPS TRACKING ERROR");
        addMessage("jarvis", errMsg, "Live Tracking · Warning");
        speakText(errMsg);
        stopLiveTracking(false);
      },
      { enableHighAccuracy: true, maximumAge: 2000, timeout: 15000 }
    );

    if (announce) {
      const msg = "Live GPS tracking and speedometer HUD activated.";
      addMessage("jarvis", msg, "Live Tracking");
      speakText(msg);
    }
  }

  function stopLiveTracking(announce = true) {
    if (state.watchId !== null) {
      navigator.geolocation.clearWatch(state.watchId);
      state.watchId = null;
    }
    state.liveTrackActive = false;
    state.autoFollowGps = false;
    const btn = $("mapTrackBtn");
    if (btn) {
      btn.classList.remove("track-active");
      btn.textContent = "📡 Live Track";
    }
    if (announce) {
      setMapStatus("LIVE TRACKING STOPPED");
      const msg = "Live GPS tracking stopped.";
      addMessage("jarvis", msg, "Live Tracking");
      speakText(msg);
    }
  }

  function toggleRoadsOverlay(forceState = null, announce = false) {
    if (!showMapPanel()) return;
    const next = forceState === null ? !state.roadsOverlayActive : Boolean(forceState);
    state.roadsOverlayActive = next;
    const btn = $("mapRoadsBtn");

    if (next) {
      if (state.roadsOverlayLayer && !state.map.hasLayer(state.roadsOverlayLayer)) {
        state.roadsOverlayLayer.addTo(state.map);
      }
      if (btn) btn.classList.add("roads-active");
      setMapStatus("ROADS & TRANSIT OVERLAY ON");
      if (announce) {
        const msg = "Roads and transit network overlay enabled.";
        addMessage("jarvis", msg, "Tactical Map");
        speakText(msg);
      }
    } else {
      if (state.roadsOverlayLayer && state.map.hasLayer(state.roadsOverlayLayer)) {
        state.map.removeLayer(state.roadsOverlayLayer);
      }
      if (btn) btn.classList.remove("roads-active");
      setMapStatus("ROADS OVERLAY OFF");
      if (announce) {
        const msg = "Roads overlay turned off.";
        addMessage("jarvis", msg, "Tactical Map");
        speakText(msg);
      }
    }
  }

  async function checkCurrentSpeed() {
    if (!showMapPanel()) return;
    const hud = $("speedometerHud");
    if (hud) {
      hud.classList.add("hud-highlight");
      setTimeout(() => hud.classList.remove("hud-highlight"), 2500);
    }
    if (!state.liveTrackActive) {
      startLiveTracking(true, false);
      try {
        const gps = await getLiveGpsPosition();
        updateSpeedometerHud(gps);
        updateLiveMarker(gps.lat, gps.lon, gps.acc, true);
      } catch (err) {
        const msg = `Could not read your live speed. ${err.message}`;
        addMessage("jarvis", msg, "Speedometer");
        speakText(msg);
        return;
      }
    }
    const dirPart = state.lastHeadingText !== "--" ? `, heading ${state.lastHeadingText}` : "";
    const msg = `Your current live speed is ${state.lastSpeedKmh} kilometers per hour${dirPart}.`;
    addMessage("jarvis", `🏎️ ${msg}`, "Speedometer HUD");
    speakText(msg);
  }

  function handleOpenMap(mode, query) {
    if (mode === "satellite") return setMapLayerMode("satellite", true);
    if (mode === "dark") return setMapLayerMode("dark", true);
    if (mode === "track") return startLiveTracking(true, true);
    if (mode === "stop_track") return stopLiveTracking(true);
    if (mode === "speed") return checkCurrentSpeed();
    if (mode === "roads") return toggleRoadsOverlay(null, true);
    if (mode === "gps") return showLiveGpsOnMap();
    if (mode === "route") return navigateToPlaceOnMap(query);
    return searchPlaceOnMap(query);
  }

  // --- Action Runner ---
  async function runAction(payload, quiet = false) {
    setMode("thinking");
    try {
      const res = await apiPost("/api/action", payload);
      setMode("idle");
      if (res.ok) {
        if (res.action === "OPEN_MAP") {
          await handleOpenMap(res.mode, res.query);
          return res;
        }
        if (res.action === "OPEN_URLS" && Array.isArray(res.urls)) {
          let blocked = 0;
          for (const u of res.urls) {
            if (typeof u !== "string") continue;
            if (u.startsWith("tel:")) {
              window.location.href = u;
            } else if (/^https?:\/\//i.test(u)) {
              const win = window.open(u, "_blank", "noopener,noreferrer");
              if (!win) blocked += 1;
            }
          }
          const note = blocked > 0
            ? `${res.message || "Opened."} (Note: ${blocked} popup tab(s) were blocked by your browser — allow popups for this site to open all tabs at once.)`
            : (res.message || "Opened in browser.");
          if (!quiet) {
            addMessage("jarvis", note, "Browser Action");
            speakText(res.message || "Done.");
          }
          return res;
        }
        if (!quiet) {
          addMessage("jarvis", res.message || "Done.", "System Action", { results: res.results });
          speakText(res.message || "Done.");
        }
      } else {
        addMessage("jarvis", res.error || "Could not complete that action.", "System Warning");
        speakText(res.error || "Could not complete that action.");
      }
      return res;
    } catch (err) {
      setMode("idle");
      addMessage("jarvis", `Action error: ${err.message}`, "Error");
    }
  }

  // --- Natural Language Command Router ---
  window.jarvisUI = { speakText, addMessage };
  window.jarvisOpenMap = showMapPanel;

  async function handleCommand(raw) {
    const text = raw.trim();
    if (!text) return;
    if (window.jarvisGlobe && /3d (earth|globe)|globe view|earth view|थ्री ?डी|ग्लोब/i.test(text)) {
      window.jarvisGlobe.show();
      return;
    }

    if (window.jarvisVision && /vision camera|open camera|camera kholo|ye kya (cheez )?hai|iske ba+re m(e|ei)n|what is this\??$|कैमरा|यह क्या|ये क्या/i.test(text)) {
      window.jarvisVision(text);
      return;
    }
    ensureAudioContext(); // Unlock audio playback on user gesture
    addMessage("user", text);
    commandInput.value = "";

    const lower = text.toLowerCase();

    // Self-Repair / Auto-Heal commands (English + Hinglish)
    if (/(?:self[\s-]?repair|auto[\s-]?repair|repair\s+(?:yourself|jarvis|system)|fix\s+yourself|run\s+diagnostics|self[\s-]?check|self[\s-]?heal|khud\s+ko\s+(?:repair|thik|theek)\s+karo|apne\s+aap\s+ko\s+(?:repair|thik|theek)\s+karo)/i.test(lower)) {
      await runSelfRepair({ silent: false, clearCooldowns: true });
      return;
    }

    // Refuse hacking / USB attack requests immediately and clearly
    if (/(hack|exploit|malware|virus|trojan|badusb|rubber\s*ducky|steal\s+password|keylogger|pen\s*drive.*hack|usb.*hack|hack.*(device|pc|computer|phone|wifi|pen\s*drive))/i.test(lower)) {
      const refusal = "I cannot help with hacking devices, USB/pen-drive attacks, malware, or unauthorized access. I can help with learning, cybersecurity defense concepts, answering Nursery-to-IAS and Space Science questions, opening Google apps, YouTube searches, local files, locking your PC, and placing calls via your computer's dialer.";
      addMessage("jarvis", refusal, "Safety Policy");
      speakText(refusal);
      return;
    }

    // Unlock computer explanation
    if (/\bunlock\b.*\b(pc|computer|laptop|screen|windows|system)\b/.test(lower) || lower === "unlock") {
      const msg = "For your security, Windows prevents apps and assistants from bypassing the lock screen to unlock your computer automatically. You can unlock it using your Windows PIN, password, or Windows Hello. I can lock your computer anytime on command!";
      addMessage("jarvis", msg, "Windows Security");
      speakText(msg);
      return;
    }

    // Lock computer
    if (/\block\b.*\b(pc|computer|laptop|screen|windows|system)\b/.test(lower) || lower === "lock") {
      await runAction({ action: "lock_pc" });
      return;
    }

    // Call / Dial phone number
    const waMatch = lower.match(/^(?:whatsapp|call on whatsapp)\s+([\+\d\-\(\)\s]{3,})$/);
    if (waMatch) {
      await runAction({ action: "call_number", number: waMatch[1], via: "whatsapp" });
      return;
    }
    const callMatch = lower.match(/^(?:call|dial|phone|ring)\s+([\+\d\-\(\)\s]{3,})$/);
    if (callMatch) {
      await runAction({ action: "call_number", number: callMatch[1], via: "tel" });
      return;
    }

    // Open all Google apps / Google ecosystem
    if (/open\s+(?:the\s+)?(?:all\s+(?:the\s+)?(?:apps\s+of\s+)?google|all\s+google\s+apps|whole\s+google|full\s+google|google\s+ecosystem|entire\s+google)/.test(lower)) {
      const mode = /(full|all|whole|entire|24)/.test(lower) && !/core/.test(lower) ? "all" : (state.status?.googleEcosystemMode || "core");
      await runAction({ action: "open_google_all", mode });
      return;
    }
    if (/open\s+core\s+google/.test(lower)) {
      await runAction({ action: "open_google_all", mode: "core" });
      return;
    }

    // Image generation commands (English + Hinglish)
    let imgMatch;
    if ((imgMatch = text.match(/^(?:please\s+)?(?:can you\s+)?(?:generate|create|draw|make|paint|render|sketch|design)\s+(?:me\s+)?(?:an?\s+|the\s+)?(?:image|picture|photo|pic|art|artwork|illustration|drawing|painting|wallpaper|logo|poster|diagram)\s+(?:of|showing|depicting|with|for)?\s*(.+)$/i)) ||
        (imgMatch = text.match(/^(?:draw|paint|sketch)\s+(.+)$/i)) ||
        (imgMatch = text.match(/^(?:ek\s+)?(?:image|photo|pic|tasveer|picture|drawing)\s+(?:banao|bana do|bna do|generate karo)\s*(?:of|for|ki|ka)?\s*(.+)$/i)) ||
        (imgMatch = text.match(/^(.+?)\s+(?:ki|ka)\s+(?:image|photo|pic|tasveer|picture|drawing)\s+(?:banao|bana do|bna do)$/i))) {
      await generateImage(imgMatch[1].trim());
      return;
    }

    // In-Built Tactical Map & Voice Turn-by-Turn Navigation (NO Google Maps redirect!)
    let mapMatch;
    if (/(?:satellite\s*(?:view|map|mode)?\s*(?:on\s*karo|dikhao|chalu\s*karo|khol\s*do)?|switch\s+to\s+satellite|enable\s+satellite|show\s+satellite)/i.test(text) && !/\bdark\b|\bnormal\b/i.test(text)) {
      await runAction({ action: "open_map", mode: "satellite", query: "" }, true);
      return;
    }
    if (/(?:dark\s*map\s*(?:wapas\s*lagao|on\s*karo|dikhao)?|normal\s*map|switch\s+to\s+dark\s*map|dark\s+mode\s+map)/i.test(text)) {
      await runAction({ action: "open_map", mode: "dark", query: "" }, true);
      return;
    }
    if (/(?:meri\s+speed\s+kitni\s+hai|check\s+(?:my\s+)?speed|current\s+speed|speedometer\s*(?:on\s*karo|dikhao|start)?)/i.test(text)) {
      await runAction({ action: "open_map", mode: "speed", query: "" }, true);
      return;
    }
    if (/(?:live\s+tracking\s+(?:band|stop|off)\s*karo|stop\s+live\s+(?:tracking|navigation))/i.test(text)) {
      await runAction({ action: "open_map", mode: "stop_track", query: "" }, true);
      return;
    }
    if (/(?:live\s+tracking\s+(?:chalu|on|start)\s*karo|start\s+live\s+(?:tracking|navigation)|live\s+navigation\s+(?:chalu|on)\s*karo)/i.test(text)) {
      await runAction({ action: "open_map", mode: "track", query: "" }, true);
      return;
    }
    if (/(?:roads?\s*(?:and|&|\/)?\s*traffic\s*(?:on\s*karo|dikhao|overlay)?|traffic\s+(?:overlay|roads?)\s*(?:on\s*karo|dikhao)?|show\s+roads)/i.test(text)) {
      await runAction({ action: "open_map", mode: "roads", query: "" }, true);
      return;
    }
    if (/^(?:meri\s+location\s+(?:dikhao|batao|show\s+karo)|where\s+am\s+i|my\s+location|show\s+my\s+location|current\s+location|live\s+(?:gps\s+)?location)$/i.test(text)) {
      await runAction({ action: "open_map", mode: "gps", query: "" }, true);
      return;
    }
    if ((mapMatch = text.match(/^(.+?)\s+ka\s+(?:rasta|raasta|route|direction)\s+(?:dikhao|batao|khol\s*do|show\s*karo)$/i)) ||
        (mapMatch = text.match(/^(?:route|navigate|directions)\s+(?:to|for)\s+(.+)$/i)) ||
        (mapMatch = text.match(/^take\s+me\s+to\s+(.+)$/i))) {
      await runAction({ action: "open_map", mode: "route", query: mapMatch[1].trim() }, true);
      return;
    }
    if (/^(?:open\s+(?:the\s+)?map|show\s+(?:the\s+)?map|map\s+(?:khol\s*do|kholo|dikhao|open\s*karo))$/i.test(text)) {
      ensureAudioContext();
      showMapPanel();
      setMapStatus("SYS.MAP // READY");
      addMessage("jarvis", "Opening the tactical holographic map.", "Tactical Map");
      return;
    }
    if ((mapMatch = text.match(/^(.+?)\s+ka\s+map\s+(?:khol\s*do|dikhao|open\s*karo|show\s*karo)$/i)) ||
        (mapMatch = text.match(/^(?:open|show)\s+(?:the\s+)?map\s+(?:of|for)\s+(.+)$/i))) {
      await runAction({ action: "open_map", mode: "search", query: mapMatch[1].trim() }, true);
      return;
    }

    // YouTube channel search
    let m;
    if ((m = text.match(/^(?:search|find|open)\s+(?:this\s+|the\s+)?(?:youtube|yt)\s+channel\s+(?:called\s+|named\s+)?(.+)$/i)) ||
        (m = text.match(/^(?:search|find|open)\s+(?:the\s+)?channel\s+(.+?)\s+on\s+(?:youtube|yt)$/i)) ||
        (m = text.match(/^(?:search|find)\s+(.+?)\s+channel\s+on\s+(?:youtube|yt)$/i)) ||
        (m = text.match(/^(?:search|find|open)\s+(.+?)\s+on\s+(?:youtube|yt)$/i))) {
      await runAction({ action: "open_youtube_channel", query: m[1].trim() });
      return;
    }
    if ((m = text.match(/^(?:youtube|yt)\s+(.+)$/i))) {
      await runAction({ action: "open_youtube_channel", query: m[1].trim() });
      return;
    }

    // Open specific Google app
    if (lower.startsWith("open ")) {
      const target = text.slice(5).replace(/^(the|my)\s+/i, "").trim();
      const targetLow = target.toLowerCase();

      const gHit = state.googleApps.find(
        (g) => g.id === targetLow || g.name.toLowerCase() === targetLow || g.name.toLowerCase() === `google ${targetLow}`
      );
      if (gHit) {
        await runAction({ action: "open_google_app", appId: gHit.id });
        return;
      }

      // Direct website URLs or domain names (e.g. "open https://github.com" or "open wikipedia.org")
      if (/^https?:\/\//i.test(target)) {
        await runAction({ action: "open_url", url: target });
        return;
      }
      if (/^[a-z0-9-]+(\.[a-z0-9-]+)+(\/.*)?$/i.test(target) && !/\.(exe|txt|pdf|docx?|xlsx?|pptx?|png|jpe?g|mp3|mp4|zip)$/i.test(target)) {
        await runAction({ action: "open_url", url: `https://${target}` });
        return;
      }

      const winApps = {
        "chrome": "chrome", "google chrome": "chrome", "browser": "chrome",
        "edge": "edge", "microsoft edge": "edge",
        "notepad": "notepad", "calculator": "calc", "calc": "calc",
        "paint": "paint", "file explorer": "explorer", "explorer": "explorer", "files": "explorer",
        "settings": "settings", "windows settings": "settings", "control panel": "control",
        "task manager": "taskmgr", "cmd": "cmd", "command prompt": "cmd",
        "powershell": "powershell", "camera": "camera", "clock": "clock",
        "mail app": "mail", "phone link": "phonelink", "wordpad": "wordpad", "snipping tool": "snippingtool"
      };
      if (winApps[targetLow]) {
        await runAction({ action: "open_windows_app", app: winApps[targetLow] });
        return;
      }

      await runAction({ action: "open_path", path: target });
      return;
    }

    // Find/search local files
    if ((m = text.match(/^(?:find|locate)\s+(?:file|folder|my)?\s*(.+)$/i))) {
      await runAction({ action: "search_files", query: m[1].trim() });
      return;
    }

    // Otherwise -> Ask AI via unified /api/chat endpoint (Gemini -> Groq Llama 3.3 fallback)
    setMode("thinking");
    try {
      const res = await apiPost("/api/chat", {
        query: text,
        message: text,
        level: state.level,
        history: state.history.slice(-6),
      });
      setMode("idle");
      const replyText = res.reply || res.answer;
      if (res.ok && replyText) {
        state.history.push({ role: "user", text });
        state.history.push({ role: "model", text: replyText });
        addMessage("jarvis", replyText, res.source || "AI Engine", { references: res.references || [] });
        speakText(replyText);
      } else {
        addMessage("jarvis", res.error || "Something went wrong answering that.", "Error");
      }
    } catch (err) {
      setMode("idle");
      addMessage("jarvis", `Network error talking to Jarvis server: ${err.message}`, "Error");
    }
  }

  // --- Wire UI Controls ---
  $("commandForm").addEventListener("submit", (e) => {
    e.preventDefault();
    handleCommand(commandInput.value);
  });

  $("micBtn").addEventListener("click", () => {
    ensureAudioContext();
    if (!state.recognition) {
      addMessage("jarvis", "Speech recognition is not supported in this browser. Please open Jarvis in Google Chrome or Microsoft Edge.", "Voice Input");
      return;
    }
    if (state.isListening) {
      state.recognition.stop();
    } else {
      stopSpeaking();
      state.recognition.start();
    }
  });

  $("voiceToggleBtn").addEventListener("click", () => {
    state.voiceEnabled = !state.voiceEnabled;
    $("voiceToggleBtn").textContent = state.voiceEnabled ? "🔊 Puck ON" : "🔇 Puck OFF";
    if (!state.voiceEnabled) stopSpeaking();
  });

  $("stopSpeakBtn").addEventListener("click", stopSpeaking);

  // Level selector
  document.querySelectorAll(".level-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".level-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      state.level = btn.dataset.level;
    });
  });

  // Quick prompt chips
  document.querySelectorAll(".prompt-chip").forEach((chip) => {
    chip.addEventListener("click", () => handleCommand(chip.dataset.cmd));
  });

  // Tactical Map UI controls
  $("mapTopBtn").addEventListener("click", () => {
    ensureAudioContext();
    showMapPanel();
    setMapStatus("TACTICAL MAP · READY");
  });
  $("closeMapBtn").addEventListener("click", closeMapPanel);
  $("mapGpsBtn").addEventListener("click", () => { ensureAudioContext(); showLiveGpsOnMap(); });
  $("mapTrackBtn").addEventListener("click", () => {
    ensureAudioContext();
    if (state.liveTrackActive) stopLiveTracking(true);
    else startLiveTracking(true, true);
  });
  $("mapRoadsBtn").addEventListener("click", () => {
    ensureAudioContext();
    toggleRoadsOverlay(null, false);
  });
  $("mapLayerBtn").addEventListener("click", () => {
    ensureAudioContext();
    setMapLayerMode(state.mapLayerMode === "dark" ? "satellite" : "dark", false);
  });
  $("mapSearchBtn").addEventListener("click", () => { ensureAudioContext(); searchPlaceOnMap($("mapSearchInput").value); });
  $("mapRouteBtn").addEventListener("click", () => { ensureAudioContext(); navigateToPlaceOnMap($("mapSearchInput").value); });
  $("mapSearchInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      ensureAudioContext();
      searchPlaceOnMap($("mapSearchInput").value);
    }
  });
  $("mapJarvisOrb").addEventListener("click", () => {
    ensureAudioContext();
    if (!state.recognition) {
      addMessage("jarvis", "Speech recognition is not supported in this browser. Please open Jarvis in Chrome or Edge.", "Voice Input");
      return;
    }
    if (state.isListening) {
      state.recognition.stop();
    } else {
      stopSpeaking();
      state.recognition.start();
    }
  });

  // Self-Repair UI controls
  $("repairTopBtn").addEventListener("click", () => {
    ensureAudioContext();
    runSelfRepair({ silent: false, clearCooldowns: true });
  });
  $("repairSideBtn").addEventListener("click", () => {
    ensureAudioContext();
    runSelfRepair({ silent: false, clearCooldowns: true });
  });
  const syncRepairBtn = () => {
    $("autoRepairToggleBtn").textContent = state.autoRepair ? "🛡 Auto-Repair: ON" : "🛡 Auto-Repair: OFF";
  };
  syncRepairBtn();
  $("autoRepairToggleBtn").addEventListener("click", () => {
    state.autoRepair = !state.autoRepair;
    localStorage.setItem("jarvis_auto_repair", state.autoRepair ? "on" : "off");
    syncRepairBtn();
    const msg = state.autoRepair
      ? "Auto-Repair Mode is now ON. I will monitor my health and fix issues automatically."
      : "Auto-Repair Mode is now OFF. You can still run Self-Repair manually anytime.";
    addMessage("jarvis", msg, "Self-Repair Mode");
  });

  // Quick System Buttons
  const lockAction = () => runAction({ action: "lock_pc" });
  $("lockPcBtn").addEventListener("click", lockAction);
  $("lockTopBtn").addEventListener("click", lockAction);
  $("openChromeBtn").addEventListener("click", () => runAction({ action: "open_windows_app", app: "chrome" }));
  $("openExplorerBtn").addEventListener("click", () => runAction({ action: "open_windows_app", app: "explorer" }));
  $("openSettingsWinBtn").addEventListener("click", () => runAction({ action: "open_windows_app", app: "settings" }));
  $("openCalcBtn").addEventListener("click", () => runAction({ action: "open_windows_app", app: "calc" }));
  $("openNotepadBtn").addEventListener("click", () => runAction({ action: "open_windows_app", app: "notepad" }));

  // Dialer
  $("callTelBtn").addEventListener("click", () => {
    const num = $("phoneInput").value.trim();
    if (!num) return addMessage("jarvis", "Please enter a phone number in the dialer box first.", "Dialer");
    runAction({ action: "call_number", number: num, via: "tel" });
  });
  $("callWaBtn").addEventListener("click", () => {
    const num = $("phoneInput").value.trim();
    if (!num) return addMessage("jarvis", "Please enter a phone number in the dialer box first.", "Dialer");
    runAction({ action: "call_number", number: num, via: "whatsapp" });
  });

  // Image Generator sidebar controls
  $("genImgBtn").addEventListener("click", () => {
    const p = $("imgPromptInput").value.trim();
    if (!p) return addMessage("jarvis", "Please enter an image prompt first.", "Image Generator");
    ensureAudioContext();
    addMessage("user", `Generate image: ${p}`);
    $("imgPromptInput").value = "";
    generateImage(p);
  });
  $("openImgFolderBtn").addEventListener("click", () => runAction({ action: "open_path", path: "images" }));

  // YouTube
  $("ytChannelBtn").addEventListener("click", () => {
    runAction({ action: "open_youtube_channel", query: $("ytInput").value.trim() });
  });
  $("ytVideoBtn").addEventListener("click", () => {
    runAction({ action: "open_youtube_search", query: $("ytInput").value.trim() });
  });

  // Google Ecosystem Buttons
  $("openGoogleCoreBtn").addEventListener("click", () => runAction({ action: "open_google_all", mode: "core" }));
  $("openGoogleAllBtn").addEventListener("click", () => runAction({ action: "open_google_all", mode: "all" }));

  // Settings Modal
  async function openSettings() {
    const cfg = await apiGet("/api/config");
    $("cfgAssistantName").value = cfg.assistantName || "J.A.R.V.I.S.";
    $("cfgUserName").value = cfg.userName || "";
    $("cfgGeminiKey").value = "";
    $("cfgGeminiModel").value = (!cfg.geminiModel || cfg.geminiModel === "gemini-2.0-flash" || cfg.geminiModel === "gemini-2.5-flash") ? "gemini-3.1-flash-lite-preview" : cfg.geminiModel;
    $("cfgGoogleMode").value = cfg.googleEcosystemMode || "core";

    if (cfg.envKeyPresent) {
      $("cfgKeyStatus").textContent = `Loaded from .env (GEMINI_API_KEY: ${cfg.geminiKeyMasked}).`;
    } else if (cfg.hasGeminiKey) {
      $("cfgKeyStatus").textContent = `API key saved (${cfg.geminiKeyMasked}). Tip: you can also store GEMINI_API_KEY in .env.`;
    } else {
      $("cfgKeyStatus").textContent = "Not configured. Create .env with GEMINI_API_KEY=... or paste your key above.";
    }

    try {
      const h = await apiGet("/api/tts/health");
      $("cfgTtsStatus").textContent = h.ok
        ? `Service online · Model: ${h.model} · Voice: ${h.voice} · Key: ${h.apiKeyConfigured ? "Ready" : "Missing GEMINI_API_KEY"}`
        : `Service issue: ${h.error || "unavailable"}`;
    } catch {
      $("cfgTtsStatus").textContent = "Gemini TTS Python service is not responding.";
    }

    $("settingsModal").classList.remove("hidden");
  }

  $("settingsBtn").addEventListener("click", openSettings);
  $("closeSettingsBtn").addEventListener("click", () => $("settingsModal").classList.add("hidden"));

  $("testVoiceBtn").addEventListener("click", () => {
    ensureAudioContext();
    speakText(
      "Hey! I am Jarvis, powered by Gemini TTS Puck voice. Namaste! Main English aur Hinglish dono mein bilkul naturally baat kar sakta hoon. Batao, aaj kya karna hai?",
      true
    );
  });

  $("saveSettingsBtn").addEventListener("click", async () => {
    const payload = {
      assistantName: $("cfgAssistantName").value.trim(),
      userName: $("cfgUserName").value.trim(),
      geminiModel: $("cfgGeminiModel").value,
      googleEcosystemMode: $("cfgGoogleMode").value,
    };
    const newKey = $("cfgGeminiKey").value.trim();
    if (newKey) payload.geminiApiKey = newKey;

    const res = await apiPost("/api/config", payload);
    if (res.ok) {
      $("settingsModal").classList.add("hidden");
      await loadStatus();
      addMessage("jarvis", "Settings updated successfully.", "Config");
    }
  });

  $("clearKeyBtn").addEventListener("click", async () => {
    await apiPost("/api/config", { clearGeminiKey: true });
    await loadStatus();
    $("cfgKeyStatus").textContent = "API key cleared from both .env and config.json. Paste a new key above to save.";
  });

  $("shutdownBtn").addEventListener("click", async () => {
    stopSpeaking();
    $("settingsModal").classList.add("hidden");
    addMessage("jarvis", "Shutting down the local Jarvis server and Gemini TTS engine. Goodbye!", "System");
    await apiPost("/api/shutdown", {});
  });

  // --- Clock ---
  setInterval(() => {
    $("clockPill").textContent = new Date().toLocaleTimeString();
  }, 1000);

  // --- Load Status & Populate UI ---
  async function loadStatus() {
    const st = await apiGet("/api/status");
    state.status = st;
    state.googleApps = st.googleApps || [];

    $("assistantTitle").textContent = st.assistantName || "J.A.R.V.I.S.";
    $("hostName").textContent = st.computerName || "--";
    $("userNameEl").textContent = st.userName || "--";
    $("osName").textContent = (st.os || "Windows").replace("Microsoft ", "");
    $("browserInfo").textContent = st.chromeAvailable ? "Chrome Ready" : "Default Browser";

    const pill = $("aiModePill");
    if (st.hasGeminiKey) {
      pill.textContent = `Gemini + TTS (Puck)`;
      pill.classList.add("gemini-on");
    } else {
      pill.textContent = "TTS: Need GEMINI_API_KEY";
      pill.classList.remove("gemini-on");
    }

    const hour = new Date().getHours();
    const part = hour < 12 ? "Good morning" : hour < 17 ? "Good afternoon" : "Good evening";
    $("greetingText").textContent = `${part}, ${st.userName || "Sir"}. Gemini TTS (Puck · EN/HI) ready.`;

    const gGrid = $("googleAppsGrid");
    gGrid.innerHTML = "";
    state.googleApps.forEach((app) => {
      const btn = document.createElement("button");
      btn.className = "g-app-btn";
      btn.innerHTML = `<strong>${app.name.replace("Google ", "")}</strong><span>${app.desc}</span>`;
      btn.onclick = () => runAction({ action: "open_google_app", appId: app.id });
      gGrid.appendChild(btn);
    });

    const fList = $("foldersList");
    fList.innerHTML = "";
    (st.quickFolders || []).forEach((f) => {
      const b = document.createElement("button");
      b.className = "chip-btn";
      b.textContent = `📁 ${f.name}`;
      b.onclick = () => runAction({ action: "open_path", path: f.path });
      fList.appendChild(b);
    });

    const dList = $("drivesList");
    dList.innerHTML = "";
    (st.drives || []).forEach((d) => {
      const b = document.createElement("button");
      b.className = "chip-btn";
      b.textContent = `💾 ${d.name}: (${d.freeGB} GB free)`;
      b.onclick = () => runAction({ action: "open_path", path: d.root });
      dList.appendChild(b);
    });
  }

  // --- Boot ---
  (async function boot() {
    initVoiceRecognition();
    await loadStatus();
    const keyNote = state.status?.hasGeminiKey
      ? "Gemini TTS streaming (gemini-3.8-flash-tts · voice: Puck · English & Hindi/Hinglish) is active!"
      : "Add GEMINI_API_KEY to c:\\Users\\foxin\\Desktop\\Jarvis\\.env (or ⚙ Settings) to activate Gemini TTS (Puck) streaming voice!";
    addMessage(
      "jarvis",
      `Welcome back! I'm J.A.R.V.I.S. ${keyNote}\n\n` +
      "Try commands like:\n" +
      "• \"search ISRO on youtube\"\n" +
      "• \"open all google apps\" (or \"open core google apps\")\n" +
      "• \"open downloads\" or \"find notes\"\n" +
      "• \"call +91 9876543210\" (or \"whatsapp 9876543210\")\n" +
      "• \"lock my computer\"",
      "Online"
    );
  })();
})();
