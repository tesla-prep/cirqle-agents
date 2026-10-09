# Built from the repository root so the workspace lockfile applies:
#   docker build -f code/team-messenger-relay-bot/Dockerfile .
FROM node:24-alpine AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY code/team-messenger-relay-bot/package.json code/team-messenger-relay-bot/
RUN npm ci --ignore-scripts --workspace @cirqle/team-messenger-relay-bot
COPY code/team-messenger-relay-bot/tsconfig.json code/team-messenger-relay-bot/
COPY code/team-messenger-relay-bot/src code/team-messenger-relay-bot/src
RUN npm run build --workspace @cirqle/team-messenger-relay-bot \
 && npm prune --omit=dev --ignore-scripts --workspace @cirqle/team-messenger-relay-bot

FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY --from=build /repo/node_modules node_modules
COPY --from=build /repo/code/team-messenger-relay-bot/package.json ./
COPY --from=build /repo/code/team-messenger-relay-bot/dist dist
COPY code/team-messenger-relay-bot/assets assets
USER node
CMD ["node", "dist/main.js"]
