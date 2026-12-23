const API = 'http://localhost:4000',
  WEB = 'http://localhost:5173';
const j = (r) => r.json();
export default async function run(page, ui) {
  const out = {};
  const s = await fetch(`${API}/api/eval/session`, { method: 'POST' }).then(j);
  const H = (t) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
  // T3: object created through REST before anyone opens the board
  const seeded = await fetch(`${API}/api/boards/${s.board_id}/objects`, {
    method: 'POST',
    headers: H(s.editor_token),
    body: JSON.stringify({ type: 'sticky', x: 0, y: 0, w: 160, h: 120, text: 'from REST' }),
  }).then(j);

  const open = async (p, token) => {
    await p.goto(`${WEB}/board/${s.board_id}?token=${token}`);
    await p.waitForFunction(
      () => window.__mirro && document.querySelector('.status')?.textContent === 'Live',
      null,
      { timeout: 15000 },
    );
  };
  const A = page,
    ctx = page.context();
  const B = await ctx.newPage(),
    V = await ctx.newPage();
  await open(A, s.editor_token);
  await open(B, s.owner_token);
  await open(V, s.viewer_token);
  const objs = (p) =>
    p.evaluate(() =>
      window.__mirro.model.objects().map((o) => ({ t: o.type, x: o.x, y: o.y, text: o.text })),
    );
  out.restSeedVisible = (await objs(A)).some((o) => o.text === 'from REST');

  // create a sticky through the UI in A (tool button -> click on the canvas)
  await A.locator('button[aria-label="Sticky note"]').click();
  const box = await A.locator('canvas').boundingBox();
  await A.mouse.click(box.x + 300, box.y + 200);
  await A.keyboard.type('hello from A');
  await A.keyboard.press('Escape');
  await A.waitForTimeout(400);
  out.B_sawA = (await objs(B)).some((o) => o.text === 'hello from A');
  out.V_sawA = (await objs(V)).some((o) => o.text === 'hello from A');

  // viewer: tools disabled, double-click cannot create
  out.viewerToolDisabled = await V.locator('button[aria-label="Sticky note"]').isDisabled();
  const vb = await V.locator('canvas').boundingBox();
  await V.mouse.dblclick(vb.x + 500, vb.y + 300);
  await V.waitForTimeout(300);
  out.viewerNoCreate = (await objs(A)).filter((o) => o.t === 'sticky').length === 2;

  // OFFLINE MERGE: A goes offline, edits; B edits online; A reconnects
  await A.getByRole('button', { name: 'Work offline' }).click();
  await A.waitForFunction(() =>
    document.querySelector('.status')?.textContent?.startsWith('Offline'),
  );
  await A.evaluate(() => {
    const m = window.__mirro.model;
    const o = m.objects().find((x) => x.text === 'hello from A');
    m.patchMany(new Map([[o.id, { x: 700 }]]));
    m.create({ type: 'rect', x: -300, y: -200, text: 'made offline' });
  });
  await B.evaluate(() => {
    const m = window.__mirro.model;
    const o = m.objects().find((x) => x.text === 'hello from A');
    m.patchMany(new Map([[o.id, { y: 450 }]]));
    m.create({ type: 'ellipse', x: 300, y: -250, text: 'made by B meanwhile' });
  });
  await B.waitForTimeout(300);
  out.offlineEditNotSeenYetByB = !(await objs(B)).some((o) => o.text === 'made offline');
  await A.getByRole('button', { name: 'Go online' }).click();
  await A.waitForFunction(() => document.querySelector('.status')?.textContent === 'Live', null, {
    timeout: 15000,
  });
  await A.waitForTimeout(600);
  const [a, b, v] = [await objs(A), await objs(B), await objs(V)];
  const key = (l) => JSON.stringify(l.sort((p, q) => (p.text + p.x).localeCompare(q.text + q.x)));
  out.converged = key(a) === key(b) && key(b) === key(v);
  const moved = a.find((o) => o.text === 'hello from A');
  out.bothFieldEditsSurvived = moved.x === 700 && moved.y === 450;
  out.bothNewObjects =
    a.some((o) => o.text === 'made offline') && a.some((o) => o.text === 'made by B meanwhile');
  const rest = await fetch(`${API}/api/boards/${s.board_id}/objects`, {
    headers: H(s.viewer_token),
  }).then(j);
  out.restMatches = rest.objects.length === a.length;

  // connector + frame + undo
  await A.evaluate(() => {
    const m = window.__mirro.model;
    const ids = m
      .objects()
      .filter((o) => o.type === 'sticky')
      .map((o) => o.id);
    m.create({ type: 'connector', x: 0, y: 0, from: ids[0], to: ids[1] });
    m.create({ type: 'frame', x: -400, y: -300, w: 500, h: 400, text: 'Frame' });
  });
  await A.keyboard.press('0');
  await A.waitForTimeout(300);
  await A.screenshot({ path: process.env.TEMP + '/qa/board.png' });
  await A.evaluate(() => window.__mirro.model.undo.undo());
  out.undoRemovedLast = (await objs(A)).every((o) => o.t !== 'frame');
  out.consoleErrors = 'see report';
  return out;
}
