FROM node:26-alpine AS build
WORKDIR /app
RUN apk add --no-cache python3 make g++
COPY package.json package-lock.json .npmrc ./
COPY patches ./patches
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

FROM node:26-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
USER node
EXPOSE 3000 8081
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
  CMD sh -c "wget -qO- http://127.0.0.1:3000/healthz >/dev/null 2>&1 || wget -qO- http://127.0.0.1:8081/health >/dev/null 2>&1 || exit 1"
CMD ["node", "dist/index.js"]
