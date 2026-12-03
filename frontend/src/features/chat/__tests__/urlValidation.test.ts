import { describe, expect, it } from 'vitest';
import { validateMessageUrls } from '../urlValidation';

describe('chat URL validation', () => {
  it('allows multiple public HTTPS URLs and surrounding punctuation', () => {
    expect(validateMessageUrls('See [one](https://example.com/tx/123?block=42), and https://example.org/a#b.')).toBeNull();
  });

  it.each([
    'http://example.com',
    'javascript:alert(1)',
    'mailto:someone@example.com',
    'https://user:password@example.com/',
    'https://127.0.0.1/',
    'https://192.168.1.4/',
    'https://localhost/',
    'https://example.local/',
    'https://',
  ])('rejects %s before submission', (url) => {
    expect(validateMessageUrls(`Open ${url}`)).not.toBeNull();
  });
});
