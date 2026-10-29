FROM node:22-alpine
# Image labels (io.aircode.sim.server.name / .version) are applied by build.sh with --label.
ARG SERVER_NAME=""
ARG SERVER_VERSION=""
WORKDIR /app
COPY dist/ /app/
ENV SNAPSHOT_FILE=fleet-dispatch-realtime-api@1.0.0.json \
    PORT=9000
USER node
EXPOSE 9000
ENTRYPOINT ["node", "/app/server.mjs"]
