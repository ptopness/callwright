// callwright: is this request from this machine? Used only when no token is set.
//
// Tunnels and reverse proxies also connect from loopback, so forwarded requests are
// refused. The Host must be local too, which stops DNS rebinding from a web page.

const FORWARDED = [
  "forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip",
  "ngrok-trace-id", "fly-client-ip", "cf-connecting-ip",
];
const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function isLocalRequest({ headers = {}, address = "" }) {
  return LOOPBACK.includes(address) && !FORWARDED.some((name) => headers[name]) &&
    LOCAL_HOST.test(String(headers.host || ""));
}

module.exports = { isLocalRequest };
