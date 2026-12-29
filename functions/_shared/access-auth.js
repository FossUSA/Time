export function isAuthorizedFossEmail(value) {
  return typeof value === "string" && /^[^@\s]+@fossna\.(?:com|cloud)$/i.test(value.trim());
}

// Signing keys are fetched and imported once per worker instance and reused (RSA key import is the costly part of each check)
const KEY_CACHE = new Map();
let KEY_CACHE_AT = 0;
async function accessKey(kid) {
  if (Date.now() - KEY_CACHE_AT > 300000) { KEY_CACHE.clear(); KEY_CACHE_AT = Date.now(); }
  if (KEY_CACHE.has(kid)) return KEY_CACHE.get(kid);
  const certResponse = await fetch("https://fossna.cloudflareaccess.com/cdn-cgi/access/certs", { cf: { cacheTtl: 300, cacheEverything: true } });
  if (!certResponse.ok) throw new Error("Could not retrieve Cloudflare Access signing keys.");
  const certs = await certResponse.json();
  const jwk = (certs.keys || []).find((key) => key.kid === kid && key.kty === "RSA");
  if (!jwk) throw new Error("Cloudflare Access signing key was not found.");
  const publicKey = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
  KEY_CACHE.set(kid, publicKey);
  return publicKey;
}

export async function verifiedAccessEmail(request) {
  const token = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!token) throw new Error("Cloudflare Access did not forward its signed identity token.");
  const parts = token.split(".");
  if (parts.length !== 3) throw new Error("Invalid Cloudflare Access token.");
  const decode = (value) => {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const binary = atob(normalized + "=".repeat((4 - normalized.length % 4) % 4));
    return Uint8Array.from(binary, (char) => char.charCodeAt(0));
  };
  const header = JSON.parse(new TextDecoder().decode(decode(parts[0])));
  const claims = JSON.parse(new TextDecoder().decode(decode(parts[1])));
  if (header.alg !== "RS256" || typeof header.kid !== "string") throw new Error("Unsupported Cloudflare Access token.");
  const publicKey = await accessKey(header.kid);
  const valid = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", publicKey, decode(parts[2]), new TextEncoder().encode(parts[0] + "." + parts[1]));
  const now = Math.floor(Date.now() / 1000);
  const audience = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!valid || claims.iss !== "https://fossna.cloudflareaccess.com" || !audience.includes("be13baf6dd40cfd1cbb67658f27069c13b65ada283abe5e93ed1c6bcbacb3ee5") || !Number.isFinite(claims.exp) || claims.exp <= now || !Number.isFinite(claims.iat) || claims.iat > now + 60) throw new Error("Cloudflare Access token signature, issuer, audience, or expiry is invalid.");
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!isAuthorizedFossEmail(email)) throw new Error("The signed-in identity is not an authorized @fossna.com account.");
  const forwardedEmail = (request.headers.get("Cf-Access-Authenticated-User-Email") || "").trim().toLowerCase();
  if (forwardedEmail && forwardedEmail !== email) throw new Error("Cloudflare Access identity headers do not match.");
  return email.endsWith("@fossna.cloud") ? email.replace(/@fossna\.cloud$/i, "@fossna.com") : email;
}
