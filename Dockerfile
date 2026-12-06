# Orbisync production image. Node 22 includes SQLite (node:sqlite), so nothing is compiled.
FROM node:22-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production

COPY --chown=root:root package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force

# Only what the server needs (see .dockerignore); files stay owned by root and read-only for the app user.
COPY --chown=root:root . .

# The app runs as the unprivileged "node" user. It may write only to /app/data (SQLite file and backups).
RUN mkdir -p /app/data && chown -R node:node /app/data
USER node

EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
