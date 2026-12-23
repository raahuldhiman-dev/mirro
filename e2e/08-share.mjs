// Two real accounts: the owner shares a board from the Share dialog, the guest sees it and gets only their role.
const API = 'http://localhost:4000';
export default async function run(page) {
  const res = {};
  const check = (n, ok, x) => {
    res[n] = ok ? 'PASS' : `FAIL ${x ?? ''}`;
  };
  const tag = Date.now().toString(36);
  const pw = 'correct horse battery';
  const owner = `own${tag}@example.com`,
    guest = `gst${tag}@example.com`;
  for (const [email, name] of [
    [owner, 'Olivia Owner'],
    [guest, 'Greg Guest'],
  ])
    await fetch(`${API}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email, password: pw, name }),
    });

  const signIn = async (p, email) => {
    await p.goto('http://localhost:5173/');
    await p.getByLabel('Email').fill(email);
    await p.getByLabel('Password').fill(pw);
    await p.getByRole('button', { name: 'Sign in' }).click();
    await p.waitForSelector('.board-list');
  };
  await page.setViewportSize({ width: 1300, height: 760 });
  await signIn(page, owner);
  await page.getByPlaceholder('New board title').fill('Roadmap');
  await page.getByRole('button', { name: 'Create board' }).click();
  await page.waitForFunction(
    () => document.querySelector('.status')?.textContent === 'Live',
    null,
    { timeout: 15000 },
  );
  check(
    'owner sees the Share button',
    (await page.getByRole('button', { name: 'Share', exact: true }).count()) === 1,
  );

  await page.getByRole('button', { name: 'Share', exact: true }).click();
  await page.getByLabel('Email to invite').fill('nobody@example.com');
  await page.getByRole('button', { name: 'Invite' }).click();
  await page.waitForFunction(() =>
    /No Mirro account/.test(document.querySelector('.share-panel .ai-status')?.textContent ?? ''),
  );
  check('unknown email shows a helpful message', true);

  await page.getByLabel('Email to invite').fill(guest);
  await page.getByLabel('Role for the invitation').selectOption('viewer');
  await page.getByRole('button', { name: 'Invite' }).click();
  await page.waitForSelector('.member');
  check(
    'invited person appears in the list as viewer',
    (await page.locator('.member select').inputValue()) === 'viewer',
  );
  await page.screenshot({ path: process.env.TEMP + '/qa/share.png' });

  // AI, Share and Comments share one corner: only one is open at a time
  const hidden = (sel) => page.locator(sel).evaluate((n) => n.classList.contains('hidden'));
  await page.getByRole('button', { name: 'Comments' }).click();
  check(
    'opening Comments closes Share',
    (await hidden('.share-panel')) && !(await hidden('.comments')),
  );
  await page.getByRole('button', { name: 'AI', exact: true }).click();
  check(
    'opening AI closes Comments',
    (await hidden('.comments')) && !(await hidden('.ai-panel:not(.share-panel)')),
  );
  await page.getByRole('button', { name: 'Share', exact: true }).click();
  check(
    'opening Share closes AI',
    (await hidden('.ai-panel:not(.share-panel)')) && !(await hidden('.share-panel')),
  );

  // the guest signs in elsewhere and finds the board under "Shared with you"
  const G = await page.context().newPage();
  await G.context().clearCookies();
  const ctx2 = await page.context().browser().newContext();
  const G2 = await ctx2.newPage();
  await signIn(G2, guest);
  check(
    'guest sees "Shared with you"',
    (await G2.locator('.section-title').innerText()).toLowerCase().includes('shared'),
  );
  check('guest sees the role tag', (await G2.locator('.role-tag').innerText()) === 'viewer');
  await G2.locator('.board-link', { hasText: 'Roadmap' }).last().click();
  await G2.waitForFunction(() => document.querySelector('.status')?.textContent === 'Live', null, {
    timeout: 15000,
  });
  check(
    'guest is a viewer: no AI or Share, tools disabled',
    (await G2.getByRole('button', { name: 'Share', exact: true }).count()) === 0 &&
      (await G2.getByRole('button', { name: 'AI', exact: true }).count()) === 0 &&
      (await G2.locator('button[aria-label="Sticky note"]').isDisabled()),
  );

  // owner upgrades the guest live
  await page.locator('.member select').selectOption('editor');
  await page.waitForFunction(() =>
    /Saved/.test(document.querySelector('.share-panel .ai-status')?.textContent ?? ''),
  );
  await G2.reload();
  await G2.waitForFunction(() => document.querySelector('.status')?.textContent === 'Live', null, {
    timeout: 15000,
  });
  check(
    'after promotion the guest can edit (and gets AI)',
    !(await G2.locator('button[aria-label="Sticky note"]').isDisabled()) &&
      (await G2.getByRole('button', { name: 'AI', exact: true }).count()) === 1,
  );

  // remove
  await page.getByRole('button', { name: /Remove/ }).click();
  await page.waitForFunction(() => !document.querySelector('.member'));
  await G2.reload();
  await G2.waitForTimeout(1500);
  check(
    'after removal the guest loses access',
    (await G2.locator('.status').count()) === 0 ||
      (await G2.locator('.status').innerText()) !== 'Live',
  );
  await ctx2.close();
  return res;
}
