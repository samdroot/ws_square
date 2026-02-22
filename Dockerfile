FROM node:20-alpine

WORKDIR /app
COPY server_dyn.js ./

ENV NODE_ENV=production
ENV PORT=8080
EXPOSE 8080

CMD ["node","--experimental-default-type=module","server_dyn.js"]
