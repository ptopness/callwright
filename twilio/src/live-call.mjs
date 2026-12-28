// Tells a deploy whether restarting now would cut into a call. Only a request
// made on the machine itself is answered: /health is public, and when the owner
// is on the phone is nobody else's business.
const LOOPBACK = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

export function registerLiveCallRoute(fastify, provider) {
  fastify.get("/live-call", async (req, reply) => {
    const proxied = req.headers["fly-client-ip"] || req.headers["x-forwarded-for"];
    if (proxied || !LOOPBACK.has(req.socket.remoteAddress)) return reply.code(403).send();
    return { live: provider.hasLiveCall() };
  });
}
