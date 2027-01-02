// 3D Earth view layered over the Leaflet map
(function () {
  const IMG = "https://unpkg.com/three-globe/example/img/";
  let map = null, globe = null, box = null, gps = null, flying = false, lastInput = 0;
  const visible = () => box && !box.classList.contains("hidden");

  function hide() {
    if (!visible()) return;
    box.classList.add("hidden");
    flying = false;
    globe?.pauseAnimation();
  }

  function build() {
    const panel = document.getElementById("jarvisMapPanel");
    if (getComputedStyle(panel).position === "static") panel.style.position = "relative";
    panel.insertAdjacentHTML("beforeend", `<div id="globeView" class="hidden"><div id="globeCanvas"></div>
      <div class="globe-bar"><span>Tap a place to fly in</span>
      <button type="button" class="msg-mini-btn" id="globeBack">🗺 Flat Map</button></div></div>`);
    box = document.getElementById("globeView");
    document.getElementById("globeBack").onclick = () => {
      const p = globe ? globe.pointOfView() : { lat: 20.6, lng: 79 };
      dive(p.lat, p.lng, 5);
    };
  }

  function pins() {
    const list = [];
    map?.eachLayer((l) => {
      if (!(l instanceof L.Marker)) return;
      const p = l.getLatLng();
      list.push({ lat: p.lat, lng: p.lng, color: /gps/.test(l.options.icon?.options.className) ? "#00f3ff" : "#ff4d8d" });
    });
    if (gps && !list.some((p) => p.color === "#00f3ff")) list.push({ ...gps, color: "#00f3ff" });
    return list;
  }
  function refresh() {
    const data = pins();
    globe.pointsData(data).ringsData(data);
  }

  function show() {
    const from = map && map.getCenter();
    window.jarvisOpenMap(); // creates the map if needed and hides any old globe
    if (!box) build();
    box.classList.remove("hidden");
    const el = document.getElementById("globeCanvas");
    try {
      if (!globe) {
        if (typeof Globe === "undefined") throw new Error("Globe library did not load.");
        globe = new Globe(el)
          .globeImageUrl(IMG + "earth-blue-marble.jpg")
          .bumpImageUrl(IMG + "earth-topology.png")
          .backgroundImageUrl(IMG + "night-sky.png")
          .atmosphereColor("#00d4ff").atmosphereAltitude(0.2)
          .pointColor("color").pointAltitude(0.03).pointRadius(0.5)
          .ringColor((d) => () => d.color).ringMaxRadius(5).ringPropagationSpeed(2).ringRepeatPeriod(900)
          .onGlobeClick(({ lat, lng }) => dive(lat, lng, 12))
          .onPointClick((d) => dive(d.lat, d.lng, 14))
          .onZoom((p) => { if (!flying && visible() && p.altitude < 0.45) dive(p.lat, p.lng, 7); });
      } else globe.resumeAnimation();
    } catch (e) {
      hide();
      window.jarvisUI?.addMessage("jarvis", "3D Earth is not available: " + e.message, "Tactical Map");
      return;
    }
    flying = false;
    globe.width(el.clientWidth).height(el.clientHeight);
    globe.controls().autoRotate = true;
    globe.controls().autoRotateSpeed = 0.5;
    const c = from || map?.getCenter() || { lat: 20.6, lng: 79 };
    globe.pointOfView({ lat: c.lat, lng: c.lng, altitude: 2.4 });
    refresh();
    navigator.geolocation?.getCurrentPosition((p) => {
      gps = { lat: p.coords.latitude, lng: p.coords.longitude };
      refresh();
    }, () => {});
  }

  // Fly the camera down, then swap to the flat map at the same spot
  function dive(lat, lng, zoom) {
    if (flying || !visible()) return;
    flying = true;
    const at = [Math.max(-85, Math.min(85, lat)), ((lng + 540) % 360) - 180];
    if (globe) {
      globe.controls().autoRotate = false;
      globe.pointOfView({ lat, lng, altitude: 0.25 }, 1400);
    }
    setTimeout(() => {
      if (!visible()) return;
      hide();
      if (!map) return;
      map.invalidateSize();
      map.setView(at, Math.min(zoom, 5), { animate: false });
      map.flyTo(at, zoom, { duration: 1.2 });
    }, globe ? 1450 : 0);
  }

  window.jarvisGlobe = {
    show, hide,
    attach(m) {
      map = m;
      // Open the globe only when the person zooms out, not when a route is fitted on screen
      const mark = () => { lastInput = Date.now(); };
      ["wheel", "touchstart", "click", "keydown", "dblclick"].forEach((t) => m.getContainer().addEventListener(t, mark, true));
      m.on("zoomend", () => { if (m.getZoom() <= 3 && Date.now() - lastInput < 1500 && !visible()) show(); });
    },
  };
  document.getElementById("mapGlobeBtn")?.addEventListener("click", (e) => { e.stopPropagation(); show(); });
  window.addEventListener("resize", () => {
    const el = document.getElementById("globeCanvas");
    if (visible() && globe) globe.width(el.clientWidth).height(el.clientHeight);
  });
})();
