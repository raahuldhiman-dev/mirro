// @vitest-environment happy-dom
import { describe, it, expect } from 'vitest';
import { el } from './dom.js';

describe('el()', () => {
  it('applies style through the CSSOM (allowed by CSP style-src self; a parsed style attribute is not)', () => {
    const n = el('span', { style: 'background:#fde68a' });
    expect(n.style.background).not.toBe('');
  });
  it('treats text as text, never as markup', () => {
    const n = el('p', {}, '<img src=x onerror=alert(1)>');
    expect(n.querySelector('img')).toBeNull();
    expect(n.textContent).toBe('<img src=x onerror=alert(1)>');
  });
});
