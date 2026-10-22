# Built from the repository root so the workspace lockfile applies:
#   docker build -f code/team-messenger-respond-io/Dockerfile .
FROM node:24-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY code/team-messenger-respond-io/package.json code/team-messenger-respond-io/
RUN npm ci --ignore-scripts --workspace @cirqle/team-messenger-respond-io
COPY code/team-messenger-respond-io/tsconfig.json code/team-messenger-respond-io/
COPY code/team-messenger-respond-io/src code/team-messenger-respond-io/src
RUN npm run build --workspace @cirqle/team-messenger-respond-io \
 && npm prune --omit=dev --ignore-scripts --workspace @cirqle/team-messenger-respond-io

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /repo/node_modules node_modules
COPY --from=build /repo/code/team-messenger-respond-io/package.json ./
COPY --from=build /repo/code/team-messenger-respond-io/dist dist
USER node
CMD ["node", "dist/main.js"]
