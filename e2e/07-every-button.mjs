// Clicks every button in the board UI and checks what it actually did. Needs the dev web server (window.__mirro).
const API = 'http://localhost:4000',
  WEB = 'http://localhost:5173';
const j = (r) => r.json();
export default async function run(page) {
  const res = {};
  const check = (name, ok, extra) => {
    res[name] = ok ? 'PASS' : `FAIL ${extra ?? ''}`;
  };
  const s = await fetch(`${API}/api/eval/session`, { method: 'POST' }).then(j);
  const H = { authorization: `Bearer ${s.owner_token}`, 'content-type': 'application/json' };
  for (const [i, text] of [
    'Login page needs password reset',
    'Add two factor authentication to login',
    'Password policy is too weak',
    'Deploy the server to Railway',
    'Server deploy pipeline is slow',
    'Monitor server uptime after deploy',
  ].entries())
    await fetch(`${API}/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: H,
      body: JSON.stringify({
        type: 'sticky',
        x: -500 + (i % 3) * 200,
        y: -300 + Math.floor(i / 3) * 150,
        w: 160,
        h: 120,
        text,
      }),
    });
  await page.goto(`${WEB}/board/${s.board_id}?token=${s.owner_token}`);
  await page.waitForFunction(
    () => window.__mirro && document.querySelector('.status')?.textContent === 'Live',
    null,
    { timeout: 15000 },
  );
  const objs = () =>
    page.evaluate(() =>
      window.__mirro.model.objects().map((o) => ({
        id: o.id,
        t: o.type,
        x: o.x,
        y: o.y,
        w: o.w,
        h: o.h,
        color: o.color,
        from: o.from,
        to: o.to,
        text: o.text,
      })),
    );
  const rest = async () =>
    (await fetch(`${API}/api/boards/${s.board_id}/objects`, { headers: H }).then(j)).objects;
  const count = async (t) => (await objs()).filter((o) => o.t === t).length;
  const box = await page.locator('canvas').boundingBox();
  const at = (x, y) => [box.x + x, box.y + y];
  const drag = async (x1, y1, x2, y2) => {
    await page.mouse.move(...at(x1, y1));
    await page.mouse.down();
    await page.mouse.move(...at((x1 + x2) / 2, (y1 + y2) / 2), { steps: 4 });
    await page.mouse.move(...at(x2, y2), { steps: 4 });
    await page.mouse.up();
    await page.waitForTimeout(250);
  };
  await page.getByRole('button', { name: 'Fit' }).click();
  await page.waitForTimeout(300);
  const k = () => page.evaluate(() => window.__mirro.ctl.vp.k);

  // --- left toolbar: every tool creates its own object type ---
  const shapes = [
    ['Sticky note', 'sticky', 700, 120],
    ['Rectangle', 'rect', 700, 300],
    ['Ellipse', 'ellipse', 900, 300],
    ['Text', 'text', 900, 120],
    ['Frame', 'frame', 700, 480],
  ];
  for (const [label, type, x, y] of shapes) {
    const before = await count(type);
    const btn = page.locator(`button[aria-label="${label}"]`);
    await btn.click();
    check(`tool ${label}: becomes active`, (await btn.getAttribute('class')).includes('active'));
    await drag(x, y, x + 150, y + 100);
    await page.keyboard.press('Escape');
    check(`tool ${label}: creates a ${type}`, (await count(type)) === before + 1);
  }
  await page.locator('button[aria-label="Select"]').click();

  // connector between the new rect and ellipse
  await page.locator('button[aria-label="Connector"]').click();
  await drag(775, 350, 975, 350);
  const conn = (await objs()).find((o) => o.t === 'connector');
  const rect = (await objs()).find((o) => o.t === 'rect'),
    ell = (await objs()).find((o) => o.t === 'ellipse');
  check(
    'tool Connector: links rect -> ellipse',
    !!conn && conn.from === rect.id && conn.to === ell.id,
    JSON.stringify(conn),
  );
  await page.locator('button[aria-label="Select"]').click();

  // --- Ctrl+A selects every object and does not highlight the page ---
  await page.locator('canvas').focus();
  await page.keyboard.press('Control+a');
  await page.waitForTimeout(250);
  const selected = await page.evaluate(() => window.__mirro.ctl.selection.size);
  check(
    'Ctrl+A selects all objects',
    selected === (await objs()).length,
    `${selected} of ${(await objs()).length}`,
  );
  check(
    'Ctrl+A does not select page text',
    (await page.evaluate(() => window.getSelection().toString())) === '',
  );
  await page.keyboard.press('Escape');

  // --- select + colour palette + Delete key ---
  await page.mouse.click(...at(775, 350 + 0)); // click inside the rect
  await page.waitForTimeout(200);
  const paletteVisible = !(await page.locator('.palette').getAttribute('class')).includes('hidden');
  check('select shows the colour palette', paletteVisible);
  const swatch = page.locator('button[aria-label="Colour #a7f3d0"]');
  if (paletteVisible) {
    await swatch.click();
    await page.waitForTimeout(250);
  }
  check(
    'colour swatch changes the colour',
    (await objs()).find((o) => o.id === rect.id)?.color === '#a7f3d0',
  );
  const rectsBefore = await count('rect');
  await page.keyboard.press('Delete');
  await page.waitForTimeout(250);
  check('Delete key removes the selection', (await count('rect')) === rectsBefore - 1);

  // --- undo / redo buttons ---
  const total = (await objs()).length;
  await page.locator('button[aria-label="Undo"]').click();
  await page.waitForTimeout(250);
  check('Undo restores the deleted object', (await objs()).length === total + 1);
  await page.locator('button[aria-label="Redo"]').click();
  await page.waitForTimeout(250);
  check('Redo re-applies the delete', (await objs()).length === total);

  // --- zoom buttons ---
  const k0 = await k();
  await page.locator('button[aria-label="Zoom in"]').click();
  const k1 = await k();
  await page.locator('button[aria-label="Zoom out"]').click();
  await page.locator('button[aria-label="Zoom out"]').click();
  const k2 = await k();
  check('Zoom in (+) increases zoom', k1 > k0, `${k0}->${k1}`);
  check('Zoom out (-) decreases zoom', k2 < k1, `${k1}->${k2}`);
  await page.getByRole('button', { name: 'Fit' }).click();
  await page.waitForTimeout(250);
  const kf = await k();
  check('Fit changes the view to show all content', kf !== k2, `${k2}->${kf}`);

  // --- Work offline ---
  const off = page.getByRole('button', { name: 'Work offline' });
  await off.click();
  await page
    .waitForFunction(
      () => document.querySelector('.status')?.textContent?.startsWith('Offline'),
      null,
      { timeout: 5000 },
    )
    .then(() => check('Work offline: status goes offline', true))
    .catch(() => check('Work offline: status goes offline', false));
  check(
    'Work offline: button becomes "Go online"',
    (await page.getByRole('button', { name: 'Go online' }).count()) === 1,
  );
  await page.getByRole('button', { name: 'Go online' }).click();
  await page
    .waitForFunction(() => document.querySelector('.status')?.textContent === 'Live', null, {
      timeout: 15000,
    })
    .then(() => check('Go online: reconnects to Live', true))
    .catch(() => check('Go online: reconnects to Live', false));

  // --- Comments ---
  await page.getByRole('button', { name: 'Comments' }).click();
  check(
    'Comments button opens the panel',
    !(await page.locator('.comments').getAttribute('class')).includes('hidden'),
  );
  await page.locator('textarea[aria-label="Comment text"]').fill('QA comment');
  await page.getByRole('button', { name: 'Post' }).click();
  await page.waitForTimeout(400);
  check(
    'Post adds a comment to the list',
    (await page.locator('.comment-list').innerText()).includes('QA comment'),
  );
  await page.getByRole('button', { name: 'Comments' }).click();
  check(
    'Comments button closes the panel',
    (await page.locator('.comments').getAttribute('class')).includes('hidden'),
  );

  // --- AI buttons ---
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  check(
    'AI button opens the panel',
    !(await page.locator('.ai-panel:not(.share-panel)').getAttribute('class')).includes('hidden'),
  );
  const done = () =>
    page.waitForFunction(
      () =>
        /^(Done|Failed)/.test(
          document.querySelector('.ai-panel:not(.share-panel) .ai-status')?.textContent ?? '',
        ),
      null,
      { timeout: 30000 },
    );
  const reset = () =>
    page.evaluate(() => {
      document.querySelector('.ai-panel:not(.share-panel) .ai-status').textContent = 'idle';
    });
  await reset();
  await page.getByRole('button', { name: 'Group notes' }).click();
  await done();
  const f1 = await count('frame');
  check(
    'Cluster stickies: creates frames',
    (await page.locator('.ai-panel:not(.share-panel) .ai-status').innerText()).startsWith('Done') &&
      f1 >= 2,
    await page.locator('.ai-panel:not(.share-panel) .ai-status').innerText(),
  );
  await reset();
  await page.getByRole('button', { name: 'Group notes' }).click();
  await done();
  // An LLM may pick a different number of groups each run, so compare with what the run itself reported.
  const reported = await page.locator('.ai-panel:not(.share-panel) .ai-result li').count();
  const aiFrames = (await rest()).filter((o) => o.ai === 'cluster' && o.type === 'frame').length;
  check(
    'Cluster again: replaces, does not stack',
    aiFrames === reported && reported >= 1,
    `AI frames ${aiFrames}, groups reported ${reported}, first run had ${f1}`,
  );
  const c0 = await count('connector');
  await page
    .locator('textarea[aria-label="Diagram description"]')
    .fill('(Start) -> Enter long URL -> Validate URL -> (Done)');
  await reset();
  await page.getByRole('button', { name: 'Draw diagram' }).click();
  await done();
  check(
    'Draw diagram: adds shapes and 3 connectors',
    (await count('connector')) === c0 + 3,
    `${c0} -> ${await count('connector')}`,
  );
  await reset();
  await page.getByRole('button', { name: 'Write summary' }).click();
  await done();
  const sum = (await rest()).filter((o) => o.ai === 'summary').length;
  await reset();
  await page.getByRole('button', { name: 'Write summary' }).click();
  await done();
  const sum2 = (await rest()).filter((o) => o.ai === 'summary').length;
  check(
    'Summarise board: adds one summary sticky, second run replaces it',
    sum === 1 && sum2 === 1,
    `${sum}, ${sum2}`,
  );
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  check(
    'AI button closes the panel',
    (await page.locator('.ai-panel:not(.share-panel)').getAttribute('class')).includes('hidden'),
  );
  await page.screenshot({ path: process.env.TEMP + '/qa/buttons.png' });
  return res;
}
