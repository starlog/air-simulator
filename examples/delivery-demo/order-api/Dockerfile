FROM node:22-alpine
WORKDIR /app
COPY server.js /app/server.js
LABEL io.aircode.sim.server.name="order-api" \
      io.aircode.sim.server.version="1.0.0" \
      io.aircode.sim.protocols='[{"name":"Order API","version":"1.0.0"}]'
ENV PORT=8080
USER node
EXPOSE 8080
ENTRYPOINT ["node", "/app/server.js"]
