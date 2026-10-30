FROM node:22-alpine
WORKDIR /app
# dist/server.mjs bundles the `ws` dependency (see build.sh).
COPY dist/server.mjs /app/server.mjs
LABEL io.aircode.sim.server.name="tracker-gw" \
      io.aircode.sim.server.version="1.0.0" \
      io.aircode.sim.protocols='[{"name":"Delivery Tracker","version":"1.0.0"}]'
ENV PORT=9000
USER node
EXPOSE 9000
ENTRYPOINT ["node", "/app/server.mjs"]
