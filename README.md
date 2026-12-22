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

Before the first sign-in set the passwords, once for each user: `python -m lanmap set-password admin` and
`python -m lanmap set-password viewer` (see **Login**). Then open http://127.0.0.1:8000 in a browser. Data is stored in `lanmap.db` next to this README.
No administrator rights are needed on Windows (pings use the Windows IP Helper API, IPv4 only).

Environment variables: `LANMAP_HOST` (default `127.0.0.1`), `LANMAP_PORT` (default `8000`),
`LANMAP_DB` (database file), `LANMAP_RAW_DAYS` (days of raw check results to keep, default `7`),
`LANMAP_MONITOR=0` (run the map without pinging).

## Login

The page asks for a user name and a password. There are two users:

| User | May |
|---|---|
| `admin` | everything: add, move, edit and delete devices and links, change the ping presets and the passwords |
| `viewer` | look: the map, status, history chart, sounds. No adding, moving, editing or deleting, no Ping settings |

Both users have their own map position, map type and sound settings. The viewer sees the buttons
for changes only if they exist: they are hidden, and the server refuses every change from the
viewer anyway.

**Set the first passwords.** No password is built in, so before the first sign-in run, on the
server, once for each user (it asks for the password; at least 8 characters):

```
python -m lanmap set-password admin
python -m lanmap set-password viewer
```

(With Docker: `docker compose exec lanmap python -m lanmap set-password admin`. As a service:
`sudo -u appuser env LANMAP_DB=/opt/lanmap-monitor/data/lanmap.db /opt/lanmap-monitor/.venv/bin/python -m lanmap set-password admin`.)
The same command sets a forgotten password, and it signs that user out everywhere. Instead, the
variables `LANMAP_ADMIN_PASSWORD` and `LANMAP_VIEWER_PASSWORD` create a user at start-up if it does not
exist yet (they never replace a password). The viewer is optional: if you never set its password,
nobody can sign in as viewer.

Signed in, the **Account** section of the left panel changes your own password. The admin can
also set the viewer's password there. Note for a database from an older version: it works as it is,
and the saved map position and settings are the starting point of both users.

- **Sessions:** a sign-in lasts 30 days (`LANMAP_SESSION_DAYS`) and ends at once on **Sign out**,
  after a password change, or after `set-password` for that user. Only a hash of the session
  number is stored in the database.
- **Wrong passwords:** after 5 wrong passwords for a user from the same computer, signing in is
  blocked for 5 minutes.
- **Passwords are stored** as scrypt hashes, never as text.
- **HTTPS:** the program speaks plain HTTP, so on a network where others might listen in, a
  password could be read. Then put a reverse proxy with HTTPS (for example Caddy or nginx) in front
  of it. The proxy must pass the `Host` header unchanged. The session cookie then gets the
  `Secure` flag by itself.
- **Not covered:** one admin and one viewer is all there is: no more users, no per-device rights.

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

Device names are always shown under the icons, in the colour of the device state: green (up),
yellow and orange (degraded levels 1 and 2), red (degraded level 3 and down). The icons are 50% transparent so the map stays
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

## Sound alerts

The page can play a sound when a device changes to another state. Switch it on in the **Sound**
section of the left panel (browsers only allow sound after you have clicked on the page once; if
it is blocked, the panel tells you). There is a volume slider, and every state has a check box to
switch its sound off and a play button to hear it.

The sounds are files in the `sounds` folder (set another folder with `LANMAP_SOUNDS`), one per
state, named after the state: `down`, `degraded3`, `degraded2`, `degraded1`, `up`, with the
extension `.mp3`, `.ogg`, `.m4a`, `.aac` or `.wav`. A state without a file gets a simple default
sound the next time the program starts; your own files are never replaced. The page notices new or
changed files within about 30 seconds. In a container, mount this folder as a volume.

A sound plays when a device changes into the state, except the first result after the program or
the page has started and a device that is simply up. When several devices change at about the same
time (for example after a restart), only the most serious sound is played once. The sound comes
from the browser that has the page open, not from the server.

## History chart

The panel of a device (click a device) shows a small chart of the last 24 hours below its details.
The blue line is the response time (the average of the pings in each 10 minute period; the scale on
the left adapts to the slowest period), shaded bands mark the periods that were degraded (yellow,
orange) or down (red), and gaps in the line mean that no reply came back. Point at the chart to read
a period. Below it are the last state changes with their times. The chart refreshes every 30 seconds
while the panel is open. Raw results are kept for 7 days (`LANMAP_RAW_DAYS`).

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

## Ping settings (presets)

**Ping settings...** in the left panel opens the preset editor. A preset holds:

- **Check:** ping or TCP connect (with a port), the interval, the pings per check, and the timeout per ping.
- **Up and down:** replies needed for an OK check, failed checks in a row until a device is down,
  and OK checks in a row until it is up again.
- **Degraded:** how many pings the packet loss is measured over, the loss limits for levels 1-3,
  and an optional slow reply limit in ms.

The editor shows how long it takes until a device is declared down, and refuses values that
contradict each other, for example a check that is longer than its interval.

Starter presets are added once: Default, Fast, Slow link, Unstable Wi-Fi and TCP service. Deleting
them is final, and one of the presets is always the default. Every device follows the default
preset unless you choose another one in its edit form ("Ping preset"). Deleting a preset moves
its devices back to the default. Changes apply within a second; changing the method or port of a
preset restarts the state of its devices.

## Ubuntu 24.04

The Python packages are the ones in `requirements.txt`. Ubuntu 24.04 has Python 3.12, which does
not allow `pip install` into the system Python, so use a virtual environment.

**Directly on an Ubuntu 24.04 computer**

```
sudo apt install python3 python3-venv
python3 -m venv .venv
.venv/bin/pip install -r requirements.txt
.venv/bin/python -m lanmap
```

No root rights are needed: Ubuntu normally lets every user send pings. If the red "Pinging is not
working" banner appears, allow it with `sudo sysctl -w net.ipv4.ping_group_range="0 2147483647"`.
(The program listens on port 8000 when you start it like this; set `LANMAP_PORT=8048` to change it.)

**In a container (Docker), running as the user appuser**

```
sudo install -d -o appuser -g appuser data
printf 'LANMAP_UID=%s\nLANMAP_GID=%s\n' "$(id -u appuser)" "$(id -g appuser)" > .env
docker compose up -d --build
docker compose exec lanmap python -m lanmap set-password admin
docker compose exec lanmap python -m lanmap set-password viewer   # optional
```

Then open http://127.0.0.1:8048 and sign in. The first line makes the folder `data` (the database `lanmap.db` and
the `sounds/` folder) belong to appuser. The second writes appuser's user and group number into the
file `.env`, so the program in the container runs as appuser and not as root. Run the last line as a
user who may use Docker; the container itself gets no extra rights. (If appuser should run it
himself: `sudo usermod -aG docker appuser`, then log in again.)

- **Port:** 8048, on this computer only (`127.0.0.1`). To use another port, change `LANMAP_PORT` in
  `.env`. The program has no login, so open it to the network (`"8048:8048"` in the `ports` line of
  `docker-compose.yml`) only in a network you trust.
- **Pinging:** the compose file sets `net.ipv4.ping_group_range`, so a normal user can ping. The pings
  leave the container through the host, so every device the host can reach is reachable.
- **Update:** put the new files in place and run `docker compose up -d --build`. The data stays.
- **Look at it:** `docker compose logs -f` shows the log, and `docker ps` shows "healthy" when the
  program answers.
- **Move from Windows:** stop the program there and copy `lanmap.db` into `data/` (`sudo chown
  appuser:appuser data/lanmap.db`). Copy your own sound files into `data/sounds/`.

**Without Docker, as a service of the user appuser**

```
sudo install -d -o appuser -g appuser /opt/lanmap-monitor
sudo cp -r . /opt/lanmap-monitor/ && sudo chown -R appuser:appuser /opt/lanmap-monitor
sudo -u appuser -H bash -c 'cd /opt/lanmap-monitor && python3 -m venv .venv && .venv/bin/pip install -r requirements.txt && mkdir -p data'
sudo cp deploy/lanmap.service /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now lanmap
sudo -u appuser env LANMAP_DB=/opt/lanmap-monitor/data/lanmap.db /opt/lanmap-monitor/.venv/bin/python -m lanmap set-password admin
```

Then open http://127.0.0.1:8048 and sign in. `deploy/lanmap.service` runs the program as appuser, listens on
`127.0.0.1:8048` only, and keeps the database and sounds in `/opt/lanmap-monitor/data`, the same
layout as the container. Look at the log with `journalctl -u lanmap -f`.

On Linux, pings are sent with `icmplib`. It tries without root first, then with root. If pinging
is not possible, a red banner appears on the map.

## Tests

```
pip install -r requirements-dev.txt
python -m pytest
```

## Layout

```
Dockerfile          Ubuntu 24.04 image
docker-compose.yml  how the container is started (user, port 8048, data folder, ping permission)
.env.example        the settings for docker-compose.yml (user numbers of appuser, port)
deploy/lanmap.service  systemd service for the user appuser (without Docker)
lanmap/main.py      API, WebSocket (/ws), who may do what, static files
lanmap/auth.py      passwords, sessions, the login throttle
lanmap/monitor.py   scheduler, state tracking, storage of results, live updates
lanmap/state.py     the up / degraded / down rules (no I/O, easy to test)
lanmap/pinger.py    Windows ICMP, icmplib ICMP, TCP check
lanmap/sounds.py    sound files and the default sounds
lanmap/db.py        SQLite schema
sounds/             sound files, one per state (see README.txt inside)
lanmap/static/      index.html, app.js, style.css (Leaflet map)
tests/              API, state and engine tests
```
