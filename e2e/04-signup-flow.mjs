export default async function run(page) {
  const out = {};
  const email = `qa${Date.now()}@example.com`;
  await page.getByText('New here? Create an account').click();
  await page.getByLabel('Name').fill('Quinn');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('a long enough pass');
  await page.getByRole('button', { name: 'Create account' }).click();
  await page.getByText('Your boards').waitFor();
  out.homeShown = true;
  await page.getByLabel('Board title').fill('Retro');
  await page.getByRole('button', { name: 'Create board' }).click();
  await page.waitForFunction(
    () => window.__mirro && document.querySelector('.status')?.textContent === 'Live',
    null,
    { timeout: 15000 },
  );
  out.url = new URL(page.url()).pathname.startsWith('/board/');
  out.role = await page.locator('.badge.role').textContent();
  const box = await page.locator('canvas').boundingBox();
  await page.mouse.dblclick(box.x + 400, box.y + 250);
  await page.keyboard.type('first idea');
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
  out.created = await page.evaluate(() => window.__mirro.model.objects().map((o) => o.text));
  await page.reload();
  await page.waitForFunction(
    () => window.__mirro && document.querySelector('.status')?.textContent === 'Live',
    null,
    { timeout: 15000 },
  );
  out.afterReload = await page.evaluate(() => window.__mirro.model.objects().map((o) => o.text));
  await page.getByRole('button', { name: '← Boards' }).click();
  await page.getByText('Your boards').waitFor();
  await page
    .getByRole('button', { name: 'Retro' })
    .waitFor({ timeout: 8000 })
    .catch(() => {});
  out.boardListed = await page.getByRole('button', { name: 'Retro' }).count();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await page.getByRole('button', { name: 'Sign in' }).waitFor();
  out.signedOut = true;
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill('a long enough pass');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await page.getByText('Your boards').waitFor();
  out.signedBackIn = true;
  return out;
}
