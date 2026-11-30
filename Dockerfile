# Playwright image version MUST match the npm "playwright" version in package.json (browsers are preinstalled in the image).
FROM mcr.microsoft.com/playwright:v1.61.0-noble
WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY db ./db
COPY src ./src
ENV NODE_ENV=production
EXPOSE 10000
# Keep Node's heap small: Chromium needs most of the 512 MB free-tier RAM.
CMD ["node", "--max-old-space-size=160", "src/server.mjs"]
