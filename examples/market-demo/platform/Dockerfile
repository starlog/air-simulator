FROM node:22-alpine
ARG SERVICE
ARG SERVICE_PORT
WORKDIR /app
# dist/server.mjs bundles the `ws` dependency (see ../build.sh).
COPY dist/server.mjs /app/server.mjs
ENV SERVICE=$SERVICE PORT=$SERVICE_PORT
USER node
EXPOSE $SERVICE_PORT
ENTRYPOINT ["node", "/app/server.mjs"]
