import { describe, expect, it } from 'vitest';
import { validateMessageUrls } from '../urlValidation';

describe('chat URL validation', () => {
  it('allows multiple public HTTPS URLs and surrounding punctuation', () => {
    expect(validateMessageUrls('See [one](https://example.com/tx/123?block=42), and https://example.org/a#b.')).toBeNull();
  });

  it.each([
    'https://fda.gov',
    'https://fcc.gov',
    'https://ffmpeg.org',
    'https://fe80.example.com',
    'https://[2606:4700:4700::1111]/',
  ])('allows public host %s without treating it as private IPv6', (url) => {
    expect(validateMessageUrls(`Open ${url}`)).toBeNull();
  });

  it.each([
    'http://example.com',
    'javascript:alert(1)',
    'mailto:someone@example.com',
    'https://user:password@example.com/',
    'https://127.0.0.1/',
    'https://192.168.1.4/',
    'https://localhost/',
    'https://[::1]/',
    'https://[fc00::1]/',
    'https://[fd00::1]/',
    'https://[fe80::1]/',
    'https://[ff02::1]/',
    'https://[2001:db8::1]/',
    'https://[::ffff:127.0.0.1]/',
    'https://example.local/',
    'https://',
  ])('rejects %s before submission', (url) => {
    expect(validateMessageUrls(`Open ${url}`)).not.toBeNull();
  });
});
