import { Server } from 'node:net';

const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  // Bind the pinned metrics listener to the same loopback surface as Next.
  if (args[0] === 0 && typeof args[1] === 'function') args.splice(1, 0, '127.0.0.1');
  return listen.apply(this, args);
};
