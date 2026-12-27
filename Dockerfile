FROM oven/bun:1.4.5-alpine AS packages
WORKDIR /app
COPY package.json bun.lock ./
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4.5-alpine AS console
WORKDIR /app
COPY src src
COPY console console
RUN cd console && bun install --frozen-lockfile && bun run build

FROM oven/bun:1.4.5-alpine AS base
WORKDIR /app
ENV NODE_ENV=production
COPY package.json LICENSE ./
COPY --from=packages /app/node_modules node_modules
COPY src src

# Several services share one PostgreSQL database: docker build --target server .
FROM base AS server
ARG CONNECT_BUILD_SHA=unknown
ENV CONNECT_BUILD_SHA=${CONNECT_BUILD_SHA}
LABEL org.opencontainers.image.revision=${CONNECT_BUILD_SHA}
USER bun
EXPOSE 3000
HEALTHCHECK CMD wget -q -O /dev/null "http://127.0.0.1:${PORT:-3000}/ready"
CMD ["bun", "src/server/index.ts"]

# One owner and a local database. This is the default.
FROM base
ENV HIAI_CONNECT_HOME=/data
COPY --from=console /app/dist dist
RUN mkdir /data && chown bun:bun /data && ln -s /app/src/app/cli.ts /usr/local/bin/hiai-connect
USER bun
VOLUME /data
EXPOSE 4310
HEALTHCHECK CMD wget -q -O /dev/null http://127.0.0.1:4310/health
ENTRYPOINT ["hiai-connect"]
CMD ["serve", "--host", "0.0.0.0"]
