FROM node:22-alpine
ARG SERVER_NAME=""
ARG SERVER_VERSION=""
WORKDIR /app
COPY dist/ /app/
ENV PORT=3000
USER node
EXPOSE 3000
ENTRYPOINT ["node", "/app/server.mjs"]
