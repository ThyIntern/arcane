FROM node:20-alpine

# Run as the built-in non-root user for safety.
WORKDIR /app

# Install production deps first for better layer caching.
COPY package*.json ./
RUN npm install --omit=dev && npm cache clean --force

# App source.
COPY server.js ./

ENV NODE_ENV=production
ENV PORT=3000
EXPOSE 3000

USER node

# Lightweight container healthcheck against the /health endpoint.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
