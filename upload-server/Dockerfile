# ---- Upload Server ----
FROM node:24-alpine
WORKDIR /app

# Copy upload server
COPY package*.json ./
RUN npm ci --omit=dev

COPY src/ ./src/

# Create data directory (mounted volume)
RUN mkdir -p /data/files

ENV NODE_ENV=production
ENV PORT=8080
ENV DATA_DIR=/data

EXPOSE 8080

CMD ["node", "src/index.js"]
