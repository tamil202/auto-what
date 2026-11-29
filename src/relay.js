import { createConnection, createServer } from 'node:net';

const server = createServer(client => {
  const runner = createConnection('/ipc/relay/app.sock');
  client.setTimeout(30_000, () => client.destroy());
  runner.setTimeout(30_000, () => runner.destroy());
  client.on('error', () => runner.destroy());
  runner.on('error', () => client.destroy());
  client.on('close', () => runner.destroy());
  runner.on('close', () => client.destroy());
  client.pipe(runner).pipe(client);
});
server.maxConnections = 24;
server.listen(2211, '0.0.0.0');
