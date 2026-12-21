// worker service stub (Day 1): health endpoint only. Real logic lands per plan-v2 schedule.
import http from 'node:http';

const port = Number(process.env.PORT ?? process.env.WORKER_PORT ?? 4000);
http
  .createServer((req, res) => {
    if (req.url === '/healthz') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, service: 'worker' }));
      return;
    }
    res.writeHead(404).end();
  })
  .listen(port, () => console.log('worker listening on :' + port));
