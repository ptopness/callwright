# Callwright GPT-Live + Twilio server. Build from the REPO ROOT (it reuses
# dispatch-core.js, the prompts and profiles there):
#   flyctl deploy --config twilio/fly.toml --dockerfile twilio/Dockerfile .
# Secrets come from Fly secrets, never the image (.env is excluded by .dockerignore).
FROM node:22-slim

ENV NODE_ENV=production
WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

# App source: twilio/ plus the shared prompts, schema, profiles and core modules.
COPY . .

# Call/text records live on the Fly volume, not in the image.
# GIT_SHA is the commit that produced this image. /health reports it and nothing else.
ARG GIT_SHA=unknown
ENV CALLWRIGHT_RESULTS_DIR=/data/results \
    PORT=8080 \
    GIT_SHA=${GIT_SHA}
EXPOSE 8080
CMD ["node", "twilio/src/server.mjs"]
