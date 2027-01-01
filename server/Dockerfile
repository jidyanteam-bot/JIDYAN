# JIDYAN sync server — Docker image (works on Render "Docker" web services, any VPS, or docker compose).
FROM node:22-alpine
WORKDIR /app
COPY package.json server.js jr_grade.js jr_bank.json ./
ENV NODE_ENV=production PORT=8080 DATA_DIR=/var/data
# Data (db.json + uploaded files) lives here: mount a persistent disk / volume at this path.
# Runs as root inside the container so a mounted disk (root-owned on Render) is writable.
RUN mkdir -p /var/data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.js"]
