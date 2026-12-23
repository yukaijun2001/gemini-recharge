FROM node:20-bookworm-slim

ENV DEBIAN_FRONTEND=noninteractive \
    NOVNC_PORT=6080 \
    NOVNC_ROOT=/usr/share/novnc \
    NOVNC_STATE_ROOT=/run/novnc \
    NOVNC_PROFILE_ROOT=/tmp/novnc-profiles \
    TZ=Asia/Shanghai

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
      ca-certificates \
      chromium \
      fonts-dejavu-core \
      fonts-noto-cjk \
      novnc \
      openbox \
      websockify \
      xdotool \
      x11vnc \
      xauth \
      xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir -p /app /run/novnc /tmp/novnc-profiles \
    && printf '{"name":"novnc","version":"1.3.0"}\n' > /usr/share/novnc/package.json

COPY controller.mjs /app/controller.mjs

WORKDIR /app
EXPOSE 6080

HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=5 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.NOVNC_PORT||6080)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "/app/controller.mjs"]
