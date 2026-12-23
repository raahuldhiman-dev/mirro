// AI actions on a selection: only the selected objects are used, and the panel says so.
const API = 'http://localhost:4000',
  WEB = 'http://localhost:5173';
export default async function run(page) {
  const res = {};
  const check = (n, ok, x) => {
    res[n] = ok ? 'PASS' : `FAIL ${x ?? ''}`;
  };
  const s = await fetch(`${API}/api/eval/session`, { method: 'POST' }).then((r) => r.json());
  const H = { authorization: `Bearer ${s.editor_token}`, 'content-type': 'application/json' };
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
      headers: H,
      body: JSON.stringify({
        type: 'sticky',
        x: (i % 3) * 200,
        y: Math.floor(i / 3) * 150,
        w: 160,
        h: 120,
        text,
      }),
    });
  await page.setViewportSize({ width: 1400, height: 800 });
  await page.goto(`${WEB}/board/${s.board_id}?token=${s.editor_token}`);
  await page.waitForFunction(
    () => window.__mirro && document.querySelector('.status')?.textContent === 'Live',
    null,
    { timeout: 15000 },
  );
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  const scope = page.locator('.ai-scope');
  check('no selection: scope says whole board', (await scope.innerText()).includes('whole board'));
  const rest = async () =>
    (await fetch(`${API}/api/boards/${s.board_id}/objects`, { headers: H }).then((r) => r.json()))
      .objects;
  const firstRow = (await rest()).filter((o) => o.y < 100).map((o) => o.id);
  await page.evaluate((ids) => window.__mirro.ctl.select(ids), firstRow);
  check(
    'selection: scope shows the count',
    (await scope.innerText()).includes('3 selected'),
    await scope.innerText(),
  );
  await page.getByRole('button', { name: 'Write summary' }).click();
  await page.waitForFunction(
    () =>
      /^(Done|Failed)/.test(
        document.querySelector('.ai-panel:not(.share-panel) .ai-status')?.textContent ?? '',
      ),
    null,
    { timeout: 60000 },
  );
  const sum = (await rest()).find((o) => o.ai === 'summary');
  check('summary exists', !!sum);
  check(
    'summary ignores unselected notes',
    sum && !/railway|pipeline|uptime/i.test(sum.text),
    sum?.text,
  );
  await page.screenshot({ path: process.env.TEMP + '/qa/selection.png' });
  return res;
}
