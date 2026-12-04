/** Advisory chat check only. The extract tool performs the authoritative SSRF checks. */
const URL_CANDIDATE = /\b(?:[a-z][a-z0-9+.-]*:\/\/|javascript:|data:|blob:|file:|mailto:)[^\s<>"']*/gi;

function trimEnd(value: string): string {
  while (value && (/[.,;!?]$/.test(value) ||
    (value.endsWith(')') && value.split(')').length > value.split('(').length) ||
    (value.endsWith(']') && value.split(']').length > value.split('[').length))) {
    value = value.slice(0, -1);
  }
  return value;
}

function obviousPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || /\.(?:localhost|local|internal)$/.test(host)) return true;
  const parts = host.split('.').map(Number);
  if (parts.length === 4 && parts.every((part) => Number.isInteger(part) && part >= 0 && part <= 255)) {
    const [a, b, c] = parts;
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 100 && b! >= 64 && b! <= 127) || (a === 169 && b === 254) ||
      (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) ||
      (a === 192 && b === 0 && (c === 0 || c === 2)) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113);
  }
  return host.includes(':') && (host === '::' || host === '::1' || /^(?:fc|fd|fe[89ab]|ff)/.test(host) ||
    host.startsWith('2001:db8:') || host.startsWith('::ffff:'));
}

export function validateMessageUrls(text: string): string | null {
  for (const match of text.matchAll(URL_CANDIDATE)) {
    const candidate = trimEnd(match[0]);
    let url: URL;
    try { url = new URL(candidate); }
    catch { return 'This message contains an invalid link. Check the URL and try again.'; }
    if (url.protocol !== 'https:') return 'Only HTTPS links are supported in chat.';
    if (url.username || url.password) return 'Links with usernames or passwords are not allowed.';
    if (/%(?![0-9a-f]{2})/i.test(candidate) || /%/.test(candidate.slice(candidate.indexOf('//') + 2).split(/[/?#]/, 1)[0] ?? '')) {
      return 'This link has an invalid or encoded host.';
    }
    if (obviousPrivateHost(url.hostname)) return 'Local or private network links are not allowed.';
    if (url.port && !['80', '443', '8080', '8443'].includes(url.port)) return 'This link uses a port that is not allowed.';
  }
  return null;
}
