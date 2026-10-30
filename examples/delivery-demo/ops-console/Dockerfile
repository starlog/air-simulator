FROM node:22-alpine
WORKDIR /app
COPY server.js /app/server.js
LABEL io.aircode.sim.server.name="ops-console" \
      io.aircode.sim.server.version="1.0.0"
ENV PORT=3000
USER node
EXPOSE 3000
ENTRYPOINT ["node", "/app/server.js"]
