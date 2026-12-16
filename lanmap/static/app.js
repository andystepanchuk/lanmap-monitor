(() => {
  "use strict";

  const svg = (body) =>
    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;

  const ICONS = {
    router: svg('<rect x="3" y="13" width="18" height="7" rx="2"/><path d="M7 13V8M17 13V8M7 17h.01M11 17h.01"/>'),
    switch: svg('<rect x="2.5" y="8" width="19" height="8" rx="1.5"/><path d="M6 12h.01M9.5 12h.01M13 12h.01M16.5 12h.01"/>'),
    access_point: svg('<path d="M4.5 9.5a10 10 0 0 1 15 0M8 13a5.5 5.5 0 0 1 8 0"/><circle cx="12" cy="17.5" r="1.3"/>'),
    server: svg('<rect x="4" y="3.5" width="16" height="7" rx="1.5"/><rect x="4" y="13.5" width="16" height="7" rx="1.5"/><path d="M8 7h.01M8 17h.01"/>'),
    pc: svg('<rect x="3" y="4.5" width="18" height="12" rx="1.5"/><path d="M8 20.5h8M12 16.5v4"/>'),
    camera: svg('<rect x="3" y="7" width="14" height="10" rx="2"/><path d="M17 11l4-2.5v7L17 13"/>'),
    printer: svg('<path d="M7 9V3.5h10V9"/><rect x="3.5" y="9" width="17" height="8" rx="1.5"/><path d="M7 14h10v6.5H7z"/>'),
    generic: svg('<rect x="5" y="5" width="14" height="14" rx="3"/><circle cx="12" cy="12" r="2"/>'),
  };

  const state = {
    types: [],
    devices: new Map(), // id -> { data, marker }
    selectedId: null,
    panelMode: null, // "details" | "form" | null
    adding: false,
    moving: false,
    ghost: null,
    status: new Map(), // device id -> latest status from the server
    cycle: {}, // summary chip -> index of the device shown last
  };

  const $ = (selector) => document.querySelector(selector);
  const panel = $("#panel");
  const hint = $("#hint");
  const toastEl = $("#toast");
  const btnAdd = $("#btn-add");
  const btnMove = $("#btn-move");
  let map;
  let layers;

  const esc = (value) =>
    String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---- API ---------------------------------------------------------------

  function formatError(detail) {
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      return detail
        .map((e) => `${e.loc[e.loc.length - 1]}: ${String(e.msg).replace(/^Value error, /, "")}`)
        .join(" ");
    }
    return "Something went wrong.";
  }

  async function api(path, { method = "GET", body } = {}) {
    const res = await fetch("/api" + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) {
      let message = `Request failed (${res.status}).`;
      try {
        message = formatError((await res.json()).detail);
      } catch (_) { /* keep default */ }
      throw new Error(message);
    }
    return res.status === 204 ? null : res.json();
  }

  // ---- small UI helpers ----------------------------------------------------

  let toastTimer;
  function toast(message, isError = false) {
    toastEl.textContent = message;
    toastEl.className = isError ? "error" : "";
    toastEl.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (toastEl.hidden = true), 4000);
  }

  function refreshHint() {
    let text = "";
    if (state.adding) text = "Click the map to place the device. Press Esc to cancel.";
    else if (state.moving) text = "Drag a device to a new position. Choose Move devices again when done.";
    else if (state.devices.size === 0 && !state.ghost) text = "Find your site with the search box, then choose Add device.";
    hint.textContent = text;
    hint.hidden = !text;
  }

  function refreshCount() {
    const n = state.devices.size;
    $("#count").textContent = n === 1 ? "1 device" : `${n} devices`;
    updateSummary();
    refreshHint();
  }

  function typeLabel(key) {
    const found = state.types.find((t) => t.key === key);
    return found ? found.label : key;
  }

  // ---- markers -------------------------------------------------------------

  function makeIcon(d) {
    const status = statusClass(d);
    return L.divIcon({
      className: "dev",
      html: `<div class="dev-badge st-${status}">${ICONS[d.type] || ICONS.generic}</div><div class="dev-label">${esc(d.name)}</div>`,
      iconSize: [40, 40],
      iconAnchor: [20, 20],
    });
  }

  function markSelected() {
    for (const [id, rec] of state.devices) {
      const el = rec.marker.getElement();
      if (el) el.classList.toggle("sel", id === state.selectedId);
    }
  }

  function addDevice(data) {
    const marker = L.marker([data.lat, data.lng], { icon: makeIcon(data), draggable: true, riseOnHover: true }).addTo(map);
    if (!state.moving) marker.dragging.disable();
    const rec = { data, marker };
    state.devices.set(data.id, rec);

    marker.on("click", () => {
      if (state.adding) return;
      select(data.id);
    });
    marker.on("dragend", async () => {
      const p = marker.getLatLng().wrap();
      try {
        Object.assign(rec.data, await api(`/devices/${data.id}`, { method: "PATCH", body: { lat: p.lat, lng: p.lng } }));
        if (state.selectedId === data.id && state.panelMode === "details") showDetails(data.id);
      } catch (err) {
        marker.setLatLng([rec.data.lat, rec.data.lng]);
        toast(`Could not move the device. ${err.message}`, true);
      }
    });
    return rec;
  }

  // ---- modes ---------------------------------------------------------------

  function setAdding(on) {
    state.adding = on;
    btnAdd.setAttribute("aria-pressed", String(on));
    $("#map").classList.toggle("adding", on);
    if (on) setMoving(false);
    refreshHint();
  }

  function setMoving(on) {
    state.moving = on;
    btnMove.setAttribute("aria-pressed", String(on));
    $("#map").classList.toggle("moving", on);
    for (const { marker } of state.devices.values()) {
      if (on) marker.dragging.enable();
      else marker.dragging.disable();
    }
    if (on) setAdding(false);
    refreshHint();
  }

  // ---- panel ---------------------------------------------------------------

  function closePanel() {
    panel.hidden = true;
    panel.innerHTML = "";
    state.selectedId = null;
    state.panelMode = null;
    clearGhost();
    markSelected();
    refreshHint();
  }

  function clearGhost() {
    if (state.ghost) {
      state.ghost.remove();
      state.ghost = null;
    }
  }

  function select(id) {
    clearGhost();
    state.selectedId = id;
    markSelected();
    showDetails(id);
  }

  function showDetails(id) {
    const rec = state.devices.get(id);
    if (!rec) return closePanel();
    const d = rec.data;
    state.panelMode = "details";
    panel.hidden = false;
    panel.innerHTML = `
      <div class="panel-head">
        <h2>${esc(d.name)}</h2>
        <button type="button" class="icon-btn" data-close aria-label="Close panel">&times;</button>
      </div>
      <p class="status st-${statusClass(d)}"><span class="dot"></span>${esc(statusText(d))}</p>
      <dl class="facts">
        ${monitorRows(d)}
        <dt>IP address</dt><dd>${esc(d.ip)}</dd>
        <dt>Type</dt><dd>${esc(typeLabel(d.type))}</dd>
        <dt>Position</dt><dd>${d.lat.toFixed(5)}, ${d.lng.toFixed(5)}</dd>
        ${d.notes ? `<dt>Notes</dt><dd>${esc(d.notes).replace(/\n/g, "<br>")}</dd>` : ""}
      </dl>
      <div class="row">
        <button type="button" data-edit>Edit</button>
        <button type="button" class="danger" data-delete>Delete</button>
      </div>`;
    panel.querySelector("[data-close]").onclick = closePanel;
    panel.querySelector("[data-edit]").onclick = () => showForm({ mode: "edit", id });
    panel.querySelector("[data-delete]").onclick = () => removeDevice(id);
  }

  function showForm({ mode, id, latlng }) {
    const editing = mode === "edit";
    const d = editing
      ? state.devices.get(id).data
      : { name: "", ip: "", type: "generic", notes: "", enabled: true };
    state.panelMode = "form";
    panel.hidden = false;
    refreshHint();

    const options = state.types
      .map(
        (t) => `<label class="type"><input type="radio" name="type" value="${esc(t.key)}"${t.key === d.type ? " checked" : ""}>
          ${ICONS[t.key] || ICONS.generic}<span class="lbl">${esc(t.label)}</span></label>`
      )
      .join("");

    panel.innerHTML = `
      <form id="dev-form" novalidate>
        <div class="panel-head">
          <h2>${editing ? "Edit device" : "Add device"}</h2>
          <button type="button" class="icon-btn" data-close aria-label="Close panel">&times;</button>
        </div>
        <label class="field"><span>Name</span>
          <input name="name" maxlength="80" required autocomplete="off" value="${esc(d.name)}"></label>
        <label class="field"><span>IP address</span>
          <input name="ip" required autocomplete="off" spellcheck="false" placeholder="192.168.1.10" value="${esc(d.ip)}"></label>
        <fieldset class="types"><legend>Type</legend>${options}</fieldset>
        <label class="field"><span>Notes</span>
          <textarea name="notes" rows="3" maxlength="500">${esc(d.notes)}</textarea></label>
        <label class="check"><input type="checkbox" name="enabled"${d.enabled ? " checked" : ""}> Include in monitoring</label>
        <p class="err" role="alert" hidden></p>
        <div class="row">
          <button type="submit" class="primary">${editing ? "Save changes" : "Add device"}</button>
          <button type="button" data-cancel>Cancel</button>
        </div>
      </form>`;

    const form = panel.querySelector("#dev-form");
    const err = form.querySelector(".err");
    const showErr = (message) => {
      err.textContent = message;
      err.hidden = false;
    };
    const cancel = () => (editing ? showDetails(id) : closePanel());
    form.querySelector("[data-close]").onclick = cancel;
    form.querySelector("[data-cancel]").onclick = cancel;

    // Live preview of the new marker while the form is open.
    const preview = () => {
      if (!state.ghost) return;
      state.ghost.setIcon(
        makeIcon({
          name: form.elements.name.value.trim() || "New device",
          type: form.elements.type.value || "generic",
          enabled: true,
        })
      );
    };
    form.addEventListener("input", preview);

    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      err.hidden = true;
      const body = {
        name: form.elements.name.value.trim(),
        ip: form.elements.ip.value.trim(),
        type: form.elements.type.value || "generic",
        notes: form.elements.notes.value.trim(),
        enabled: form.elements.enabled.checked,
      };
      if (!body.name) return showErr("Enter a name for the device.");
      if (!body.ip) return showErr("Enter the device's IP address.");

      const submit = form.querySelector("[type=submit]");
      submit.disabled = true;
      try {
        if (editing) {
          const rec = state.devices.get(id);
          Object.assign(rec.data, await api(`/devices/${id}`, { method: "PATCH", body }));
          rec.marker.setIcon(makeIcon(rec.data));
          markSelected();
          showDetails(id);
        } else {
          const created = await api("/devices", { method: "POST", body: { ...body, lat: latlng.lat, lng: latlng.lng } });
          clearGhost();
          addDevice(created);
          refreshCount();
          select(created.id);
        }
      } catch (e) {
        showErr(e.message);
        submit.disabled = false;
      }
    });

    form.elements.name.focus();
  }

  function startCreate(latlng) {
    clearGhost();
    state.selectedId = null;
    markSelected();
    state.ghost = L.marker(latlng, {
      icon: makeIcon({ name: "New device", type: "generic", enabled: true }),
      interactive: false,
      opacity: 0.8,
    }).addTo(map);
    showForm({ mode: "create", latlng });
  }

  async function removeDevice(id) {
    const rec = state.devices.get(id);
    if (!rec || !confirm(`Delete "${rec.data.name}"? Links to this device will be removed too.`)) return;
    try {
      await api(`/devices/${id}`, { method: "DELETE" });
      rec.marker.remove();
      state.devices.delete(id);
      state.status.delete(id);
      closePanel();
      refreshCount();
    } catch (err) {
      toast(`Could not delete the device. ${err.message}`, true);
    }
  }

  // ---- live status ---------------------------------------------------------

  const CATEGORY = { up: "up", degraded1: "degraded", degraded2: "degraded", degraded3: "degraded", down: "down" };

  // up | degraded1-3 | down | paused | unknown
  function statusClass(d) {
    if (d.enabled === false) return "paused";
    const st = state.status.get(d.id);
    if (!st || st.state === "paused") return "unknown";
    return st.state;
  }

  function statusText(d) {
    const cls = statusClass(d);
    const st = state.status.get(d.id);
    if (cls === "paused") return "Not monitored";
    if (cls === "unknown") return "Not checked yet";
    if (cls === "up") return "Up";
    if (cls === "down") return "Down";
    const loss = st && st.loss != null ? `, ${Math.round(st.loss)}% packet loss` : "";
    return `Degraded${loss}`;
  }

  function fmtTime(ts) {
    const dt = new Date(ts * 1000);
    return dt.toDateString() === new Date().toDateString()
      ? dt.toLocaleTimeString()
      : dt.toLocaleString([], { dateStyle: "short", timeStyle: "medium" });
  }

  function monitorRows(d) {
    const st = state.status.get(d.id);
    const cls = statusClass(d);
    if (!st || cls === "paused" || cls === "unknown") return "";
    const reply = cls === "down" || st.rtt == null ? "no reply" : `${Math.round(st.rtt)} ms`;
    return (
      `<dt>Last reply</dt><dd>${reply}</dd>` +
      (st.since ? `<dt>Since</dt><dd>${fmtTime(st.since)}</dd>` : "") +
      (st.checked_at ? `<dt>Last check</dt><dd>${fmtTime(st.checked_at)}</dd>` : "")
    );
  }

  function applyStatus(id) {
    const rec = state.devices.get(id);
    if (!rec) return;
    const el = rec.marker.getElement();
    const badge = el && el.querySelector(".dev-badge");
    if (badge) badge.className = `dev-badge st-${statusClass(rec.data)}`;
    if (state.selectedId === id && state.panelMode === "details") showDetails(id);
  }

  function updateSummary() {
    const counts = { up: 0, degraded: 0, down: 0 };
    for (const rec of state.devices.values()) {
      const kind = CATEGORY[statusClass(rec.data)];
      if (kind) counts[kind]++;
    }
    for (const chip of document.querySelectorAll("#summary .chip")) {
      const n = counts[chip.dataset.kind];
      chip.querySelector("b").textContent = n;
      chip.disabled = n === 0;
    }
  }

  function applyEngine(engine) {
    const el = $("#engine-alert");
    el.hidden = !engine || engine.ok;
    el.textContent = engine && !engine.ok ? `Pinging is not working: ${engine.error}` : "";
  }

  let wsDelay = 1000;
  function connectWs() {
    const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
    ws.onopen = () => (wsDelay = 1000);
    ws.onmessage = (ev) => {
      const msg = JSON.parse(ev.data);
      if (msg.type === "snapshot") {
        state.status = new Map(Object.entries(msg.devices).map(([id, st]) => [Number(id), st]));
        applyEngine(msg.engine);
        for (const id of state.devices.keys()) applyStatus(id);
        updateSummary();
      } else if (msg.type === "status") {
        state.status.set(msg.id, msg.status);
        applyStatus(msg.id);
        updateSummary();
      } else if (msg.type === "engine") {
        applyEngine(msg);
      }
    };
    ws.onclose = () => {
      setTimeout(connectWs, wsDelay);
      wsDelay = Math.min(wsDelay * 2, 15000);
    };
  }

  // ---- search ----------------------------------------------------------------

  async function search(text) {
    const coords = text.match(/^\s*(-?\d+(?:\.\d+)?)\s*[,;\s]\s*(-?\d+(?:\.\d+)?)\s*$/);
    if (coords) {
      const lat = parseFloat(coords[1]);
      const lng = parseFloat(coords[2]);
      if (Math.abs(lat) <= 90 && Math.abs(lng) <= 180) return map.setView([lat, lng], 18);
    }
    try {
      const url = "https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=" + encodeURIComponent(text);
      const results = await (await fetch(url)).json();
      if (!results.length) return toast("No place found. Try a street address or a city name.", true);
      const [south, north, west, east] = results[0].boundingbox.map(Number);
      map.fitBounds([[south, west], [north, east]], { maxZoom: 18 });
    } catch (_) {
      toast("Place search is not available right now. You can enter lat, lng instead.", true);
    }
  }

  // ---- settings persistence --------------------------------------------------------

  const pending = {};
  let saveTimer;
  function queueSave(key, value) {
    pending[key] = value;
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const body = { ...pending };
      for (const k of Object.keys(pending)) delete pending[k];
      api("/settings", { method: "PUT", body }).catch(() => {});
    }, 600);
  }

  // ---- start-up ----------------------------------------------------------------------

  async function init() {
    let devices, settings;
    try {
      [state.types, devices, settings] = await Promise.all([api("/device-types"), api("/devices"), api("/settings")]);
    } catch (err) {
      toast(`Could not load data from the server. ${err.message}`, true);
      return;
    }

    const esri = L.tileLayer(
      "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
      { maxZoom: 21, maxNativeZoom: 19, attribution: "Tiles &copy; Esri &mdash; Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community" }
    );
    const osm = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
      maxZoom: 21,
      maxNativeZoom: 19,
      attribution: "&copy; OpenStreetMap contributors",
    });
    layers = { esri, osm };

    map = L.map("map", { center: [25, 10], zoom: 2, maxZoom: 21, layers: [settings.map_layer === "osm" ? osm : esri] });
    L.control.layers({ "Satellite (Esri)": esri, "Streets (OpenStreetMap)": osm }, null, { position: "topleft" }).addTo(map);

    map.on("baselayerchange", (e) => queueSave("map_layer", e.layer === osm ? "osm" : "esri"));
    map.on("moveend", () => {
      const c = map.getCenter();
      queueSave("map_view", JSON.stringify({ lat: c.lat, lng: c.lng, zoom: map.getZoom() }));
    });
    const updateZoomClass = () => document.body.classList.toggle("zoom-far", map.getZoom() < 16);
    map.on("zoomend", updateZoomClass);
    map.on("click", (e) => {
      if (state.adding) {
        setAdding(false);
        startCreate(e.latlng.wrap());
      } else if (state.panelMode === "details") {
        closePanel();
      }
    });

    for (const d of devices) addDevice(d);

    let view = null;
    try { view = JSON.parse(settings.map_view); } catch (_) { /* none saved */ }
    if (view && [view.lat, view.lng, view.zoom].every(Number.isFinite)) {
      map.setView([view.lat, view.lng], view.zoom);
    } else if (devices.length) {
      map.fitBounds(L.latLngBounds(devices.map((d) => [d.lat, d.lng])), { padding: [80, 80], maxZoom: 18 });
    }
    updateZoomClass();
    refreshCount();
    connectWs();
  }

  $("#summary").addEventListener("click", (e) => {
    const chip = e.target.closest(".chip");
    if (!chip || chip.disabled || !map) return;
    if (state.panelMode === "form") return toast("Finish or cancel the open form first.");
    const ids = [...state.devices.values()]
      .filter((rec) => CATEGORY[statusClass(rec.data)] === chip.dataset.kind)
      .map((rec) => rec.data.id);
    if (!ids.length) return;
    const kind = chip.dataset.kind;
    state.cycle[kind] = ((state.cycle[kind] ?? -1) + 1) % ids.length;
    const rec = state.devices.get(ids[state.cycle[kind]]);
    map.flyTo([rec.data.lat, rec.data.lng], Math.max(map.getZoom(), 17));
    select(rec.data.id);
  });
  btnAdd.addEventListener("click", () => setAdding(!state.adding));
  btnMove.addEventListener("click", () => setMoving(!state.moving));
  $("#search").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("#q").value.trim();
    if (text && map) search(text);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (state.adding) setAdding(false);
    else if (state.panelMode) closePanel();
  });

  init();
})();
