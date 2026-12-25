import { getDomain, parse } from 'tldts';

/**
 * What counts as "the same site", shared by autofill, the save-password prompt
 * and imports. VaultItem.url may be a bare hostname or a full URL, so both are
 * reduced to a hostname, then to its registrable domain from the Public Suffix
 * List: accounts.steelseries.com and steelseries.com are the same site, while
 * amazon.co.uk and evil.co.uk are not. Private suffixes count too, so
 * alice.github.io and bob.github.io stay apart.
 */

/** Strips a leading "www." so "www.example.com" and "example.com" are treated as the same site. */
export function normalizeHost(host: string): string {
  return host.toLowerCase().replace(/^www\./, '');
}

/** Matches "localhost:3000", which is a valid URL as well: one with the scheme "localhost" and no hostname. */
const HOST_AND_PORT = /^[^/\\?#@:]+:\d{1,5}(?:[/\\?#]|$)/;

/** The host and, where it names one, the port of an address, which people save with or without its scheme. */
function readAddress(url: string): { host: string; port: string } {
  const address = url.trim();
  try {
    const { hostname, port } = new URL(address);
    if (hostname || !HOST_AND_PORT.test(address)) return { host: normalizeHost(hostname), port };
  } catch {
    // No scheme, so read it as "user@host:port/path".
  }
  const authority = address.split(/[/\\?#]/)[0];
  const hostAndPort = authority.slice(authority.lastIndexOf('@') + 1);
  const port = /:(\d+)$/.exec(hostAndPort)?.[1] ?? '';
  return { host: normalizeHost(hostAndPort.replace(/:\d*$/, '')), port };
}

/** VaultItem.url may be a bare hostname or a full URL; extracts a comparable hostname either way. */
export function extractDomain(url: string): string {
  return readAddress(url).host;
}

/** What to call a page's website, and to save its logins under: its host, and its port unless that's the usual one. */
export function siteName(pageUrl: string): string {
  return normalizeHost(new URL(pageUrl).host);
}

/**
 * Whether an address was saved for this very host and port, rather than for another
 * part of the same website. localhost:3000 and localhost:8080 are usually different
 * apps, and an address without a port means the usual one.
 */
export function isSameHost(itemUrl: string, pageUrl: string): boolean {
  const saved = readAddress(itemUrl);
  const page = readAddress(pageUrl);
  const usualPort = pageUrl.startsWith('https:') ? '443' : '80';
  return saved.host === page.host && (saved.port || usualPort) === (page.port || usualPort);
}

/** The registrable domain of a URL or hostname, or the hostname itself when it has none (an IP address, localhost). */
export function siteOf(urlOrHost: string): string {
  const host = extractDomain(urlOrHost);
  return getDomain(host, { allowPrivateDomains: true }) ?? host;
}

/** An item with no website address matches no page. */
export function domainMatches(itemUrl: string, domain: string): boolean {
  const site = siteOf(itemUrl);
  return site !== '' && site === siteOf(domain);
}

/**
 * Whether anyone between the user and the website could read or change this page:
 * it came over plain http from a public website. localhost, IP addresses and names
 * that aren't on the public internet (a router, a NAS) don't count, since those
 * rarely offer https and are reached over the user's own network.
 */
export function isInsecurePage(pageUrl: string): boolean {
  const { protocol, hostname } = new URL(pageUrl);
  if (protocol !== 'http:') return false;
  const { domain, isIcann, isPrivate } = parse(hostname, { allowPrivateDomains: true });
  return domain !== null && Boolean(isIcann || isPrivate);
}

/** An insecure page gets only a login whose saved address says http:// itself, which is the user choosing it. */
export function mayFillOnPage(itemUrl: string, pageUrl: string): boolean {
  return !isInsecurePage(pageUrl) || /^http:\/\//i.test(itemUrl.trim());
}
