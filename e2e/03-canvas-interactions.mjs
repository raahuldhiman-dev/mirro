const API = 'http://localhost:4000',
  WEB = 'http://localhost:5173';
const j = (r) => r.json();
export default async function run(page) {
  const out = {};
  const s = await fetch(`${API}/api/eval/session`, { method: 'POST' }).then(j);
  const H = (t) => ({ authorization: `Bearer ${t}`, 'content-type': 'application/json' });
  const mk = (body) =>
    fetch(`${API}/api/boards/${s.board_id}/objects`, {
      method: 'POST',
      headers: H(s.owner_token),
      body: JSON.stringify(body),
    }).then(j);
  const a = await mk({ type: 'sticky', x: 0, y: 0, w: 160, h: 120, text: 'one' });
  const b = await mk({ type: 'rect', x: 400, y: 0, w: 160, h: 100, text: 'two' });
  const fr = await mk({ type: 'frame', x: -60, y: -60, w: 300, h: 260, text: 'F' });
  const ctx = page.context();
  const A = page,
    B = await ctx.newPage(),
    C = await ctx.newPage();
  const open = async (p, t) => {
    await p.goto(`${WEB}/board/${s.board_id}?token=${t}`);
    await p.waitForFunction(
      () => window.__mirro && document.querySelector('.status')?.textContent === 'Live',
    );
  };
  await open(A, s.editor_token);
  await open(B, s.owner_token);
  await open(C, s.commenter_token);
  const get = (p, id) => p.evaluate((id) => window.__mirro.model.get(id), id);
  const toScreen = (p, wx, wy) =>
    p.evaluate(
      ([wx, wy]) => {
        const v = window.__mirro.ctl.vp;
        const r = document.querySelector('canvas').getBoundingClientRect();
        return { x: r.left + wx * v.k + v.x, y: r.top + wy * v.k + v.y };
      },
      [wx, wy],
    );

  // drag a sticky with the mouse
  let p = await toScreen(A, 80, 60);
  await A.mouse.move(p.x, p.y);
  await A.mouse.down();
  await A.mouse.move(p.x + 60, p.y + 40, { steps: 6 });
  await A.mouse.up();
  await A.waitForTimeout(300);
  const moved = await get(B, a.id);
  const k = await A.evaluate(() => window.__mirro.ctl.vp.k);
  out.k = k;
  out.movedTo = [moved.x, moved.y];
  out.dragMoved = Math.abs(moved.x - 60 / k) <= 1 && Math.abs(moved.y - 40 / k) <= 1;

  // resize via SE handle
  p = await toScreen(A, moved.x + 160, moved.y + 120);
  await A.mouse.move(p.x, p.y);
  await A.mouse.down();
  await A.mouse.move(p.x + 40, p.y + 30, { steps: 4 });
  await A.mouse.up();
  await A.waitForTimeout(300);
  const rs = await get(B, a.id);
  out.resizedTo = [rs.w, rs.h];
  out.resized = Math.abs(rs.w - (160 + 40 / k)) <= 1 && Math.abs(rs.h - (120 + 30 / k)) <= 1;

  // connector with the tool: drag from sticky to rect
  await A.locator('button[aria-label="Connector"]').click();
  p = await toScreen(A, 100, 100);
  const q = await toScreen(A, 480, 50);
  await A.mouse.move(p.x, p.y);
  await A.mouse.down();
  await A.mouse.move(q.x, q.y, { steps: 6 });
  await A.mouse.up();
  await A.waitForTimeout(300);
  out.connectorCreated =
    (await B.evaluate(
      () => window.__mirro.model.objects().filter((o) => o.type === 'connector').length,
    )) === 1;

  // delete the rect -> connector must dangle, not crash
  await B.evaluate((id) => window.__mirro.model.remove([id]), b.id);
  await A.waitForTimeout(300);
  out.noCrashOnDangling = (await A.evaluate(() => window.__mirro.model.objects().length)) === 3;

  // frame drag moves members whose centre is inside (sticky centre ~ (160,115) inside frame)
  p = await toScreen(A, 100, -50); // on the frame header
  await A.mouse.move(p.x, p.y);
  await A.mouse.down();
  await A.mouse.move(p.x + 100, p.y + 100, { steps: 5 });
  await A.mouse.up();
  await A.waitForTimeout(300);
  const f2 = await get(B, fr.id),
    a2 = await get(B, a.id);
  out.frameNow = [f2.x, f2.y];
  out.stickyNow = [a2.x, a2.y];
  out.frameMovedWithChildren =
    Math.abs(f2.x - (-60 + 100 / k)) <= 1 && Math.abs(a2.x - (moved.x + 100 / k)) <= 1;

  // concurrent typing into ONE sticky from two browsers (Y.Text merge)
  await A.evaluate((id) => window.__mirro.ctl.editText(id), a.id);
  await B.evaluate(
    (id) => window.__mirro.model.setText(id, 'BBB' + window.__mirro.model.get(id).text),
    a.id,
  );
  await A.keyboard.type('AAA');
  await A.waitForTimeout(500);
  const t1 = (await get(A, a.id)).text,
    t2 = (await get(B, a.id)).text;
  out.textMerged = t1 === t2 && t1.includes('AAA') && t1.includes('BBB') && t1.includes('one');
  await A.keyboard.press('Escape');

  // comments: commenter posts on selected object; reaches the editor; viewer cannot write
  await C.evaluate((id) => window.__mirro.ctl.select([id]), a.id);
  await C.getByRole('button', { name: 'Comments' }).click();
  await C.locator('.comment-input').fill('looks good');
  await C.getByRole('button', { name: 'Post' }).click();
  await A.waitForFunction(() => window.__mirro.comments.list().length === 1, null, {
    timeout: 8000,
  });
  out.commentReached = true;
  out.commenterCannotEdit = await C.locator('button[aria-label="Sticky note"]').isDisabled();
  await C.evaluate((id) => window.__mirro.model.patchMany(new Map([[id, { x: 9999 }]])), a.id); // forced local write must not reach the server
  await C.waitForTimeout(400);
  out.commenterWriteRejected = (await get(B, a.id)).x !== 9999;

  // delete key + undo
  await A.evaluate((id) => window.__mirro.ctl.select([id]), a.id);
  await A.keyboard.press('Delete');
  await A.waitForTimeout(200);
  out.deleted = !(await B.evaluate((id) => !!window.__mirro.model.get(id), a.id));
  await A.keyboard.press('Control+z');
  await A.waitForTimeout(300);
  out.undoRestored = await B.evaluate((id) => !!window.__mirro.model.get(id), a.id);

  // reload keeps working (token remembered for the tab) and data comes back
  await A.reload();
  await A.waitForFunction(
    () => window.__mirro && document.querySelector('.status')?.textContent === 'Live',
  );
  out.reloadHasData = (await A.evaluate(() => window.__mirro.model.objects().length)) >= 2;

  // presence after an offline cycle
  await A.getByRole('button', { name: 'Work offline' }).click();
  await A.getByRole('button', { name: 'Go online' }).click();
  await A.waitForFunction(() => document.querySelector('.status')?.textContent === 'Live');
  await A.waitForTimeout(800);
  out.avatarsAfterReconnect = await A.locator('.avatar').count();

  // narrow screen layout
  await A.setViewportSize({ width: 390, height: 780 });
  await A.waitForTimeout(400);
  await A.screenshot({ path: process.env.TEMP + '/qa/mobile.png' });
  out.noHorizontalScroll = await A.evaluate(
    () => document.documentElement.scrollWidth <= window.innerWidth,
  );
  return out;
}
