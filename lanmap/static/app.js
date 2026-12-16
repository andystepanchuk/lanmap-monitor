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
    links: new Map(), // id -> { data, line }
    selectedLinkId: null,
    linking: false,
    linkFrom: null, // device id picked as the first end of a new link
    linkPreview: null,
    clusters: [], // merged icons: { ids, latlng, marker }
    clusterOf: new Map(), // device id -> its cluster
    panelIds: [], // devices listed in the open cluster panel
    status: new Map(), // device id -> latest status from the server
    cycle: {}, // summary chip -> index of the device shown last
  };

  const $ = (selector) => document.querySelector(selector);
  const panel = $("#panel");
  const hint = $("#hint");
  const toastEl = $("#toast");
  const btnAdd = $("#btn-add");
  const btnMove = $("#btn-move");
  const btnLink = $("#btn-link");
  const btnFold = $("#btn-fold");
  const sidebar = $("#sidebar");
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
    else if (state.linking)
      text = state.linkFrom
        ? "Now click the second device. Press Esc to cancel."
        : "Click the first device, then the second. Press Esc to stop.";
    else if (state.moving) text = "Drag a device to a new position. Choose Move devices again when done.";
    else if (state.devices.size === 0 && !state.ghost) text = "Find your site with the search box, then choose Add device.";
    hint.textContent = text;
    hint.hidden = !text;
  }

  function refreshCount() {
    const n = state.devices.size;
    const m = state.links.size;
    $("#count").textContent = `${n === 1 ? "1 device" : `${n} devices`} \u00b7 ${m === 1 ? "1 link" : `${m} links`}`;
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
    for (const cluster of state.clusters) {
      const el = cluster.marker.getElement();
      if (el) el.classList.toggle("sel", cluster.ids.includes(state.selectedId));
    }
  }

  function addDevice(data) {
    const marker = L.marker([data.lat, data.lng], { icon: makeIcon(data), draggable: true, riseOnHover: true }).addTo(map);
    if (!state.moving) marker.dragging.disable();
    const rec = { data, marker };
    state.devices.set(data.id, rec);

    marker.on("click", () => {
      if (state.adding) return;
      if (state.linking) return pickForLink(data.id);
      select(data.id);
    });
    marker.on("drag", () => moveLinks(data.id));
    marker.on("dragend", async () => {
      const p = marker.getLatLng().wrap();
      try {
        Object.assign(rec.data, await api(`/devices/${data.id}`, { method: "PATCH", body: { lat: p.lat, lng: p.lng } }));
        if (state.selectedId === data.id && state.panelMode === "details") showDetails(data.id);
      } catch (err) {
        marker.setLatLng([rec.data.lat, rec.data.lng]);
        moveLinks(data.id);
        toast(`Could not move the device. ${err.message}`, true);
      }
    });
    return rec;
  }

  // ---- merging overlapping icons ---------------------------------------------

  const ICON_RADIUS = 20; // px: half of the 40 px device icon
  const MERGE_OVERLAP = 0.1; // merge when more than 10% of an icon is covered

  // Share of one icon's area that an equal icon `distance` px away covers.
  function overlapFraction(distance, r = ICON_RADIUS) {
    if (distance >= 2 * r) return 0;
    const x = distance / (2 * r);
    return (2 / Math.PI) * (Math.acos(x) - x * Math.sqrt(1 - x * x));
  }

  // Icons that overlap (directly or through a chain of overlapping icons) form one group.
  function groupOverlapping(recs) {
    const zoom = map.getZoom();
    const points = recs.map((rec) => map.project(rec.marker.getLatLng(), zoom));
    const parent = recs.map((_, i) => i);
    const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
    for (let i = 0; i < recs.length; i++) {
      for (let j = i + 1; j < recs.length; j++) {
        if (overlapFraction(points[i].distanceTo(points[j])) > MERGE_OVERLAP) parent[find(i)] = find(j);
      }
    }
    const groups = new Map();
    recs.forEach((rec, i) => {
      const root = find(i);
      if (!groups.has(root)) groups.set(root, []);
      groups.get(root).push(rec);
    });
    return [...groups.values()];
  }

  function showDevice(rec) {
    if (map.hasLayer(rec.marker)) return;
    rec.marker.addTo(map);
    rec.marker.setIcon(makeIcon(rec.data)); // the status may have changed while it was hidden
    if (state.moving) rec.marker.dragging.enable();
    else rec.marker.dragging.disable();
  }

  function clusterNames(cluster) {
    return cluster.ids.map((id) => state.devices.get(id).data.name).join(" + ");
  }

  // One ring segment per device, each in that device's own status colour.
  function makeClusterIcon(cluster) {
    const members = cluster.ids.map((id) => state.devices.get(id).data);
    const n = members.length;
    const stops = members
      .map((d, i) => `${statusColor(statusClass(d))} ${((i / n) * 100).toFixed(2)}% ${(((i + 1) / n) * 100).toFixed(2)}%`)
      .join(", ");
    return L.divIcon({
      className: "dev dev-cluster",
      html: `<div class="dev-badge cluster" style="background: conic-gradient(${stops})"><span class="disc">${ICONS.access_point}</span></div>
        <div class="dev-label">${esc(clusterNames(cluster))}</div>`,
      iconSize: [48, 48],
      iconAnchor: [24, 24],
    });
  }

  function refreshCluster(cluster) {
    cluster.marker.setIcon(makeClusterIcon(cluster));
    markSelected();
  }

  // Show a merged icon instead of overlapping device icons. While moving devices or drawing
  // links every device is shown on its own, so each one can be reached.
  function rebuildClusters() {
    if (!map) return;
    for (const cluster of state.clusters) cluster.marker.remove();
    state.clusters = [];
    state.clusterOf = new Map();
    const recs = [...state.devices.values()];
    const groups = state.moving || state.linking ? recs.map((rec) => [rec]) : groupOverlapping(recs);
    for (const group of groups) {
      if (group.length === 1) {
        showDevice(group[0]);
        continue;
      }
      group.forEach((rec) => rec.marker.remove());
      const ids = group.map((rec) => rec.data.id).sort((a, b) => a - b);
      const lat = group.reduce((sum, rec) => sum + rec.data.lat, 0) / group.length;
      const lng = group.reduce((sum, rec) => sum + rec.data.lng, 0) / group.length;
      const cluster = { ids, latlng: L.latLng(lat, lng), marker: null };
      cluster.marker = L.marker(cluster.latlng, { riseOnHover: true }).addTo(map);
      cluster.marker.setIcon(makeClusterIcon(cluster));
      cluster.marker.getElement().title = clusterNames(cluster);
      cluster.marker.on("click", () => onClusterClick(cluster));
      state.clusters.push(cluster);
      ids.forEach((id) => state.clusterOf.set(id, cluster));
    }
    markSelected();
    markPick();
    moveLinks(null);
  }

  // Zoom in on the merged devices; when zooming cannot separate them, list them instead.
  function onClusterClick(cluster) {
    if (state.adding) return;
    const bounds = L.latLngBounds(cluster.ids.map((id) => state.devices.get(id).marker.getLatLng()));
    const padding = L.point(90, 90);
    const target = Math.min(map.getBoundsZoom(bounds, false, padding), map.getMaxZoom());
    if (target > map.getZoom()) map.fitBounds(bounds, { padding, maxZoom: map.getMaxZoom() });
    else showCluster(cluster.ids);
  }

  function showCluster(ids) {
    clearGhost();
    state.panelMode = "cluster";
    state.panelIds = ids;
    panel.hidden = false;
    const rows = ids
      .map((id) => state.devices.get(id).data)
      .map(
        (d) => `<li><button type="button" class="member st-${statusClass(d)}" data-id="${d.id}">
          <span class="dot"></span><span><b>${esc(d.name)}</b><small>${esc(d.ip)} &middot; ${esc(typeLabel(d.type))}</small></span></button></li>`
      )
      .join("");
    panel.innerHTML = `
      <div class="panel-head">
        <h2>${ids.length} devices at this spot</h2>
        <button type="button" class="icon-btn" data-close aria-label="Close panel">&times;</button>
      </div>
      <ul class="members">${rows}</ul>`;
    panel.querySelector("[data-close]").onclick = closePanel;
    panel.querySelectorAll(".member").forEach((button) => {
      button.onclick = () => select(Number(button.dataset.id));
    });
  }

  // ---- modes ---------------------------------------------------------------

  function setAdding(on) {
    state.adding = on;
    btnAdd.setAttribute("aria-pressed", String(on));
    $("#map").classList.toggle("adding", on);
    if (on) {
      setMoving(false);
      setLinking(false);
    }
    refreshHint();
  }

  function setMoving(on) {
    state.moving = on;
    btnMove.setAttribute("aria-pressed", String(on));
    $("#map").classList.toggle("moving", on);
    if (on) {
      setAdding(false);
      setLinking(false);
    }
    rebuildClusters(); // every device is shown on its own while moving
    for (const { marker } of state.devices.values()) {
      if (!marker.dragging) continue;
      if (on) marker.dragging.enable();
      else marker.dragging.disable();
    }
    refreshHint();
  }

  function setLinking(on) {
    state.linking = on;
    btnLink.setAttribute("aria-pressed", String(on));
    state.linkFrom = null;
    clearLinkPreview();
    markPick();
    if (on) {
      setAdding(false);
      setMoving(false);
    }
    rebuildClusters(); // every device is shown on its own while linking
    refreshHint();
  }

  function clearLinkPreview() {
    if (state.linkPreview) {
      state.linkPreview.remove();
      state.linkPreview = null;
    }
  }

  function markPick() {
    for (const [id, rec] of state.devices) {
      const el = rec.marker.getElement();
      if (el) el.classList.toggle("pick", id === state.linkFrom);
    }
  }

  // ---- panel ---------------------------------------------------------------

  function closePanel() {
    panel.hidden = true;
    panel.innerHTML = "";
    state.selectedId = null;
    state.selectedLinkId = null;
    state.panelMode = null;
    clearGhost();
    markSelected();
    styleLinks();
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
    state.selectedLinkId = null;
    styleLinks();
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
          styleLinks();
          rebuildClusters();
          showDetails(id);
        } else {
          const created = await api("/devices", { method: "POST", body: { ...body, lat: latlng.lat, lng: latlng.lng } });
          clearGhost();
          addDevice(created);
          refreshCount();
          rebuildClusters();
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
      for (const [linkId, link] of [...state.links]) {
        if (link.data.device_a === id || link.data.device_b === id) {
          link.line.remove();
          state.links.delete(linkId);
        }
      }
      closePanel();
      refreshCount();
      rebuildClusters();
    } catch (err) {
      toast(`Could not delete the device. ${err.message}`, true);
    }
  }

  // ---- links ---------------------------------------------------------------

  const LINK_VAR = {
    up: "--st-up",
    degraded1: "--st-d1",
    degraded2: "--st-d2",
    degraded3: "--st-d3",
    down: "--st-down",
    unknown: "--st-unknown",
    paused: "--st-paused",
  };
  const LINK_FALLBACK = {
    up: "#2f9e5b",
    degraded1: "#e3c21f",
    degraded2: "#f08a24",
    degraded3: "#d9531e",
    down: "#d32f3a",
    unknown: "#8a97a0",
    paused: "#c3cacf",
  };
  const statusColor = (status) =>
    getComputedStyle(document.documentElement).getPropertyValue(LINK_VAR[status]).trim() || LINK_FALLBACK[status];

  const endpoints = (l) => [state.devices.get(l.device_a), state.devices.get(l.device_b)];

  // A link has no checks of its own: it takes the worse state of its two devices.
  // down > degraded (worst level) > not checked / not monitored > up
  function linkStatus(l) {
    const [a, b] = endpoints(l);
    if (!a || !b) return "unknown";
    const classes = [statusClass(a.data), statusClass(b.data)];
    if (classes.includes("down")) return "down";
    const degraded = classes.filter((c) => c.startsWith("degraded")).sort().pop();
    if (degraded) return degraded;
    return classes.every((c) => c === "up") ? "up" : "unknown";
  }

  function linkStatusText(l) {
    const status = linkStatus(l);
    const names = (test) =>
      endpoints(l)
        .filter((rec) => rec && test(statusClass(rec.data)))
        .map((rec) => rec.data.name)
        .join(" and ");
    if (status === "up") return "Up";
    if (status === "down") return `Down: ${names((c) => c === "down")} not answering`;
    if (status.startsWith("degraded")) return `Degraded: ${names((c) => c.startsWith("degraded"))}`;
    return "Not checked yet";
  }

  function addLink(data) {
    const line = L.polyline([], { weight: 5, opacity: 0.9, bubblingMouseEvents: false });
    line.addTo(map);
    const rec = { data, line };
    state.links.set(data.id, rec);
    line.on("click", (e) => {
      if (state.adding) return map.fire("click", { latlng: e.latlng });
      if (state.linking) return;
      selectLink(data.id);
    });
    moveLinks(null, rec);
    styleLink(rec);
    refreshCount();
    return rec;
  }

  function styleLink(rec, width = Number(rec.data.width) || 5) {
    const selected = state.selectedLinkId === rec.data.id;
    rec.line.setStyle({
      color: statusColor(linkStatus(rec.data)),
      dashArray: rec.data.style === "dashed" ? `${width * 2} ${Math.round(width * 1.6)}` : null,
      weight: selected ? width + 3 : width,
      opacity: selected ? 1 : 0.9,
    });
    rec.line.unbindTooltip();
    if (rec.data.label) rec.line.bindTooltip(esc(rec.data.label), { sticky: true });
  }

  function styleLinks() {
    for (const rec of state.links.values()) styleLink(rec);
  }

  function styleLinksOf(deviceId) {
    for (const rec of state.links.values()) {
      if (rec.data.device_a === deviceId || rec.data.device_b === deviceId) styleLink(rec);
    }
  }

  // Keep the lines attached to their devices (also while a device is being dragged).
  function moveLinks(deviceId, only) {
    const list = only ? [only] : [...state.links.values()];
    for (const rec of list) {
      if (deviceId !== null && rec.data.device_a !== deviceId && rec.data.device_b !== deviceId) continue;
      const [a, b] = endpoints(rec.data);
      if (!a || !b) continue;
      const ca = state.clusterOf.get(a.data.id);
      if (ca && ca === state.clusterOf.get(b.data.id)) {
        rec.line.remove(); // both ends are inside the same merged icon
        continue;
      }
      if (!map.hasLayer(rec.line)) rec.line.addTo(map);
      const spot = (r) => state.clusterOf.get(r.data.id)?.latlng ?? r.marker.getLatLng();
      rec.line.setLatLngs([spot(a), spot(b)]);
    }
  }

  async function pickForLink(id) {
    if (state.linkFrom === null) {
      state.linkFrom = id;
      state.linkPreview = L.polyline([], { color: "#ffffff", weight: 3, dashArray: "4 8", interactive: false }).addTo(map);
      state.linkPreview.setLatLngs([state.devices.get(id).marker.getLatLng(), state.devices.get(id).marker.getLatLng()]);
    } else if (state.linkFrom === id) {
      state.linkFrom = null; // clicked the same device again: start over
      clearLinkPreview();
    } else {
      const from = state.linkFrom;
      state.linkFrom = null;
      clearLinkPreview();
      try {
        const created = await api("/links", { method: "POST", body: { device_a: from, device_b: id } });
        addLink(created);
      } catch (err) {
        toast(err.message, true);
      }
    }
    markPick();
    refreshHint();
  }

  function selectLink(id) {
    clearGhost();
    state.selectedId = null;
    state.selectedLinkId = id;
    markSelected();
    styleLinks();
    showLink(id);
  }

  function showLink(id) {
    const rec = state.links.get(id);
    if (!rec) return closePanel();
    const l = rec.data;
    const [a, b] = endpoints(l);
    state.panelMode = "link";
    panel.hidden = false;
    const style = (value, label, dash) => `<label class="type"><input type="radio" name="style" value="${value}"${l.style === value ? " checked" : ""}>
      <svg viewBox="0 0 48 10" aria-hidden="true"><path d="M2 5h44" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-dasharray="${dash}"/></svg>
      <span class="lbl">${label}</span></label>`;
    panel.innerHTML = `
      <form id="link-form" novalidate>
        <div class="panel-head">
          <h2>Link</h2>
          <button type="button" class="icon-btn" data-close aria-label="Close panel">&times;</button>
        </div>
        <p class="status st-${linkStatus(l)}"><span class="dot"></span>${esc(linkStatusText(l))}</p>
        <dl class="facts">
          <dt>From</dt><dd>${esc(a.data.name)}</dd>
          <dt>To</dt><dd>${esc(b.data.name)}</dd>
        </dl>
        <label class="field"><span>Label</span>
          <input name="label" maxlength="80" autocomplete="off" placeholder="for example: fiber 1G" value="${esc(l.label)}"></label>
        <fieldset class="types styles"><legend>Line</legend>${style("solid", "Solid", "0")}${style("dashed", "Dashed", "7 6")}</fieldset>
        <label class="field"><span>Thickness: <output>${l.width || 5}</output> px</span>
          <input type="range" name="width" min="1" max="12" step="1" value="${l.width || 5}"></label>
        <p class="err" role="alert" hidden></p>
        <div class="row">
          <button type="submit" class="primary">Save changes</button>
          <button type="button" class="danger" data-delete>Delete link</button>
        </div>
      </form>`;
    const form = panel.querySelector("#link-form");
    const err = form.querySelector(".err");
    form.querySelector("[data-close]").onclick = closePanel;
    form.elements.width.addEventListener("input", () => {
      form.querySelector("output").textContent = form.elements.width.value;
      styleLink(rec, Number(form.elements.width.value)); // live preview until saved
    });
    form.querySelector("[data-delete]").onclick = async () => {
      if (!confirm(`Delete the link between "${a.data.name}" and "${b.data.name}"?`)) return;
      try {
        await api(`/links/${id}`, { method: "DELETE" });
        rec.line.remove();
        state.links.delete(id);
        closePanel();
        refreshCount();
      } catch (e) {
        toast(`Could not delete the link. ${e.message}`, true);
      }
    };
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      err.hidden = true;
      try {
        const body = {
          label: form.elements.label.value.trim(),
          style: form.elements.style.value,
          width: Number(form.elements.width.value),
        };
        Object.assign(rec.data, await api(`/links/${id}`, { method: "PATCH", body }));
        styleLink(rec);
        showLink(id);
      } catch (e) {
        err.textContent = e.message;
        err.hidden = false;
      }
    });
  }

  // ---- live status ---------------------------------------------------------

  const CATEGORY = {
    up: "up",
    degraded1: "degraded",
    degraded2: "degraded",
    degraded3: "degraded",
    down: "down",
    unknown: "unknown",
    paused: "unknown", // not monitored
  };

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
    styleLinksOf(id);
    const cluster = state.clusterOf.get(id);
    if (cluster) refreshCluster(cluster);
    if (state.panelMode === "cluster" && state.panelIds.includes(id)) showCluster(state.panelIds);
    if (state.selectedId === id && state.panelMode === "details") showDetails(id);
  }

  function updateSummary() {
    const counts = { up: 0, degraded: 0, down: 0, unknown: 0 };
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
        styleLinks();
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

  // ---- left panel ----------------------------------------------------------------

  function setBaseLayer(key, save = true) {
    for (const [name, layer] of Object.entries(layers)) {
      if (name === key) {
        if (!map.hasLayer(layer)) layer.addTo(map);
      } else if (map.hasLayer(layer)) {
        map.removeLayer(layer);
      }
    }
    if (save) queueSave("map_layer", key);
  }

  function setFolded(folded, save = true) {
    sidebar.classList.toggle("folded", folded);
    btnFold.setAttribute("aria-expanded", String(!folded));
    const label = folded ? "Unfold panel" : "Fold panel";
    btnFold.setAttribute("aria-label", label);
    btnFold.title = label;
    if (map) map.invalidateSize();
    if (save) queueSave("panel_folded", folded ? "1" : "0");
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
    let devices, settings, links;
    try {
      [state.types, devices, settings, links] = await Promise.all([
        api("/device-types"),
        api("/devices"),
        api("/settings"),
        api("/links"),
      ]);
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
    const baseKey = settings.map_layer === "osm" ? "osm" : "esri";
    $(`input[name="maptype"][value="${baseKey}"]`).checked = true;
    $("#side-body").addEventListener("change", (e) => {
      if (e.target.name === "maptype") setBaseLayer(e.target.value);
    });
    setFolded(settings.panel_folded ? settings.panel_folded === "1" : matchMedia("(max-width: 640px)").matches, false);
    map.on("moveend", () => {
      const c = map.getCenter();
      queueSave("map_view", JSON.stringify({ lat: c.lat, lng: c.lng, zoom: map.getZoom() }));
    });
    map.on("click", (e) => {
      if (state.adding) {
        setAdding(false);
        startCreate(e.latlng.wrap());
      } else if (state.panelMode === "details" || state.panelMode === "link" || state.panelMode === "cluster") {
        closePanel();
      }
    });
    map.on("mousemove", (e) => {
      if (state.linkPreview && state.linkFrom) {
        const from = state.devices.get(state.linkFrom).marker.getLatLng();
        state.linkPreview.setLatLngs([from, e.latlng]);
      }
    });

    for (const d of devices) addDevice(d);
    for (const l of links) addLink(l);

    let view = null;
    try { view = JSON.parse(settings.map_view); } catch (_) { /* none saved */ }
    if (view && [view.lat, view.lng, view.zoom].every(Number.isFinite)) {
      map.setView([view.lat, view.lng], view.zoom);
    } else if (devices.length) {
      map.fitBounds(L.latLngBounds(devices.map((d) => [d.lat, d.lng])), { padding: [80, 80], maxZoom: 18 });
    }
    refreshCount();
    rebuildClusters();
    map.on("zoomend", rebuildClusters);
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
  btnFold.addEventListener("click", () => setFolded(!sidebar.classList.contains("folded")));
  btnAdd.addEventListener("click", () => setAdding(!state.adding));
  btnMove.addEventListener("click", () => setMoving(!state.moving));
  btnLink.addEventListener("click", () => setLinking(!state.linking));
  $("#search").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $("#q").value.trim();
    if (text && map) search(text);
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (state.adding) setAdding(false);
    else if (state.linking) setLinking(false);
    else if (state.panelMode) closePanel();
  });

  init();
})();
