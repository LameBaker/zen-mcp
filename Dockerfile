# Образ: один бандл dist/node.mjs, без node_modules в рантайме.
FROM node:24-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY src ./src
RUN npm run build:node

FROM node:24-slim
RUN mkdir /data && chown node:node /data
USER node
WORKDIR /app
COPY --from=build /app/dist/node.mjs ./
ENV NODE_ENV=production
EXPOSE 8790 8791
# node:sqlite в Node 24 ещё экспериментальный и предупреждает об этом на старте.
CMD ["node", "--disable-warning=ExperimentalWarning", "node.mjs"]
