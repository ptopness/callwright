# GPT-Live + Twilio spike server. Build from the REPO ROOT (the spike reuses
# dispatch-core.js, the prompts and profiles there):
#   fly deploy --config spikes/gpt-live/fly.toml --dockerfile spikes/gpt-live/Dockerfile .
# Secrets come from Fly secrets, never the image (.env is excluded by .dockerignore).
FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

# Root deps (ajv etc. for dispatch-core).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# Repo files the spike reads: prompts, schema, profiles, phrases, core modules.
COPY . .

# Spike deps.
WORKDIR /app/spikes/gpt-live
RUN npm ci --omit=dev

# Call/text records live on the Fly volume, not in the image.
ENV SPIKE_RESULTS_DIR=/data/results \
    PORT=8080
EXPOSE 8080
CMD ["node", "src/server.mjs"]
