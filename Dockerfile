# One image recipe for every service: docker build --build-arg SERVICE=api|sync|worker .
# Runs TypeScript directly with tsx (no build step to explain or break); fine at this scale.
FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY apps/api/package.json apps/api/
COPY apps/sync/package.json apps/sync/
COPY apps/worker/package.json apps/worker/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
# tsx is a devDependency, so install everything; the image is private to the host.
RUN npm ci --include=dev
COPY . .
ARG SERVICE
ENV SERVICE=${SERVICE}
USER node
CMD ["sh", "-c", "exec node --import tsx apps/${SERVICE}/src/main.ts"]
