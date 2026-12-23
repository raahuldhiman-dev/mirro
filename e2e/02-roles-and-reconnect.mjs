const API = 'http://localhost:4000',
  WEB = 'http://localhost:5173';
export default async function run(page) {
  const s = await fetch(`${API}/api/eval/session`, { method: 'POST' }).then((r) => r.json());
  const ctx = page.context();
  const pages = [page, await ctx.newPage(), await ctx.newPage()];
  const toks = [s.editor_token, s.owner_token, s.viewer_token];
  for (let i = 0; i < 3; i++) {
    await pages[i].goto(`${WEB}/board/${s.board_id}?token=${toks[i]}`);
    await pages[i].waitForFunction(
      () => window.__mirro && document.querySelector('.status')?.textContent === 'Live',
    );
  }
  await pages[1].mouse.move(300, 300);
  await pages[1].mouse.move(420, 380);
  await pages[0].waitForTimeout(1200);
  const count = (p) =>
    p.evaluate(() => ({
      states: window.__mirro.awareness.getStates().size,
      avatars: document.querySelectorAll('.avatar').length,
      cursors: [...window.__mirro.awareness.getStates().values()].filter((x) => x.cursor).length,
    }));
  return { A: await count(pages[0]), B: await count(pages[1]), V: await count(pages[2]) };
}
