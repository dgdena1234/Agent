FROM node:24.22.1-bookworm-slim

ENV OPENCLAW_NO_AUTO_UPDATE=1 \
    DO_NOT_TRACK=1 \
    HOME=/tmp/home

RUN npm install --global --no-audit --no-fund openclaw@2026.12.7

WORKDIR /opt/openclaw-poc
COPY --chown=node:node fixtures ./fixtures
COPY --chown=node:node mock ./mock
COPY --chown=node:node scripts ./scripts

USER node
ENTRYPOINT ["node", "scripts/run-poc.mjs"]
