FROM oven/bun:1.4.5-alpine AS console
WORKDIR /app
COPY src src
COPY console console
RUN cd console && bun install --frozen-lockfile && bun run build

FROM oven/bun:1.4.5-alpine
WORKDIR /app
ENV NODE_ENV=production HIAI_CONNECT_HOME=/data
COPY package.json LICENSE ./
COPY src src
COPY --from=console /app/dist dist
RUN mkdir /data && chown bun:bun /data && ln -s /app/src/app/cli.ts /usr/local/bin/hiai-connect
USER bun
VOLUME /data
EXPOSE 4310
HEALTHCHECK CMD bun -e "process.exit((await fetch('http://127.0.0.1:4310/health')).ok ? 0 : 1)"
ENTRYPOINT ["hiai-connect"]
CMD ["serve", "--host", "0.0.0.0"]
