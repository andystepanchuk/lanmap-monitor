# LAN Map Monitor on Ubuntu 24.04 (Python 3.12). The Python packages come from requirements.txt.
FROM ubuntu:24.04

ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1

# Ubuntu 24.04 does not allow "pip install" into the system Python, so the app gets its own venv.
RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-venv ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && python3 -m venv /opt/venv
ENV PATH="/opt/venv/bin:$PATH"

WORKDIR /app
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

COPY lanmap ./lanmap

# The database and the sounds folder live in /data: mount a volume or a folder there.
ENV LANMAP_HOST=0.0.0.0 \
    LANMAP_PORT=8048 \
    LANMAP_DB=/data/lanmap.db \
    LANMAP_SOUNDS=/data/sounds
VOLUME /data
EXPOSE 8048

# The program does not run as root. docker-compose.yml starts it as appuser (user: ...); without
# it, "ubuntu" (id 1000, the user of the Ubuntu image) is used. Pinging works through ICMP sockets
# (see net.ipv4.ping_group_range in docker-compose.yml).
USER ubuntu

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s CMD python -c "import os, urllib.request as u; u.urlopen('http://127.0.0.1:%s/api/auth/me' % os.environ.get('LANMAP_PORT', '8048'), timeout=3)"

CMD ["python", "-m", "lanmap"]
