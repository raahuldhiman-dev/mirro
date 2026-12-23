const API = 'http://localhost:4000',
  WEB = 'http://localhost:5173';
const j = (r) => r.json();
export default async function run(page) {
  const out = {};
  const s = await fetch(`${API}/api/eval/session`, { method: 'POST' }).then(j);
  const H = (t) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
  const texts = [
    'Login page needs password reset',
    'Add two factor authentication to login',
    'Password policy is too weak',
    'Deploy the server to Railway',
    'Server deploy pipeline is slow',
    'Monitor server uptime after deploy',
  ];
  for (const [i, text] of texts.entries())
    await fetch(`${API}/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: H(s.editor_token),
      body: JSON.stringify({
        type: 'sticky',
        x: (i % 3) * 200,
        y: Math.floor(i / 3) * 150,
        w: 160,
        h: 120,
        text,
      }),
    });
  const open = async (p, token) => {
    await p.goto(`${WEB}/board/${s.board_id}?token=${token}`);
    await p.waitForFunction(
      () => window.__mirro && document.querySelector('.status')?.textContent === 'Live',
      null,
      { timeout: 15000 },
    );
  };
  const ctx = page.context();
  const V = await ctx.newPage();
  await open(page, s.editor_token);
  await open(V, s.viewer_token);
  out.viewerHasNoAi = (await V.getByRole('button', { name: 'AI', exact: true }).count()) === 0;
  const types = (p) => p.evaluate(() => window.__mirro.model.objects().map((o) => o.type));
  const count = (a, t) => a.filter((x) => x === t).length;

  await page.getByRole('button', { name: 'AI', exact: true }).click();
  await page.getByRole('button', { name: 'Cluster stickies' }).click();
  await page.waitForFunction(
    () => document.querySelector('.ai-status')?.textContent?.startsWith('Done'),
    null,
    { timeout: 20000 },
  );
  await page.waitForTimeout(500);
  out.clusterStatus = await page.locator('.ai-status').textContent();
  out.clusterList = await page.locator('.ai-result li').allTextContents();
  const a = await types(page),
    v = await types(V);
  out.frames = count(a, 'frame');
  out.stickies = count(a, 'sticky');
  out.viewerSawFrames = count(v, 'frame');

  await page
    .locator('textarea[aria-label="Diagram description"]')
    .fill('(Start) -> Plan -> Build -> (Ship)');
  await page.getByRole('button', { name: 'Draw diagram' }).click();
  await page.waitForFunction(
    () => document.querySelector('.ai-status')?.textContent?.startsWith('Done'),
    null,
    { timeout: 20000 },
  );
  await page.waitForTimeout(500);
  out.connectors = count(await types(V), 'connector');

  await page.getByRole('button', { name: 'Summarise board' }).click();
  await page.waitForFunction(
    () => document.querySelector('.ai-status')?.textContent?.startsWith('Done'),
    null,
    { timeout: 20000 },
  );
  out.summary = await page.locator('.ai-result').innerText();
  await page.getByRole('button', { name: 'Fit' }).click();
  await page.waitForTimeout(600);
  await page.screenshot({ path: process.env.TEMP + '/qa/ai.png' });
  return out;
}
