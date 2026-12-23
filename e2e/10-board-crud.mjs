// Boards list: create, rename (inline) and delete (two clicks) through the real UI.
const API = 'http://localhost:4000';
export default async function run(page) {
  const res = {};
  const check = (n, ok, x) => {
    res[n] = ok ? 'PASS' : `FAIL ${x ?? ''}`;
  };
  const tag = Date.now().toString(36);
  const email = `crud${tag}@example.com`,
    pw = 'correct horse battery';
  await fetch(`${API}/api/auth/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password: pw, name: 'Crud Test' }),
  });
  await page.setViewportSize({ width: 1100, height: 700 });
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(pw);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.waitForSelector('.board-list');
  for (const t of ['Alpha', 'Alpha']) {
    await page.getByPlaceholder('New board title').fill(t);
    await page.getByRole('button', { name: 'Create board' }).click();
    await page.waitForFunction(
      () => document.querySelector('.status')?.textContent === 'Live',
      null,
      { timeout: 15000 },
    );
    await page.getByRole('button', { name: '← Boards' }).click();
    await page.waitForSelector('.board-row');
  }
  check('two boards may share a name', (await page.locator('.board-row').count()) === 2);
  await page.getByRole('button', { name: 'Rename Alpha' }).first().click();
  await page.getByLabel('New board name').fill('Roadmap');
  await page.getByLabel('New board name').press('Enter');
  await page.waitForFunction(
    () =>
      [...document.querySelectorAll('.board-row .board-link')].some((n) =>
        n.textContent.startsWith('Roadmap'),
      ),
    null,
    { timeout: 8000 },
  );
  const names = await page.locator('.board-row .board-link').allInnerTexts();
  check(
    'rename shows the new name',
    names.some((n) => n.startsWith('Roadmap')),
    names.join('|'),
  );
  await page.reload();
  await page.waitForSelector('.board-row');
  const after = await page.locator('.board-row .board-link').allInnerTexts();
  check(
    'rename survives a reload',
    after.some((n) => n.startsWith('Roadmap')),
    after.join('|'),
  );
  await page.getByRole('button', { name: 'Rename Roadmap' }).click();
  await page.getByLabel('New board name').press('Escape');
  check('Escape cancels a rename', (await page.locator('.board-row .board-link').count()) === 2);
  await page.screenshot({ path: process.env.TEMP + '/qa/crud.png' });
  const del = page.getByRole('button', { name: 'Delete Roadmap' });
  await del.click();
  check(
    'first click only arms delete',
    (await page.locator('.board-row').count()) === 2 && (await del.innerText()).includes('again'),
  );
  await del.click();
  await page.waitForFunction(() => document.querySelectorAll('.board-row').length === 1, null, {
    timeout: 8000,
  });
  check('second click deletes it', true);
  await page.reload();
  await page.waitForSelector('.board-row');
  const left = await page.locator('.board-row .board-link').allInnerTexts();
  check(
    'deleted board stays gone',
    left.length === 1 && left[0].startsWith('Alpha'),
    left.join('|'),
  );
  return res;
}
