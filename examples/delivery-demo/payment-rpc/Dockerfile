FROM node:22-alpine
WORKDIR /app
COPY server.js /app/server.js
LABEL io.aircode.sim.server.name="payment-rpc" \
      io.aircode.sim.server.version="1.0.0" \
      io.aircode.sim.protocols='[{"name":"Payment RPC","version":"1.0.0"}]'
ENV PORT=7000
USER node
EXPOSE 7000
ENTRYPOINT ["node", "/app/server.js"]
