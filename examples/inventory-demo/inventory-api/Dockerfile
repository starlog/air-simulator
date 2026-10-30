FROM node:22-alpine
WORKDIR /app
COPY server.js /app/server.js
# AIR Simulator reads the implemented protocol version (S) from these labels.
LABEL io.aircode.sim.server.name="inventory-api" \
      io.aircode.sim.server.version="1.0.0" \
      io.aircode.sim.protocols='[{"name":"Inventory API","version":"1.0.0"}]'
ENV PORT=8080
USER node
EXPOSE 8080
ENTRYPOINT ["node", "/app/server.js"]
