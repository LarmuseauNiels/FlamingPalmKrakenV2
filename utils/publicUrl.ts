import dns from "dns";
import net from "net";

/**
 * Keeps links typed by members away from the host's own network (CapRover
 * services, the router, cloud metadata).
 *
 * What this can't rule out: a name that resolves to something else when the
 * connection is made a moment later (DNS rebinding), and redirects followed by
 * another program (yt-dlp). fetchPublic() does check every redirect.
 */

const DNS_TIMEOUT_MS = 5_000;
const MAX_REDIRECTS = 5;

/** Names that only mean something on a local network. */
const PRIVATE_NAME_RE = /(^|\.)(localhost|local|internal|lan|home\.arpa)$/;

const PRIVATE_V4 = new net.BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["224.0.0.0", 3], // multicast, reserved, broadcast
] as const) {
  PRIVATE_V4.addSubnet(address, prefix, "ipv4");
}

// Only 2000::/3 is public. The rest holds loopback, IPv4-mapped, NAT64, ULA, link-local and multicast.
const PRIVATE_V6 = new net.BlockList();
for (const [address, prefix] of [
  ["::", 3], ["4000::", 2], ["8000::", 1],
  ["2001::", 32], ["2002::", 16], // Teredo and 6to4, which wrap an IPv4 address
] as const) {
  PRIVATE_V6.addSubnet(address, prefix, "ipv6");
}

/** A link that is refused; the message can be shown to members as-is. */
export class PublicUrlError extends Error {}

/** Refused because the link points into a private network. */
export class PrivateUrlError extends PublicUrlError {}

function isPrivateIp(ip: string): boolean {
  const address = ip.split("%")[0]; // without the zone in fe80::1%eth0
  return net.isIPv6(address) ? PRIVATE_V6.check(address, "ipv6") : PRIVATE_V4.check(address, "ipv4");
}

/** Every address `host` resolves to. */
async function resolveHost(host: string): Promise<string[]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    const found = await Promise.race([
      dns.promises.lookup(host, { all: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("DNS lookup timed out")), DNS_TIMEOUT_MS);
      }),
    ]);
    return found.map((a) => a.address);
  } catch {
    throw new PublicUrlError("I couldn't find that website. Check the link and try again.");
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Parses an http(s) link and checks that its host is public, by name and by
 * the addresses it resolves to. Throws a PublicUrlError otherwise. Pass on the
 * returned URL, not the text: other parsers can read a different host in it.
 */
export async function parsePublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PublicUrlError("That doesn't look like a valid link.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new PublicUrlError("That doesn't look like a valid link.");
  }
  // "localhost." is the same host as "localhost".
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  const isIp = net.isIP(host) !== 0;
  const refused = new PrivateUrlError("I can only open links to public websites.");
  if (!isIp && (!host.includes(".") || PRIVATE_NAME_RE.test(host))) throw refused;
  const addresses = isIp ? [host] : await resolveHost(host);
  if (addresses.some(isPrivateIp)) throw refused;
  return url;
}

/** Downloads a public link, checking every redirect, within a time and size limit. `ok` is false for an error page. */
export async function fetchPublic(
  raw: string,
  timeoutMs: number,
  maxBytes: number
): Promise<{ ok: boolean; body: Buffer; contentType: string | null }> {
  const signal = AbortSignal.timeout(timeoutMs);
  let url = await parsePublicUrl(raw);
  for (let redirects = 0; ; redirects++) {
    const response = await fetch(url, { redirect: "manual", signal });
    const location = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
    if (location) {
      await response.body?.cancel();
      if (redirects >= MAX_REDIRECTS) throw new PublicUrlError("That link redirects too many times.");
      url = await parsePublicUrl(new URL(location, url).href);
      continue;
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of response.body ?? []) {
      size += chunk.length;
      // Leaving the loop also cancels the download.
      if (size > maxBytes) throw new PublicUrlError("That page or image is too large.");
      chunks.push(chunk);
    }
    return { ok: response.ok, body: Buffer.concat(chunks), contentType: response.headers.get("content-type") };
  }
}
