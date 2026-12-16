import express = require('express');
import { get } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { gunzipSync, brotliDecompressSync } from 'node:zlib';
import { reportCompression } from '@server/common/utils/report-compression';

it('compresses large report responses losslessly and skips small replies, errors and identity data', async () => {
  const app = express();
  const body = JSON.stringify(
    Array.from({ length: 1686 }, (_, i) => ({
      campaignId: String(1884115870040242 + i),
      name: 'Mellow-iOS-' + i,
      media: 'tiktok',
      spend: i * 0.37,
      d0Revenue: i % 25,
      date: '2026-12-15',
    })),
  );
  app.use(reportCompression);
  app.use((req, res) => {
    res
      .status(req.query.fail ? 500 : 200)
      .type('json')
      .send(req.query.small ? '{}' : body);
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = (server.address() as AddressInfo).port;
    const read = (path: string, encoding: string) =>
      new Promise<Buffer>((resolve, reject) => {
        get(
          {
            host: '127.0.0.1',
            port,
            path,
            headers: { 'Accept-Encoding': encoding },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk) => chunks.push(chunk));
            res.on('end', () => resolve(Buffer.concat(chunks)));
            res.on('error', reject);
          },
        ).on('error', reject);
      });
    const path = '/api/growth-decision/bi/day';
    const gzip = await read(path, 'gzip');
    const br = await read(path, 'br');
    expect(gunzipSync(gzip).toString()).toBe(body);
    expect(brotliDecompressSync(br).toString()).toBe(body);
    expect(gzip.length).toBeLessThan(body.length);
    expect((await read(path, 'identity')).toString()).toBe(body);
    expect((await read(path + '?small=1', 'gzip')).toString()).toBe('{}');
    expect((await read(path + '?fail=1', 'gzip')).toString()).toBe(body);
    expect((await read('/api/center/me', 'gzip')).toString()).toBe(body);
  } finally {
    server.close();
  }
});
