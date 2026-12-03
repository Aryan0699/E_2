# syntax=docker/dockerfile:1.7
# web: the built UI served by nginx, with /api and /api/ws proxied to core (same origin, no CORS).
# Build context: the repo root. Chain settings are build-time (Vite) and set in docker-compose.yml.

ARG NODE_VERSION=24.14.1

FROM node:${NODE_VERSION}-alpine AS build
ARG VITE_CHAIN_IDS=11155111
ARG VITE_RPC_URL_11155111=https://ethereum-sepolia-rpc.publicnode.com
ARG VITE_CHAIN_NAME_11155111="Ethereum Sepolia"
ENV VITE_API_URL=/api VITE_CHAIN_IDS=${VITE_CHAIN_IDS} VITE_RPC_URL_11155111=${VITE_RPC_URL_11155111} \
    VITE_CHAIN_NAME_11155111=${VITE_CHAIN_NAME_11155111} npm_config_fund=false npm_config_audit=false
WORKDIR /web
COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci
COPY frontend ./
RUN npx vite build

FROM nginx:1.29-alpine AS web
COPY docker/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /web/dist /usr/share/nginx/html
EXPOSE 8080
HEALTHCHECK --interval=10s --timeout=3s --retries=6 CMD wget -qO- http://127.0.0.1:8080/ >/dev/null || exit 1
