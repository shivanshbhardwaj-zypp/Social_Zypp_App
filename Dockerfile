FROM node:24-slim
# Prisma's engine needs openssl; the slim image has no CA certificates for outgoing https
RUN apt-get update && apt-get install -y --no-install-recommends openssl ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install -g pnpm@12
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY prisma ./prisma
RUN pnpm install --frozen-lockfile && pnpm exec prisma generate
COPY tsconfig.json ./
COPY src ./src
# run node directly (not through pnpm) so stop signals reach the app
CMD ["node", "--import", "tsx", "--env-file=.env", "src/api.ts"]
