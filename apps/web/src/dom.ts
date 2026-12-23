/** Tiny DOM builder. Only ever sets textContent / attributes: never innerHTML. */
type Child = Node | string | null | undefined | false;

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | boolean | ((e: Event) => void)> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (typeof v === 'function') n.addEventListener(k.replace(/^on/, ''), v);
    else if (k === 'style' && typeof v === 'string')
      n.style.cssText = v; // CSSOM: allowed by CSP style-src 'self' (a style attribute is not)
    else if (v === true) n.setAttribute(k, '');
    else if (v !== false) n.setAttribute(k, v);
  }
  for (const c of children) if (c) n.append(typeof c === 'string' ? document.createTextNode(c) : c);
  return n;
}

export function clear(n: Element) {
  while (n.firstChild) n.removeChild(n.firstChild);
}
