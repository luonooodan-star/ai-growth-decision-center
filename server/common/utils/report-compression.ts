// CommonJS export = function, shared by Nest and ts-jest with different interop settings.
// eslint-disable-next-line @typescript-eslint/no-require-imports
import compression = require('compression');
import { constants } from 'node:zlib';
import type { RequestHandler } from 'express';
export const reportPaths = new Set([
  '/api/growth-decision/bi/day',
  '/api/growth-decision/bi/campaign-history',
  '/api/growth-decision/bi/channel-spend',
  '/api/growth-decision/roas-report',
]);
// Keep login, credentials, streaming and small control responses untouched.
const compress = compression({
  threshold: 4096,
  level: 2,
  brotli: { params: { [constants.BROTLI_PARAM_QUALITY]: 3 } },
  filter: (req, res) =>
    res.statusCode === 200 || res.statusCode === 201
      ? compression.filter(req, res)
      : false,
});
export const reportCompression: RequestHandler = (req, res, next) => {
  if (
    reportPaths.has(req.path) ||
    req.path === '/api/growth-decision/bi/adjustment-day' ||
    req.path === '/api/growth-decision/meta-operations/entities' ||
    /^\/api\/growth-decision\/analysis\/query\/[\w-]+$/.test(req.path) ||
    /^\/assets\/[\w.-]+\.(js|css)$/.test(req.path)
  )
    return compress(req, res, next);
  next();
};
