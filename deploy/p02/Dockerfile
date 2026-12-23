FROM docker.io/library/node:24.11.1-bookworm-slim@sha256:44b49d6e2d23f6754fb084ef9d34ff14590343ad1ee168f8acf8f7bc9fccde2f AS build
WORKDIR /opt/ares
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY apps/api apps/api
COPY apps/connector apps/connector
COPY apps/p02 apps/p02
COPY packages packages
RUN npm run build

FROM docker.io/library/node:24.11.1-bookworm-slim@sha256:44b49d6e2d23f6754fb084ef9d34ff14590343ad1ee168f8acf8f7bc9fccde2f AS production-deps
WORKDIR /opt/ares
COPY package.json package-lock.json ./
RUN NODE_DISABLE_COMPILE_CACHE=1 npm ci --omit=dev --ignore-scripts --no-audit --no-fund

FROM docker.io/library/node:24.11.1-bookworm-slim@sha256:44b49d6e2d23f6754fb084ef9d34ff14590343ad1ee168f8acf8f7bc9fccde2f AS runtime
WORKDIR /opt/ares
COPY package.json package-lock.json ./
COPY --from=production-deps /opt/ares/node_modules ./node_modules
USER 1000:1000

FROM runtime AS receiver
COPY --chmod=0644 LICENSE THIRD_PARTY.md ./
COPY --from=build /opt/ares/dist/apps/connector/boundary.js ./dist/apps/connector/
COPY --from=build /opt/ares/dist/apps/api/connector.js ./dist/apps/api/
COPY --from=build /opt/ares/dist/apps/p02/receiver.js /opt/ares/dist/apps/p02/config.js /opt/ares/dist/apps/p02/migrate.js ./dist/apps/p02/
COPY --from=build /opt/ares/dist/packages ./dist/packages
COPY --chmod=0644 packages/core/001-manual.sql packages/core/002-connector.sql packages/core/020-core-membership-revocation.sql packages/core/021-core-identity-bindings.sql packages/core/022-core-hosted-sessions.sql packages/core/023-observation-provenance.sql ./packages/core/
# The source context may also make parent directories owner-only.
USER 0:0
RUN chmod 0755 /opt/ares/packages /opt/ares/packages/core
USER 1000:1000
ENTRYPOINT ["node","dist/apps/p02/receiver.js"]
CMD ["/run/ares"]

FROM runtime AS connector
COPY --from=build /opt/ares/dist/apps/p02/connector.js /opt/ares/dist/apps/p02/config.js ./dist/apps/p02/
COPY --from=build /opt/ares/dist/apps/connector/local.js /opt/ares/dist/apps/connector/boundary.js ./dist/apps/connector/
COPY --from=build /opt/ares/dist/packages/contracts/v1.js ./dist/packages/contracts/
ENTRYPOINT ["node","dist/apps/p02/connector.js"]
CMD ["/run/ares"]
