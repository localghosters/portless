// A tiny "frontend": serves a page and a WebSocket echo endpoint. No dependencies.
// Portless tells it where to listen through the PORT environment variable.
const http = require('node:http');
const crypto = require('node:crypto');

const port = Number(process.env.PORT || 3000);
const host = process.env.HOST || '127.0.0.1';

const page = `<!doctype html>
<meta charset="utf-8"><title>frontend</title>
<body style="font:16px system-ui;max-width:40rem;margin:3rem auto">
<h1>frontend</h1>
<p>Served from <code id="loc"></code></p>
<p>API says: <b id="api">…</b></p>
<p>WebSocket echo: <b id="ws">…</b></p>
<script>
  document.getElementById('loc').textContent = location.host;
  // The API lives on a different hostname; Portless routes both.
  fetch('http://api.localhost:' + location.port + '/hello')
    .then(r => r.json()).then(j => document.getElementById('api').textContent = j.message)
    .catch(e => document.getElementById('api').textContent = 'error: ' + e);
  const ws = new WebSocket('ws://' + location.host + '/ws');
  ws.onopen = () => ws.send('ping from the browser');
  ws.onmessage = (m) => { document.getElementById('ws').textContent = m.data; ws.close(); };
  ws.onerror = () => document.getElementById('ws').textContent = 'websocket error';
</script>`;

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(page);
});

// Minimal RFC 6455 echo for short text frames, enough for the demo.
server.on('upgrade', (req, socket) => {
  const accept = crypto.createHash('sha1')
    .update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${accept}\r\n\r\n`);
  socket.on('data', (buf) => {
    const len = buf[1] & 0x7f;
    const key = buf.subarray(2, 6);
    const text = Buffer.from(buf.subarray(6, 6 + len).map((b, i) => b ^ key[i % 4])).toString();
    const reply = Buffer.from('echo: ' + text);
    socket.write(Buffer.concat([Buffer.from([0x81, reply.length]), reply]));
  });
  socket.on('error', () => {});
});

server.listen(port, host, () => console.log(`frontend listening on http://${host}:${port}`));
