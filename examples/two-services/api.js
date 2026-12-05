// A tiny JSON API. No dependencies. Listens on $PORT (assigned by Portless).
const http = require('node:http');

const port = Number(process.env.PORT || 4000);
const host = process.env.HOST || '127.0.0.1';

http.createServer((req, res) => {
  // The browser loads the page from frontend.localhost, so allow that origin.
  res.setHeader('access-control-allow-origin', '*');
  if (req.url === '/hello') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ service: 'api', message: 'hello from the API', host: req.headers.host }));
  }
  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: 'not found' }));
}).listen(port, host, () => console.log(`api listening on http://${host}:${port}`));
