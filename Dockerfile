FROM node:24-alpine
WORKDIR /app
COPY package.json ./
COPY src ./src
RUN mkdir /data && chown node /data
USER node
VOLUME /data
ENV DB=/data/ledger.db PORT=8080
EXPOSE 8080
CMD ["node", "src/main.ts"]
