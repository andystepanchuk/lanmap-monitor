# LAN Map Monitor

Milestones 1-4: the map with your devices, the monitoring engine that pings them and
colours their icons live, links between devices, and merging of overlapping icons. The profile editor and history views follow.

## Run (Windows)

```
python -m venv .venv
.venv\Scripts\activate
pip install -r requirements.txt
python -m lanmap
```

Open http://127.0.0.1:8000 in a browser. Data is stored in `lanmap.db` next to this README.
No administrator rights are needed on Windows (pings use the Windows IP Helper API, IPv4 only).

Environment variables: `LANMAP_HOST` (default `127.0.0.1`), `LANMAP_PORT` (default `8000`),
`LANMAP_DB` (database file), `LANMAP_RAW_DAYS` (days of raw check results to keep, default `7`),
`LANMAP_MONITOR=0` (run the map without pinging).

## Using the map

The controls and statistics are in the panel on the left: search, the action buttons, the map type
(satellite or streets) and the status counts. The arrow at its top folds it into a narrow strip
that still shows the status counts; the choice is remembered.

1. Type a place or `lat, lng` in the search box to move the map to your site.
2. **Add device**, click the map, fill in name, IP address and type, then **Add device** again to save.
3. Click a device to see its status and details, edit or delete it.
4. **Add link**, then click the first device and the second one. Stay in link mode to draw more
   links; press Esc to leave it. Click a line to give it a label, make it dashed, set its
   thickness (1-12 px), or delete it.
5. **Move devices** switches dragging on; switch it off when done. Links follow their devices.
6. The status counts (down, degraded, up, not checked) are buttons: click one to fly to the next
   device in that group. "Not checked" also counts devices that are not monitored.

Device names are always shown under the icons. The icons are 50% transparent so the map stays
visible; they become solid when you point at them or select them. To change this, edit
`--dev-opacity` at the top of `lanmap/static/style.css`.

## Merged icons

When two or more device icons cover each other by more than 10% (their centres are closer than
about 32 px on the screen), they are shown as one icon while you are zoomed out. The merged icon
shows the access point image, a ring with one coloured segment per device (each keeps its own
status colour), and the names joined with "+". Click it to zoom in; if the devices still overlap
at the highest zoom, the click lists them instead, and you can open each one from the list.
While **Add link** or **Move devices** is on, every device is shown on its own so you can reach it.
Links between devices inside the same merged icon are hidden; other links end at the merged icon.

## Links

A link has no checks of its own. Its colour is the worse state of the two devices it connects:
red if either is down, otherwise the worst degraded level, grey if a device is not checked yet or
not monitored, green if both are up. There is one link per pair of devices.

## How monitoring works

Every device is checked with the default survey profile: **3 pings every 10 s**, 1 second timeout.

| State | Meaning | Ring colour |
|---|---|---|
| Up | replies arrive, packet loss 10% or less | green |
| Degraded 1 / 2 / 3 | packet loss above 10% / 30% / 50% over the last 30 pings | yellow / orange / dark orange |
| Down | 3 failed checks in a row (a check fails when no ping is answered) | red |
| Not checked yet | no result yet (also after a restart, until the first check) | grey |
| Not monitored | "Include in monitoring" is switched off | light grey |

A device that is down is back up after 2 successful checks in a row. A new device that never
answers stays grey until it is declared down, about 30 seconds after it was added.

The engine writes every check to `check_results` (kept 7 days) and every state change to
`state_events` (kept 1 year). Both live in `lanmap.db`.

Until the profile editor exists, change the default profile with a short script, for example:

```
python -c "import sqlite3; c=sqlite3.connect('lanmap.db'); c.execute('UPDATE survey_profiles SET interval_s=5 WHERE is_default=1'); c.commit()"
```

Columns: `interval_s`, `timeout_ms`, `pings_per_check`, `min_replies_for_ok`, `fail_threshold`,
`recover_threshold`, `window_pings`, `degraded_loss_1/2/3`, `slow_rtt_ms` (optional: marks a device
degraded when its average reply time is above this). Changes apply within a second.
A device can also be checked with a TCP connect instead of ping: set `method='tcp'` and `tcp_port`.

## Linux and containers

On Linux the pings are sent with `icmplib`. It tries without root first, then with root.
In a container give it the `NET_RAW` capability (`--cap-add NET_RAW`), or allow your group in
`net.ipv4.ping_group_range`. If pinging is not possible, a red banner appears on the map.

## Tests

```
pip install -r requirements-dev.txt
python -m pytest
```

## Layout

```
lanmap/main.py      API, WebSocket (/ws) and static files
lanmap/monitor.py   scheduler, state tracking, storage of results, live updates
lanmap/state.py     the up / degraded / down rules (no I/O, easy to test)
lanmap/pinger.py    Windows ICMP, icmplib ICMP, TCP check
lanmap/db.py        SQLite schema
lanmap/static/      index.html, app.js, style.css (Leaflet map)
tests/              API, state and engine tests
```
