import { describe, it, expect } from 'vitest';
import { extractDomain, siteOf, domainMatches, isInsecurePage, isSameHost, mayFillOnPage, siteName } from './domains';

describe('extractDomain', () => {
  it('reads the hostname from a full URL or a bare host, without www.', () => {
    expect(extractDomain('https://www.Example.com/login?x=1')).toBe('example.com');
    expect(extractDomain('example.com/login')).toBe('example.com');
    expect(extractDomain('')).toBe('');
  });

  it.each([
    ['localhost:3000', 'localhost'],
    ['127.0.0.1:8080', '127.0.0.1'],
    ['192.168.1.1:8443/admin', '192.168.1.1'],
    ['www.Other-Store.com:8443', 'other-store.com'],
    ['router:80?next=/', 'router'],
    ['[::1]:3000', '[::1]'],
    ['me@example.com', 'example.com'],
    ['me@example.com:8443/login', 'example.com'],
    ['https://me:secret@example.com:8443/login', 'example.com'],
    ['example.com?next=/home', 'example.com'],
    [' example.com ', 'example.com'],
  ])('reads %s as %s', (address, host) => {
    expect(extractDomain(address)).toBe(host);
  });

  it.each(['mailto:me@example.com', 'about:blank', 'file:///C:/example.com', 'javascript:alert(1)', 'data:text/html,example.com'])(
    'finds no website in %s',
    (address) => {
      expect(extractDomain(address)).toBe('');
    }
  );
});

describe('siteName', () => {
  it('names the port only where it is not the usual one', () => {
    expect(siteName('https://www.example.com')).toBe('example.com');
    expect(siteName('https://example.com:8443')).toBe('example.com:8443');
    expect(siteName('http://[::1]:3000')).toBe('[::1]:3000');
  });
});

describe('isSameHost', () => {
  it('tells the hosts of one website apart, but not www.', () => {
    expect(isSameHost('https://www.example.com/login', 'https://example.com')).toBe(true);
    expect(isSameHost('mail.example.com', 'https://example.com')).toBe(false);
  });

  it('tells ports apart, where none means the usual one', () => {
    expect(isSameHost('localhost', 'http://localhost')).toBe(true);
    expect(isSameHost('localhost', 'http://localhost:3000')).toBe(false);
    expect(isSameHost('localhost:3000', 'http://localhost:3000')).toBe(true);
    expect(isSameHost('localhost:3000', 'http://localhost:8080')).toBe(false);
    expect(isSameHost('example.com:443', 'https://example.com')).toBe(true);
  });
});

describe('siteOf', () => {
  it('reduces a hostname to its registrable domain', () => {
    expect(siteOf('accounts.steelseries.com')).toBe('steelseries.com');
    expect(siteOf('https://signin.aws.amazon.com/')).toBe('amazon.com');
    expect(siteOf('www.amazon.co.uk')).toBe('amazon.co.uk');
  });

  it('treats private suffixes such as github.io as a boundary', () => {
    expect(siteOf('alice.github.io')).toBe('alice.github.io');
    expect(siteOf('docs.alice.github.io')).toBe('alice.github.io');
  });

  it('keeps hosts without a registrable domain as they are', () => {
    expect(siteOf('http://192.168.1.1')).toBe('192.168.1.1');
    expect(siteOf('localhost')).toBe('localhost');
  });
});

describe('domainMatches', () => {
  it('matches a login saved for a site on its subdomains, and the other way round', () => {
    expect(domainMatches('steelseries.com', 'accounts.steelseries.com')).toBe(true);
    expect(domainMatches('https://accounts.steelseries.com/login', 'steelseries.com')).toBe(true);
    expect(domainMatches('https://www.example.com/login', 'example.com')).toBe(true);
  });

  it('matches an address saved with a port and no scheme', () => {
    expect(domainMatches('localhost:3000', 'http://localhost:3000')).toBe(true);
    expect(domainMatches('127.0.0.1:8080', 'http://127.0.0.1:8080')).toBe(true);
    expect(domainMatches('other-store.com:8443', 'https://other-store.com:8443')).toBe(true);
  });

  it('never matches a different site', () => {
    expect(domainMatches('example.com@evil.com', 'example.com')).toBe(false);
    expect(domainMatches('evil.com/@example.com', 'example.com')).toBe(false);
    expect(domainMatches('amazon.co.uk', 'evil.co.uk')).toBe(false);
    expect(domainMatches('alice.github.io', 'bob.github.io')).toBe(false);
    expect(domainMatches('example.com', 'example.com.evil.net')).toBe(false);
    expect(domainMatches('http://192.168.1.1', '192.168.1.2')).toBe(false);
  });

  it('never matches an item with no website address', () => {
    expect(domainMatches('', 'example.com')).toBe(false);
    expect(domainMatches('', '')).toBe(false);
  });
});

describe('isInsecurePage', () => {
  it.each(['http://example.com', 'http://login.example.co.uk/', 'http://alice.github.io', 'http://example.com:8080'])('%s is insecure', (url) => {
    expect(isInsecurePage(url)).toBe(true);
  });

  it.each([
    'https://example.com',
    'http://localhost:3000',
    'http://app.localhost',
    'http://127.0.0.1:8080',
    'http://192.168.1.1',
    'http://[::1]/',
    'http://router',
    'http://router.lan',
    'http://nas.local/login',
  ])('%s is not', (url) => {
    expect(isInsecurePage(url)).toBe(false);
  });
});

describe('mayFillOnPage', () => {
  it('fills an insecure page only with a login saved for http on purpose', () => {
    expect(mayFillOnPage('example.com', 'http://example.com')).toBe(false);
    expect(mayFillOnPage('https://example.com', 'http://example.com')).toBe(false);
    expect(mayFillOnPage('http://example.com/login', 'http://example.com')).toBe(true);
    expect(mayFillOnPage(' HTTP://example.com', 'http://example.com')).toBe(true);
  });

  it('fills any other page', () => {
    expect(mayFillOnPage('example.com', 'https://example.com')).toBe(true);
    expect(mayFillOnPage('192.168.1.1', 'http://192.168.1.1')).toBe(true);
  });
});
