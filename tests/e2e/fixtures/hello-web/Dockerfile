# Real deployments use the default base. Tests in sandboxes without Docker Hub
# pass --build-arg BASE_IMAGE=lodestar/node-base:22 (a locally built image).
ARG BASE_IMAGE=node:22-alpine
FROM ${BASE_IMAGE}
ARG APP_VERSION=dev
ENV APP_VERSION=${APP_VERSION}
WORKDIR /app
COPY server.js .
USER node
EXPOSE 3000
CMD ["node", "server.js"]
