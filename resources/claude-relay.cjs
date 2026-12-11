// Claude launches this stdio transport. The extension host owns the MCP tools.
const fs = require('node:fs');
const net = require('node:net');

function run() {
  const { endpoint, token } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
  const socket = net.createConnection(endpoint);
  socket.on('error', fail);
  socket.on('close', () => process.stdin.destroy());
  socket.on('connect', () => {
    socket.write(token);
    socket.pipe(process.stdout);
    process.stdin.pipe(socket);
  });
}

function fail() {
  process.stderr.write('Remote FS 2 workspace unavailable. Open its VS Code window and connect Claude Code.\n');
  process.exitCode = 1;
}

try {
  run();
} catch {
  fail();
}
