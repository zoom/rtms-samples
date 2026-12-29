FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY rtms_mcp_client/zoom-rtms-mcp-client/mcp_client/package*.json ./
RUN npm ci
COPY rtms_mcp_client/zoom-rtms-mcp-client/mcp_client/tsconfig.json ./
COPY rtms_mcp_client/zoom-rtms-mcp-client/mcp_client/src ./src
RUN npm test && npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=build --chown=node:node /app/package*.json ./
COPY --from=build --chown=node:node /app/node_modules ./node_modules
COPY --from=build --chown=node:node /app/dist ./dist
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD node -e "const net=require('net');const s=net.connect(Number(process.env.PORT||3000),'127.0.0.1',()=>{s.end();process.exit(0);});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),2000);"
CMD ["node", "dist/index.js"]
