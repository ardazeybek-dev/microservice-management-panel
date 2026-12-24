FROM node:22-alpine

ENV NODE_ENV=production
WORKDIR /app

COPY package*.json ./
RUN npm ci --omit=dev && npm cache clean --force

COPY index.js ./
COPY src ./src
COPY db ./db
COPY scripts ./scripts
RUN mkdir -p uploads && chown node:node uploads

USER node
EXPOSE 3006

CMD ["node", "index.js"]
