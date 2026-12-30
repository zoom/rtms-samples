# rtms-multi-track-audio-zoom-scribe-transcribe-service-js
FROM node:22-bookworm-slim AS dependencies
ENV NODE_ENV=production
WORKDIR /app
COPY library/javascript /library/javascript
COPY audio/send_multi_track_audio_to_zoom_scribe_transcribe_service_js/package*.json ./
RUN npm ci --omit=dev --ignore-scripts && npm run setup:shared
COPY audio/send_multi_track_audio_to_zoom_scribe_transcribe_service_js ./

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production
WORKDIR /app
COPY --from=dependencies --chown=node:node /library /library
COPY --from=dependencies --chown=node:node /app /app
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "index.js"]
