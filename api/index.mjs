import { createTomatoApp } from '../backend/dist/app.js';

let cachedCtx;

function getContext() {
  if (!cachedCtx) {
    cachedCtx = createTomatoApp({
      dbPath: process.env.DB_PATH ?? (process.env.VERCEL ? '/tmp/tomato.sqlite' : './data/tomato.sqlite')
    });
    cachedCtx.startBackground();
  }
  return cachedCtx;
}

export default function handler(req, res) {
  const ctx = getContext();
  return ctx.app(req, res);
}
