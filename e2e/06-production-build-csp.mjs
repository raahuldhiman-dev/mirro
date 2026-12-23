const API = 'http://localhost:4000',
  WEB = 'http://localhost:5173';
const j = (r) => r.json();
export default async function run(page) {
  const s = await fetch(`${API}/api/eval/session`, { method: 'POST' }).then(j);
  const H = { authorization: `Bearer ${s.editor_token}`, 'content-type': 'application/json' };
  for (const [i, text] of [
    'alpha login page',
    'beta login reset',
    'gamma deploy server',
    'delta server deploy',
  ].entries())
    await fetch(`${API}/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({ type: 'sticky', x: i * 200, y: 0, w: 160, h: 120, text }),
    });
  await page.goto(`${WEB}/board/${s.board_id}?token=${s.editor_token}`);
  await page.waitForFunction(
    () => document.querySelector('.status')?.textContent === 'Live',
    null,
    { timeout: 15000 },
  );
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  await page.getByRole('button', { name: 'Cluster stickies' }).click();
  await page.waitForFunction(
    () => document.querySelector('.ai-status')?.textContent?.startsWith('Done'),
    null,
    { timeout: 20000 },
  );
  const objs = await fetch(`${API}/api/boards/${s.board_id}/objects`, { headers: H }).then(j);
  // swatch colours are applied via CSSOM under style-src 'self'
  await page.locator('canvas').click({ position: { x: 100, y: 100 } });
  const csp = await page.evaluate(() =>
    fetch('/').then((r) => r.headers.get('content-security-policy')),
  );
  return { frames: objs.objects.filter((o) => o.type === 'frame').length, csp };
}
