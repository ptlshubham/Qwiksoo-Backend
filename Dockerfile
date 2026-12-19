# One image for the API, the socket server and the worker; docker-compose.yml picks the command.
FROM node:22-bookworm-slim
WORKDIR /app

# Prisma needs openssl. The worker needs pg_dump, as new as the postgres image in docker-compose.yml
ADD https://www.postgresql.org/media/keys/ACCC4CF8.asc /etc/apt/keyrings/pgdg.asc
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates \
  && chmod 644 /etc/apt/keyrings/pgdg.asc \
  && echo "deb [signed-by=/etc/apt/keyrings/pgdg.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
  && apt-get update && apt-get install -y --no-install-recommends postgresql-client-18 \
  && rm -rf /var/lib/apt/lists/*

# Before the code, so a code change doesn't install everything again
COPY package.json package-lock.json ./
COPY prisma ./prisma
RUN npm ci --include=dev --no-audit --no-fund

COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build

RUN mkdir -p /data/uploads /data/backups && chown node:node /data/uploads /data/backups
ENV NODE_ENV=production
USER node
CMD ["node", "--enable-source-maps", "dist/server.js"]
