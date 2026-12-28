// Tells a deploy whether restarting now would cut into a call. Only a request
// made on the machine itself is answered: /health is public, and when the owner
// is on the phone is nobody else's business.
import { createRequire } from "node:module";

const { isLocalRequest } = createRequire(import.meta.url)("../../local-request.js");

export function registerLiveCallRoute(fastify, provider) {
  fastify.get("/live-call", async (req, reply) => {
    if (!isLocalRequest({ headers: req.headers, address: req.socket.remoteAddress })) return reply.code(403).send();
    return { live: provider.hasLiveCall() };
  });
}
