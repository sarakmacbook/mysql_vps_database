# Pinned to the Alpine 3.20 series on purpose: the floating `node:22-alpine`
# tag silently moves to newer Alpine/musl baselines whose images need newer
# Docker/containerd/runc than Ubuntu 16.04-era hosts (Docker 20.10 from
# Docker's frozen xenial repo, kernel 4.x) provide, which shows up as the
# container dying before Node starts ("Restarting (255)"). Alpine 3.20's
# older syscall baseline still runs there. Bump this deliberately, with a
# smoke test on an old Docker host, rather than by following the float.
FROM node:22-alpine3.20

RUN apk add --no-cache docker-cli
WORKDIR /app
COPY package.json server.js webauthn.js backups.js ./
COPY public ./public
ENV NODE_ENV=production PORT=3000
EXPOSE 3000
# node:22-alpine has no curl/wget, so probe the health endpoint with node itself.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Override the upstream image's shell-based docker-entrypoint.sh. Starting Node
# directly avoids runtime exec failures on older Docker hosts.
ENTRYPOINT ["node"]
CMD ["server.js"]
