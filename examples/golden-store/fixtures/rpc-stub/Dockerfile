FROM node:22-alpine
# Image labels (io.aircode.sim.server.name / .version) are applied by build.sh with --label.
ARG SERVER_NAME=""
ARG SERVER_VERSION=""
WORKDIR /app
COPY dist/ /app/
ENV SNAPSHOT_FILE=wallet-ledger-rpc@1.1.0.json \
    PORT=7000
USER node
EXPOSE 7000
ENTRYPOINT ["node", "/app/server.mjs"]
