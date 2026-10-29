FROM node:22-alpine
RUN addgroup -g 10001 airproxy && adduser -D -u 10001 -G airproxy airproxy \
    && mkdir -p /spool && chown 10001:10001 /spool
COPY dist/air-proxy.mjs /app/air-proxy.mjs
WORKDIR /app
ENV NODE_ENV=production
LABEL io.aircode.sim.role=proxy
USER 10001
ENTRYPOINT ["node", "/app/air-proxy.mjs"]
