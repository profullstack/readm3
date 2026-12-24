# readm3.com — Markdown editor, public site, and document API.
FROM oven/bun:1.4 AS base
WORKDIR /app

FROM base AS deps
COPY package.json bun.lock* ./
RUN bun install --frozen-lockfile

FROM base AS builder
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# The build imports src/markdown.ts directly, so there is nothing to compile
# first: whatever the reader renders today is what the page shows.
RUN bun run site:build

FROM base AS runner
ENV NODE_ENV=production
ENV PORT=3000
ENV READM3_DB=/data/readm3.sqlite
ENV READM3_URL=https://readm3.com
COPY --from=builder --chown=bun:bun /app/site/dist ./site/dist
COPY --from=builder --chown=bun:bun /app/site/server.ts ./site/server.ts
COPY --from=builder --chown=bun:bun /app/server ./server
# package.json only for the version in the CoinPay User-Agent (server/coinpay-ua.ts).
COPY --from=builder --chown=bun:bun /app/package.json ./package.json
# Only the src modules the server imports at runtime: sync-api needs sync-schema, and
# pastes needs code.ts (language detection; its one dependency, highlight.js, is in node_modules),
# and billing needs diff.ts (the AI summary is asked about the changed lines). World-readable
# pages (server/public-files.ts) render Markdown with markdown.ts and site/html.ts.
COPY --from=builder --chown=bun:bun /app/src/sync-schema.ts /app/src/flavors.ts /app/src/emoji.ts /app/src/code.ts /app/src/csv.ts /app/src/zip.ts /app/src/xlsx.ts /app/src/diff.ts /app/src/sensitive.ts /app/src/sync-crypto.ts /app/src/blob-store.ts /app/src/markdown.ts /app/src/safe-next.ts /app/src/pretty.ts ./src/
COPY --from=builder --chown=bun:bun /app/site/html.ts ./site/html.ts
COPY --from=deps --chown=bun:bun /app/node_modules ./node_modules
RUN mkdir -p /data && chown bun:bun /data

USER bun
EXPOSE 3000
CMD ["bun", "site/server.ts"]
