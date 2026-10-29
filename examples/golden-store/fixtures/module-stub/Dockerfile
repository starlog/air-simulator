FROM node:22-alpine
# Image labels (io.aircode.sim.server.name / .version / .protocols) are applied by build.sh with
# --label so that they can be omitted entirely (aircode/store-api:nolabel).
ARG SERVER_NAME=""
ARG SERVER_VERSION=""
ARG PROTOCOLS_LABEL=""
ARG SNAPSHOT_FILE="online-store-api@1.1.0.json"
ARG EXTRA_SNAPSHOT_FILE=""
ARG EXTRA_SELECTORS=""
ARG FIXTURE_MODE=""
# air-meta/v1 document served at /.well-known/air-meta (empty = feature off).
ARG META_JSON=""
WORKDIR /app
COPY dist/ /app/
ENV SNAPSHOT_FILE=$SNAPSHOT_FILE \
    EXTRA_SNAPSHOT_FILE=$EXTRA_SNAPSHOT_FILE \
    EXTRA_SELECTORS=$EXTRA_SELECTORS \
    FIXTURE_MODE=$FIXTURE_MODE \
    META_JSON=$META_JSON \
    PORT=8080
USER node
EXPOSE 8080
ENTRYPOINT ["node", "/app/server.mjs"]
