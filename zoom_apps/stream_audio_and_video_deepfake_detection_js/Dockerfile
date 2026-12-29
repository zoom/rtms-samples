# rtms-stream-audio-video-deepfake-detection
FROM node:20-bookworm-slim AS dependencies
ENV NODE_ENV=production
WORKDIR /workspace/rtms-samples
COPY library/javascript /workspace/rtms-samples/library/javascript
COPY library/javascript /workspace/library/javascript
COPY zoom_apps/stream_audio_and_video_deepfake_detection_js /workspace/rtms-samples/zoom_apps/stream_audio_and_video_deepfake_detection_js
WORKDIR /workspace/rtms-samples/zoom_apps/stream_audio_and_video_deepfake_detection_js
RUN if [ -f package-lock.json ]; then npm ci --omit=dev || (rm -f package-lock.json && npm install --omit=dev); else npm install --omit=dev; fi

FROM node:20-bookworm-slim AS runtime
ENV NODE_ENV=production
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
WORKDIR /workspace/rtms-samples/zoom_apps/stream_audio_and_video_deepfake_detection_js
COPY --from=dependencies --chown=node:node /workspace /workspace
USER node
EXPOSE 5050
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 CMD node -e "const net=require('net');const s=net.connect(Number(process.env.PORT||5050),'127.0.0.1',()=>{s.end();process.exit(0);});s.on('error',()=>process.exit(1));setTimeout(()=>process.exit(1),2000);"
CMD ["node", "index.js"]
