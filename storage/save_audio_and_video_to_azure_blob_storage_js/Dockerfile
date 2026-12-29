# rtms-sample
FROM node:20-bookworm-slim AS dependencies
ENV NODE_ENV=production
WORKDIR /workspace/rtms-samples
COPY library/javascript /workspace/rtms-samples/library/javascript
COPY library/javascript /workspace/library/javascript
COPY storage/save_audio_and_video_to_azure_blob_storage_js /workspace/rtms-samples/storage/save_audio_and_video_to_azure_blob_storage_js
WORKDIR /workspace/rtms-samples/storage/save_audio_and_video_to_azure_blob_storage_js
RUN if [ -f package-lock.json ]; then npm ci --omit=dev || (rm -f package-lock.json && npm install --omit=dev); else npm install --omit=dev; fi

FROM node:20-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /workspace/rtms-samples/storage/save_audio_and_video_to_azure_blob_storage_js
COPY --from=dependencies --chown=node:node /workspace /workspace
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD node -e "const net=require('net');const s=net.connect(Number(process.env.PORT||3000),'127.0.0.1',()=>{s.end();process.exit(0);});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),2000);"
CMD ["node", "index.js"]
