FROM node:22-alpine
WORKDIR /app
COPY waker.js .
RUN mkdir -p /data
EXPOSE 8080
CMD ["node", "waker.js"]
