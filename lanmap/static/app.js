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
    user: null, // { name, role } of the signed-in user
    initialized: false, // the map has been built (after that, signing in again reloads the page)
    signedOut: false,
    profiles: [], // ping presets
    profileSel: null, // preset shown in the dialog: its id, or "new"
    profileDraft: null, // values of a preset that is not saved yet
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
  const btnProfiles = $("#btn-profiles");
  const modal = $("#profiles-modal");
  const sidebar = $("#sidebar");
  let map;
  let layers;

  const esc = (value) =>
    String(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---- API ---------------------------------------------------------------

  const FIELD_LABELS = {
    interval_s: "Interval",
    timeout_ms: "Timeout",
    pings_per_check: "Pings per check",
    min_replies_for_ok: "Replies for an OK check",
    fail_threshold: "Failed checks until down",
    recover_threshold: "OK checks until up again",
    window_pings: "Pings measured",
    degraded_loss_1: "Loss level 1",
    degraded_loss_2: "Loss level 2",
    degraded_loss_3: "Loss level 3",
    slow_rtt_ms: "Slow reply limit",
    tcp_port: "TCP port",
    new_password: "New password",
    current_password: "Current password",
  };

  function formatError(detail) {
    if (typeof detail === "string") return detail;
    if (Array.isArray(detail)) {
      return detail
        .map((e) => {
          const field = e.loc[e.loc.length - 1];
          const text = String(e.msg).replace(/^Value error, /, "");
          const label = FIELD_LABELS[field] || (e.loc.length > 1 ? field : "");
          return label ? `${label}: ${text}` : text;
        })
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
      if (res.status === 401 && !path.startsWith("/auth/")) signedOut(); // the session ended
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
      html: `<div class="dev-badge st-${status}">${ICONS[d.type] || ICONS.generic}</div><div class="dev-label ${toneClass(d)}">${esc(d.name)}</div>`,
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

  function clusterNamesHtml(cluster) {
    return cluster.ids
      .map((id) => state.devices.get(id).data)
      .map((d) => `<span class="${toneClass(d)}">${esc(d.name)}</span>`)
      .join(" + ");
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
        <div class="dev-label">${clusterNamesHtml(cluster)}</div>`,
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
    stopHistory();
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
    stopHistory();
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
      <dl class="facts">${detailRows(d)}</dl>
      <section class="history" aria-label="Last 24 hours">
        <h3>Last 24 hours <span class="keys"><i class="k-deg"></i>degraded<i class="k-down"></i>down</span></h3>
        <div id="history-chart" class="chart"><p class="muted">Loading&hellip;</p></div>
        <ul id="history-events" class="events"></ul>
      </section>
      ${
        isAdmin()
          ? `<div class="row">
        <button type="button" data-edit>Edit</button>
        <button type="button" class="danger" data-delete>Delete</button>
      </div>`
          : ""
      }`;
    panel.querySelector("[data-close]").onclick = closePanel;
    const edit = panel.querySelector("[data-edit]");
    if (edit) edit.onclick = () => showForm({ mode: "edit", id });
    const remove = panel.querySelector("[data-delete]");
    if (remove) remove.onclick = () => removeDevice(id);
    startHistory(id, panel);
  }

  function detailRows(d) {
    return `${monitorRows(d)}
        <dt>IP address</dt><dd>${esc(d.ip)}</dd>
        <dt>Type</dt><dd>${esc(typeLabel(d.type))}</dd>
        <dt>Ping preset</dt><dd>${esc(presetLabel(d))}</dd>
        <dt>Position</dt><dd>${d.lat.toFixed(5)}, ${d.lng.toFixed(5)}</dd>
        ${d.notes ? `<dt>Notes</dt><dd>${esc(d.notes).replace(/\n/g, "<br>")}</dd>` : ""}`;
  }

  // A new check result changes the status and the numbers, but must not redraw the chart.
  function updateDetailsLive(id) {
    const rec = state.devices.get(id);
    const status = panel.querySelector(".status");
    const facts = panel.querySelector(".facts");
    if (!rec || !status || !facts) return showDetails(id);
    status.className = `status st-${statusClass(rec.data)}`;
    status.innerHTML = `<span class="dot"></span>${esc(statusText(rec.data))}`;
    facts.innerHTML = detailRows(rec.data);
  }

  function showForm({ mode, id, latlng }) {
    if (!isAdmin()) return; // the server refuses it as well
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
        <label class="field"><span>Ping preset</span>
          <select name="profile_id">${presetOptions(d.profile_id)}</select></label>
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
        profile_id: form.elements.profile_id.value === "" ? null : Number(form.elements.profile_id.value),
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

    stopHistory();
    form.elements.name.focus();
  }

  function startCreate(latlng) {
    if (!isAdmin()) return;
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
    if (!isAdmin()) return;
    const rec = state.devices.get(id);
    if (!rec || !confirm(`Delete "${rec.data.name}"? Links to this device will be removed too.`)) return;
    try {
      await api(`/devices/${id}`, { method: "DELETE" });
      rec.marker.remove();
      state.devices.delete(id);
      state.status.delete(id);
      historyCache.delete(id);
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
    stopHistory();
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
        ${
          isAdmin()
            ? `<div class="row">
          <button type="submit" class="primary">Save changes</button>
          <button type="button" class="danger" data-delete>Delete link</button>
        </div>`
            : ""
        }
      </form>`;
    const form = panel.querySelector("#link-form");
    if (!isAdmin()) form.querySelectorAll("input").forEach((input) => (input.disabled = true));
    const err = form.querySelector(".err");
    form.querySelector("[data-close]").onclick = closePanel;
    form.elements.width.addEventListener("input", () => {
      form.querySelector("output").textContent = form.elements.width.value;
      styleLink(rec, Number(form.elements.width.value)); // live preview until saved
    });
    const removeLink = form.querySelector("[data-delete]");
    if (removeLink) removeLink.onclick = async () => {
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

  // Names use four colours: green (up), yellow, orange (degraded 1-2), red (degraded 3 and down).
  const TONE = { up: "green", degraded1: "yellow", degraded2: "orange", degraded3: "red", down: "red" };
  function toneClass(d) {
    const status = statusClass(d);
    return `tone-${TONE[status] || status}`;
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
    const label = el && el.querySelector(".dev-label");
    if (label) label.className = `dev-label ${toneClass(rec.data)}`;
    styleLinksOf(id);
    const cluster = state.clusterOf.get(id);
    if (cluster) refreshCluster(cluster);
    if (state.panelMode === "cluster" && state.panelIds.includes(id)) showCluster(state.panelIds);
    if (state.selectedId === id && state.panelMode === "details") updateDetailsLive(id);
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
        const before = state.status.get(msg.id)?.state;
        state.status.set(msg.id, msg.status);
        applyStatus(msg.id);
        updateSummary();
        noteStateChange(msg.id, before, msg.status.state);
      } else if (msg.type === "engine") {
        applyEngine(msg);
      }
    };
    ws.onclose = async () => {
      if (state.signedOut) return;
      try {
        const me = await api("/auth/me");
        if (!me.authenticated) return signedOut();
      } catch (_) { /* the server cannot be reached: try again below */ }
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

  // ---- 24 hour history (in the device form) ---------------------------------------------

  const STATE_WORD = {
    up: "Up",
    down: "Down",
    degraded1: "Degraded",
    degraded2: "Degraded",
    degraded3: "Degraded",
    unknown: "Not checked",
  };
  let historyTimer = null;

  function stopHistory() {
    clearInterval(historyTimer);
    historyTimer = null;
  }

  const historyCache = new Map(); // device id -> { data, at }

  function startHistory(id, root) {
    stopHistory();
    const chart = root.querySelector("#history-chart");
    const events = root.querySelector("#history-events");
    const cached = historyCache.get(id);
    if (cached) renderHistory(chart, events, cached.data);
    const load = async () => {
      if (!chart.isConnected) return stopHistory();
      try {
        const data = await api(`/devices/${id}/history?hours=24`);
        historyCache.set(id, { data, at: Date.now() });
        if (chart.isConnected) renderHistory(chart, events, data);
      } catch (err) {
        if (chart.isConnected && !cached) chart.innerHTML = `<p class="muted">Could not load the history. ${esc(err.message)}</p>`;
      }
    };
    if (!cached || Date.now() - cached.at > 10000) load();
    historyTimer = setInterval(load, 30000);
  }

  function fmtShort(ts) {
    const dt = new Date(ts * 1000);
    return dt.toDateString() === new Date().toDateString()
      ? dt.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : dt.toLocaleString([], { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }

  function renderHistory(chart, eventsEl, data) {
    const s = data.summary;
    if (!s.checks) {
      chart.innerHTML = '<p class="muted">No checks in the last 24 hours yet.</p>';
      eventsEl.innerHTML = "";
      return;
    }
    const W = 290, H = 104, PL = 42, PR = 4, PT = 6, PB = 18;
    const plotW = W - PL - PR;
    const plotH = H - PT - PB;
    const base = PT + plotH;
    const slotCount = Math.round((data.hours * 3600) / data.bucket_s);
    const slotW = plotW / slotCount;
    const slotOf = (b) => Math.min(slotCount - 1, Math.round((b.t - data.start) / data.bucket_s));
    const bySlot = new Map(data.buckets.map((b) => [slotOf(b), b]));
    const maxAvg = Math.max(1, ...data.buckets.map((b) => b.rtt ?? 0));
    const scale = [10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000].find((n) => n >= maxAvg * 1.05) ?? Math.ceil(maxAvg);

    // coloured bands behind the line for the periods that were not fine
    const bands = data.buckets
      .filter((b) => b.state && b.state !== "up")
      .map(
        (b) =>
          `<rect x="${(PL + slotOf(b) * slotW).toFixed(2)}" y="${PT}" width="${(slotW + 0.4).toFixed(2)}" height="${plotH}" fill="${statusColor(b.state)}" opacity="${b.state === "down" ? 0.4 : 0.28}"/>`
      )
      .join("");

    // the line breaks where no reply came back
    const segments = [];
    let current = [];
    for (let i = 0; i < slotCount; i++) {
      const b = bySlot.get(i);
      if (b && b.rtt != null) {
        current.push([PL + (i + 0.5) * slotW, PT + plotH * (1 - Math.min(b.rtt, scale) / scale)]);
      } else if (current.length) {
        segments.push(current);
        current = [];
      }
    }
    if (current.length) segments.push(current);
    const line = segments
      .map((seg) =>
        seg.length === 1
          ? `<circle cx="${seg[0][0].toFixed(1)}" cy="${seg[0][1].toFixed(1)}" r="1.6" fill="#1c5fb8"/>`
          : `<polyline points="${seg.map((p) => p.map((n) => n.toFixed(1)).join(",")).join(" ")}" fill="none" stroke="#1c5fb8" stroke-width="1.5" stroke-linejoin="round"/>`
      )
      .join("");

    chart.innerHTML = `
      <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Response time of the last ${data.hours} hours">
        ${bands}
        <line class="grid" x1="${PL}" y1="${PT + plotH / 2}" x2="${W - PR}" y2="${PT + plotH / 2}"/>
        <line class="axis" x1="${PL}" y1="${base}" x2="${W - PR}" y2="${base}"/>
        ${line}
        <text x="${PL - 4}" y="${PT + 8}" text-anchor="end">${scale} ms</text>
        <text x="${PL - 4}" y="${base}" text-anchor="end">0</text>
        <text x="${PL}" y="${H - 5}">${data.hours} h ago</text>
        <text x="${PL + plotW / 2}" y="${H - 5}" text-anchor="middle">${data.hours / 2} h</text>
        <text x="${W - PR}" y="${H - 5}" text-anchor="end">now</text>
        <line class="cursor" x1="0" y1="${PT}" x2="0" y2="${base}" visibility="hidden"/>
        <rect class="hit" x="${PL}" y="${PT}" width="${plotW}" height="${plotH}" fill="transparent"/>
      </svg>
      <p class="readout"></p>`;

    const readout = chart.querySelector(".readout");
    const cursor = chart.querySelector(".cursor");
    const svg = chart.querySelector("svg");
    const summary = `Average ${s.avg_rtt ?? "-"} ms \u00b7 slowest check ${s.max_rtt ?? "-"} ms \u00b7 packet loss ${s.loss ?? 0}% \u00b7 ${s.checks} checks`;
    readout.textContent = summary;
    const hit = chart.querySelector(".hit");
    hit.addEventListener("mousemove", (ev) => {
      const box = svg.getBoundingClientRect();
      if (!box.width) return;
      const x = ((ev.clientX - box.left) / box.width) * W;
      const i = Math.max(0, Math.min(slotCount - 1, Math.floor((x - PL) / slotW)));
      const b = bySlot.get(i);
      const cx = PL + (i + 0.5) * slotW;
      cursor.setAttribute("x1", cx);
      cursor.setAttribute("x2", cx);
      cursor.setAttribute("visibility", "visible");
      const when = fmtShort(data.start + i * data.bucket_s);
      readout.textContent = b
        ? `${when} \u00b7 ${b.rtt == null ? "no reply" : Math.round(b.rtt) + " ms"} \u00b7 loss ${b.loss ?? 0}% \u00b7 ${STATE_WORD[b.state] ?? "Not checked"}`
        : `${when} \u00b7 no checks`;
    });
    hit.addEventListener("mouseleave", () => {
      cursor.setAttribute("visibility", "hidden");
      readout.textContent = summary;
    });

    eventsEl.innerHTML =
      data.events
        .slice(0, 5)
        .map(
          (ev) =>
            `<li><span class="dot st-${esc(ev.new_state)}"></span><time>${esc(fmtTime(ev.ts))}</time> ${esc(STATE_WORD[ev.old_state] ?? ev.old_state)} &rarr; ${esc(STATE_WORD[ev.new_state] ?? ev.new_state)}</li>`
        )
        .join("") || '<li class="muted">No state changes in this period.</li>';
  }

  // ---- ping presets ----------------------------------------------------------------

  const PRESET_DEFAULTS = {
    name: "",
    method: "icmp",
    tcp_port: null,
    interval_s: 10,
    timeout_ms: 1000,
    pings_per_check: 3,
    min_replies_for_ok: 1,
    fail_threshold: 3,
    recover_threshold: 2,
    window_pings: 30,
    degraded_loss_1: 10,
    degraded_loss_2: 30,
    degraded_loss_3: 50,
    slow_rtt_ms: null,
  };
  const PRESET_KEYS = Object.keys(PRESET_DEFAULTS);
  const PING_GAP_S = 0.2; // pause between the pings of one check (same as the server)

  const profileById = (id) => state.profiles.find((p) => p.id === id);
  const defaultProfile = () => state.profiles.find((p) => p.is_default);

  function presetLabel(d) {
    if (d.profile_id == null) return `Default (${defaultProfile()?.name ?? "?"})`;
    return profileById(d.profile_id)?.name ?? "?";
  }

  function presetOptions(selected) {
    const first = `<option value="">Follow the default (${esc(defaultProfile()?.name ?? "?")})</option>`;
    return (
      first +
      state.profiles
        .map((p) => `<option value="${p.id}"${p.id === selected ? " selected" : ""}>${esc(p.name)}</option>`)
        .join("")
    );
  }

  async function loadProfiles() {
    state.profiles = await api("/profiles");
  }

  function readPreset(form) {
    const f = form.elements;
    const num = (name) => (f[name].value.trim() === "" ? null : Number(f[name].value));
    const method = f.method.value;
    return {
      name: f.name.value.trim(),
      method,
      tcp_port: method === "tcp" ? num("tcp_port") : null,
      interval_s: num("interval_s"),
      timeout_ms: num("timeout_ms"),
      pings_per_check: num("pings_per_check"),
      min_replies_for_ok: num("min_replies_for_ok"),
      fail_threshold: num("fail_threshold"),
      recover_threshold: num("recover_threshold"),
      window_pings: num("window_pings"),
      degraded_loss_1: num("degraded_loss_1"),
      degraded_loss_2: num("degraded_loss_2"),
      degraded_loss_3: num("degraded_loss_3"),
      slow_rtt_ms: num("slow_rtt_ms"),
    };
  }

  // The same rules the server applies, in plain words.
  function validatePreset(v) {
    if (!v.name) return "Enter a name for the preset.";
    if (v.method === "tcp" && !(Number.isInteger(v.tcp_port) && v.tcp_port >= 1 && v.tcp_port <= 65535)) {
      return "Enter a TCP port from 1 to 65535.";
    }
    const ranges = [
      ["interval_s", "Interval", 1, 3600],
      ["pings_per_check", "Pings per check", 1, 10],
      ["timeout_ms", "Timeout per ping", 50, 10000],
      ["min_replies_for_ok", "Replies for an OK check", 1, 10],
      ["fail_threshold", "Failed checks until down", 1, 20],
      ["recover_threshold", "OK checks until up again", 1, 20],
      ["window_pings", "Pings measured", 1, 200],
      ["degraded_loss_1", "Loss level 1", 1, 99],
      ["degraded_loss_2", "Loss level 2", 1, 99],
      ["degraded_loss_3", "Loss level 3", 1, 99],
    ];
    for (const [key, label, lo, hi] of ranges) {
      if (!Number.isInteger(v[key]) || v[key] < lo || v[key] > hi) return `${label} must be a whole number from ${lo} to ${hi}.`;
    }
    if (v.slow_rtt_ms !== null && !(Number.isInteger(v.slow_rtt_ms) && v.slow_rtt_ms >= 1 && v.slow_rtt_ms <= 10000)) {
      return "The slow reply limit must be from 1 to 10000 ms, or empty to switch it off.";
    }
    if (v.min_replies_for_ok > v.pings_per_check) return "Replies for an OK check cannot be more than the pings per check.";
    if (v.window_pings < v.pings_per_check) return "Pings measured must be at least the pings per check.";
    if (!(v.degraded_loss_1 < v.degraded_loss_2 && v.degraded_loss_2 < v.degraded_loss_3)) {
      return "The loss limits must increase from level 1 to level 3.";
    }
    const longest = v.pings_per_check * (v.timeout_ms / 1000 + PING_GAP_S);
    if (longest > v.interval_s) {
      return `A check can take up to ${longest.toFixed(1)} s but the interval is ${v.interval_s} s. Use fewer pings or a shorter timeout, or a longer interval.`;
    }
    return "";
  }

  function renderPresetList() {
    const list = $("#preset-list");
    list.innerHTML =
      state.profiles
        .map(
          (p) => `<button type="button" class="preset" data-id="${p.id}"${state.profileSel === p.id ? ' aria-current="true"' : ""}>
            <b>${esc(p.name)}</b><small>${p.is_default ? "default &middot; " : ""}${p.device_count} device${p.device_count === 1 ? "" : "s"}</small></button>`
        )
        .join("") +
      `<button type="button" class="preset new" data-new${state.profileSel === "new" ? ' aria-current="true"' : ""}>+ New preset</button>`;
    list.querySelectorAll("[data-id]").forEach((b) => (b.onclick = () => selectPreset(Number(b.dataset.id))));
    list.querySelector("[data-new]").onclick = () => newPreset();
  }

  function selectPreset(id) {
    state.profileSel = id;
    state.profileDraft = null;
    renderPresetList();
    renderPresetForm();
  }

  function newPreset(copyFrom) {
    state.profileSel = "new";
    const base = { ...PRESET_DEFAULTS };
    if (copyFrom) for (const key of PRESET_KEYS) base[key] = copyFrom[key];
    base.name = copyFrom ? `${copyFrom.name} copy`.slice(0, 40) : "";
    state.profileDraft = base;
    renderPresetList();
    renderPresetForm();
    $("#preset-form").elements.name.focus();
  }

  function renderPresetForm() {
    const form = $("#preset-form");
    const isNew = state.profileSel === "new";
    const p = isNew ? state.profileDraft : profileById(state.profileSel);
    if (!p) return;
    const num = (name, label, hint, min, max) => `<label class="field"><span>${label}</span>
      <input type="number" name="${name}" min="${min}" max="${max}" step="1" inputmode="numeric" value="${p[name] ?? ""}">
      <small>${hint}</small></label>`;
    form.innerHTML = `
      <label class="field"><span>Name</span><input name="name" maxlength="40" autocomplete="off" value="${esc(p.name)}"></label>
      <fieldset class="group"><legend>Check</legend>
        <div class="choices" role="radiogroup" aria-label="Method">
          <label class="choice"><input type="radio" name="method" value="icmp"${p.method === "icmp" ? " checked" : ""}>Ping (ICMP)</label>
          <label class="choice"><input type="radio" name="method" value="tcp"${p.method === "tcp" ? " checked" : ""}>TCP connect</label>
        </div>
        <div class="grid2">
          <div id="port-field">${num("tcp_port", "TCP port", "the port to connect to", 1, 65535)}</div>
          ${num("interval_s", "Interval (s)", "time between two checks", 1, 3600)}
          ${num("pings_per_check", "Pings per check", "packets, or connect tries for TCP", 1, 10)}
          ${num("timeout_ms", "Timeout per ping (ms)", "how long to wait for a reply", 50, 10000)}
        </div>
      </fieldset>
      <fieldset class="group"><legend>Up and down</legend>
        <div class="grid2">
          ${num("min_replies_for_ok", "Replies for an OK check", "at least this many of the pings", 1, 10)}
          ${num("fail_threshold", "Failed checks until down", "in a row", 1, 20)}
          ${num("recover_threshold", "OK checks until up again", "in a row, after being down", 1, 20)}
        </div>
        <p class="derived" aria-live="polite"></p>
      </fieldset>
      <fieldset class="group"><legend>Degraded (packet loss)</legend>
        <div class="grid2">
          ${num("window_pings", "Pings measured", "loss is counted over the last pings", 1, 200)}
          ${num("slow_rtt_ms", "Slow reply limit (ms)", "empty = off; slower replies count as degraded", 1, 10000)}
          ${num("degraded_loss_1", "Level 1: loss above (%)", "yellow", 1, 99)}
          ${num("degraded_loss_2", "Level 2: loss above (%)", "orange", 1, 99)}
          ${num("degraded_loss_3", "Level 3: loss above (%)", "red", 1, 99)}
        </div>
      </fieldset>
      <p class="err" role="alert" hidden></p>
      <div class="row">
        <button type="submit" class="primary">${isNew ? "Create preset" : "Save changes"}</button>
        ${isNew ? "" : '<button type="button" data-copy>Duplicate</button>'}
        ${isNew || p.is_default ? "" : '<button type="button" data-default>Make default</button><button type="button" class="danger" data-delete>Delete</button>'}
      </div>`;

    const err = form.querySelector(".err");
    const showErr = (message) => {
      err.textContent = message;
      err.hidden = false;
    };
    const refresh = () => {
      form.querySelector("#port-field").hidden = form.elements.method.value !== "tcp";
      const v = readPreset(form);
      const ok = [v.interval_s, v.fail_threshold, v.recover_threshold, v.pings_per_check, v.timeout_ms].every(Number.isFinite);
      form.querySelector(".derived").textContent = ok
        ? `Down after about ${v.fail_threshold * v.interval_s} s without a successful check; up again after about ${v.recover_threshold * v.interval_s} s. A check takes up to ${(v.pings_per_check * (v.timeout_ms / 1000 + PING_GAP_S)).toFixed(1)} s.`
        : "";
    };
    form.oninput = form.onchange = refresh;
    refresh();

    form.onsubmit = async (ev) => {
      ev.preventDefault();
      err.hidden = true;
      const values = readPreset(form);
      const problem = validatePreset(values);
      if (problem) return showErr(problem);
      try {
        const saved = isNew
          ? await api("/profiles", { method: "POST", body: values })
          : await api(`/profiles/${p.id}`, { method: "PUT", body: values });
        await loadProfiles();
        selectPreset(saved.id);
        toast(isNew ? "Preset created." : "Preset saved.");
      } catch (e) {
        showErr(e.message);
      }
    };
    const copy = form.querySelector("[data-copy]");
    if (copy) copy.onclick = () => newPreset(p);
    const makeDefault = form.querySelector("[data-default]");
    if (makeDefault) {
      makeDefault.onclick = async () => {
        try {
          await api(`/profiles/${p.id}/default`, { method: "POST" });
          await loadProfiles();
          selectPreset(p.id);
        } catch (e) {
          showErr(e.message);
        }
      };
    }
    const remove = form.querySelector("[data-delete]");
    if (remove) {
      remove.onclick = async () => {
        const used = p.device_count;
        const note = used ? ` ${used} device${used === 1 ? "" : "s"} will follow the default preset instead.` : "";
        if (!confirm(`Delete the preset "${p.name}"?${note}`)) return;
        try {
          await api(`/profiles/${p.id}`, { method: "DELETE" });
          for (const rec of state.devices.values()) if (rec.data.profile_id === p.id) rec.data.profile_id = null;
          await loadProfiles();
          selectPreset(defaultProfile().id);
        } catch (e) {
          showErr(e.message);
        }
      };
    }
  }

  async function openProfiles() {
    try {
      await loadProfiles();
    } catch (err) {
      return toast(`Could not load the presets. ${err.message}`, true);
    }
    modal.hidden = false;
    selectPreset(profileById(state.profileSel) ? state.profileSel : defaultProfile().id);
    $("#preset-form").elements.name.focus();
  }

  function closeProfiles() {
    modal.hidden = true;
    btnProfiles.focus();
    if (state.panelMode === "details" && state.selectedId !== null) showDetails(state.selectedId);
  }

  // ---- sound alerts ----------------------------------------------------------------------

  const SOUND_ROWS = [
    ["down", "Down"],
    ["degraded3", "Degraded 3"],
    ["degraded2", "Degraded 2"],
    ["degraded1", "Degraded 1"],
    ["up", "Up again"],
  ];
  const SEVERITY = { up: 1, degraded1: 2, degraded2: 3, degraded3: 4, down: 5 };
  const sound = {
    enabled: false,
    volume: 70,
    states: new Set(Object.keys(SEVERITY)), // the states that make a sound
    files: null, // state -> { file, url } | null, from the server
    sig: "",
    filesAt: 0,
    queue: [],
    timer: null,
  };

  async function getSounds() {
    if (!sound.files || Date.now() - sound.filesAt > 30000) {
      const data = await api("/sounds");
      sound.files = data.files;
      sound.filesAt = Date.now();
      $("#sound-folder").textContent = `Sound files: ${data.folder}`;
      const sig = JSON.stringify(data.files);
      if (sig !== sound.sig) {
        sound.sig = sig;
        renderSoundList();
      }
    }
    return sound.files;
  }

  function renderSoundList() {
    $("#sound-list").innerHTML = SOUND_ROWS.map(([key, label]) => {
      const has = Boolean(sound.files && sound.files[key]);
      return `<li>
        <label class="check"><input type="checkbox" data-state="${key}"${sound.states.has(key) && has ? " checked" : ""}${has ? "" : " disabled"}>
          <span class="dot st-${key}"></span><span>${label}</span></label>
        <button type="button" class="play" data-play="${key}" title="${has ? "Play" : "No sound file"}" aria-label="Play the ${label} sound"${has ? "" : " disabled"}>&#9654;</button>
      </li>`;
    }).join("");
  }

  async function playSound(stateName) {
    let files;
    try {
      files = await getSounds();
    } catch (_) {
      return;
    }
    const entry = files[stateName];
    if (!entry) return;
    const audio = new Audio(entry.url);
    audio.volume = sound.volume / 100;
    try {
      await audio.play();
      $("#sound-note").hidden = true;
    } catch (err) {
      if (err && err.name === "NotAllowedError") {
        const note = $("#sound-note");
        note.textContent = "The browser blocks sound until you click on this page once.";
        note.hidden = false;
      }
    }
  }

  // Several devices can change at once (for example after a restart): one sound, the most serious.
  function noteStateChange(id, before, after) {
    if (!sound.enabled || before === undefined || before === after) return;
    const rec = state.devices.get(id);
    if (!rec || rec.data.enabled === false) return;
    if (!(after in SEVERITY) || !sound.states.has(after)) return;
    if (before === "unknown" && after === "up") return; // the first result after a start
    if (before === "paused") return;
    sound.queue.push(after);
    if (!sound.timer) sound.timer = setTimeout(flushSound, 700);
  }

  function flushSound() {
    const best = sound.queue.sort((a, b) => SEVERITY[b] - SEVERITY[a])[0];
    sound.queue = [];
    sound.timer = null;
    if (best) playSound(best);
  }

  function initSound(settings) {
    sound.enabled = settings.sound_enabled === "1";
    const volume = Number(settings.sound_volume);
    if (settings.sound_volume !== undefined && Number.isFinite(volume)) sound.volume = Math.max(0, Math.min(100, volume));
    try {
      const saved = JSON.parse(settings.sound_states);
      if (Array.isArray(saved)) sound.states = new Set(saved.filter((k) => k in SEVERITY));
    } catch (_) { /* keep the default: every state */ }
    $("#sound-on").checked = sound.enabled;
    $("#sound-volume").value = sound.volume;
    renderSoundList();
    getSounds().catch(() => {});

    $("#sound-on").addEventListener("change", (e) => {
      sound.enabled = e.target.checked;
      queueSave("sound_enabled", sound.enabled ? "1" : "0");
      if (sound.enabled) $("#sound-note").hidden = true;
    });
    $("#sound-volume").addEventListener("input", (e) => {
      sound.volume = Number(e.target.value);
      queueSave("sound_volume", String(sound.volume));
    });
    $("#sound-list").addEventListener("change", (e) => {
      const key = e.target.dataset.state;
      if (!key) return;
      if (e.target.checked) sound.states.add(key);
      else sound.states.delete(key);
      queueSave("sound_states", JSON.stringify([...sound.states]));
    });
    $("#sound-list").addEventListener("click", (e) => {
      const button = e.target.closest("[data-play]");
      if (button && !button.disabled) playSound(button.dataset.play);
    });
    document.addEventListener("pointerdown", () => ($("#sound-note").hidden = true));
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

  // ---- sign in and account ------------------------------------------------------------------

  const isAdmin = () => state.user?.role === "admin";

  function showLogin(me, message) {
    $("#login").hidden = false;
    $("#login-setup").hidden = !(me && me.setup_needed);
    const err = $("#login-error");
    err.textContent = message || "";
    err.hidden = !message;
    $("#login-form").elements.username.focus();
  }

  function signedOut() {
    if (state.signedOut) return;
    state.signedOut = true;
    showLogin(null, "Your session has ended. Please sign in again.");
  }

  // Only what the role allows is shown. (The server refuses everything else anyway.)
  function applyRole() {
    document.body.dataset.role = state.user.role;
    $("#account-who").textContent = `Signed in as ${state.user.name} (${isAdmin() ? "full access" : "read only"})`;
    document.querySelectorAll("[data-admin]").forEach((el) => (el.hidden = !isAdmin()));
  }

  async function boot() {
    let me;
    try {
      me = await api("/auth/me");
    } catch (err) {
      return showLogin(null, `The server cannot be reached. ${err.message}`);
    }
    if (!me.authenticated) return showLogin(me);
    state.user = { name: me.username, role: me.role };
    state.signedOut = false;
    applyRole();
    init();
  }

  $("#login-form").addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const form = ev.target;
    const err = $("#login-error");
    err.hidden = true;
    const username = form.elements.username.value.trim();
    const password = form.elements.password.value;
    if (!username || !password) {
      err.textContent = "Enter the user name and the password.";
      err.hidden = false;
      return;
    }
    const button = form.querySelector("[type=submit]");
    button.disabled = true;
    try {
      await api("/auth/login", { method: "POST", body: { username, password } });
      form.elements.password.value = "";
      if (state.initialized) return location.reload(); // signing in again after the session ended
      $("#login").hidden = true;
      boot();
    } catch (e) {
      err.textContent = e.message;
      err.hidden = false;
      form.elements.password.focus();
    } finally {
      button.disabled = false;
    }
  });

  const accountModal = $("#account-modal");

  function openAccount() {
    for (const form of accountModal.querySelectorAll("form")) {
      form.reset();
      form.querySelector(".err").hidden = true;
    }
    accountModal.hidden = false;
    $("#password-form").elements.current.focus();
  }

  function closeAccount() {
    accountModal.hidden = true;
    $("#btn-account").focus();
  }

  // Both password forms: check the typing, send it, say what happened.
  function passwordForm(form, send, done) {
    form.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const err = form.querySelector(".err");
      const show = (message) => {
        err.textContent = message;
        err.hidden = false;
      };
      err.hidden = true;
      const f = form.elements;
      if (form.id === "password-form" && !f.current.value) return show("Enter your current password.");
      if (f.next.value.length < 8) return show("The new password must have at least 8 characters.");
      if (f.next.value !== f.again.value) return show("The two new passwords are different.");
      try {
        await send(f);
        form.reset();
        toast(done);
        closeAccount();
      } catch (e) {
        show(e.message);
      }
    });
  }

  passwordForm(
    $("#password-form"),
    (f) => api("/auth/password", { method: "POST", body: { current_password: f.current.value, new_password: f.next.value } }),
    "Your password was changed."
  );
  passwordForm(
    $("#viewer-form"),
    (f) => api("/users/viewer/password", { method: "PUT", body: { new_password: f.next.value } }),
    "The viewer password was set. The viewer has to sign in again."
  );

  $("#btn-account").addEventListener("click", openAccount);
  $("#account-close").addEventListener("click", closeAccount);
  accountModal.addEventListener("click", (e) => {
    if (e.target === accountModal) closeAccount();
  });
  $("#btn-logout").addEventListener("click", async () => {
    try {
      await api("/auth/logout", { method: "POST" });
    } catch (_) { /* the page is reloaded anyway */ }
    location.reload();
  });

  // ---- start-up ----------------------------------------------------------------------

  async function init() {
    let devices, settings, links;
    try {
      [state.types, devices, settings, links, state.profiles] = await Promise.all([
        api("/device-types"),
        api("/devices"),
        api("/settings"),
        api("/links"),
        api("/profiles"),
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
    initSound(settings);
    connectWs();
    state.initialized = true;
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
  btnProfiles.addEventListener("click", openProfiles);
  $("#profiles-close").addEventListener("click", closeProfiles);
  modal.addEventListener("click", (e) => {
    if (e.target === modal) closeProfiles();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key !== "Escape") return;
    if (!accountModal.hidden) return closeAccount();
    if (!modal.hidden) return closeProfiles();
    if (state.adding) setAdding(false);
    else if (state.linking) setLinking(false);
    else if (state.panelMode) closePanel();
  });

  boot();
})();
