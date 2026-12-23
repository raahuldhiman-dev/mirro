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

/** Small stroke icon. Built with setAttribute only (no innerHTML), 24x24 grid, inherits currentColor. */
export function icon(...paths: string[]): SVGSVGElement {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '20');
  svg.setAttribute('height', '20');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.8');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  for (const d of paths) {
    const p = document.createElementNS(ns, 'path');
    p.setAttribute('d', d);
    svg.append(p);
  }
  return svg;
}

export function clear(n: Element) {
  while (n.firstChild) n.removeChild(n.firstChild);
}
