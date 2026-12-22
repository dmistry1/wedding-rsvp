import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import { sql } from './db';

// Playwright locators pierce open shadow roots, so these drive the widget
// exactly as a guest would (by visible labels and roles).

async function search(page: Page, name: string) {
  await page.getByLabel('Enter your first and last name').fill(name);
  await page.getByRole('button', { name: 'Find my invitation' }).click();
}

const events = (page: Page) => page.locator('.nd-event');
const event = (page: Page, name: string) => events(page).filter({ has: page.getByRole('heading', { name, exact: true }) });
async function choose(page: Page, eventName: string, guest: string, choice: 'Attending' | 'Not attending') {
  await event(page, eventName).getByRole('radiogroup', { name: guest }).getByText(choice, { exact: true }).click();
}

const fillPhone = (page: Page, n = '555 010 1234') => page.getByLabel('Phone number (WhatsApp)').fill(n);

test.beforeEach(async ({ page }) => {
  page.on('pageerror', (e) => {
    throw e;
  });
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'RSVP' })).toBeVisible();
});

test('hostile page CSS does not leak into the widget', async ({ page }) => {
  const heading = page.getByRole('heading', { name: 'RSVP' });
  const style = await heading.evaluate((el) => {
    const s = getComputedStyle(el);
    return { font: s.fontFamily, transform: s.textTransform, color: s.color, spacing: s.letterSpacing, align: s.textAlign };
  });
  expect(style.font).not.toMatch(/comic/i);
  expect(style.font).toMatch(/Cormorant|Georgia/); // theme var set from the page applies
  expect(style.transform).toBe('none');
  expect(style.color).not.toBe('rgb(0, 170, 0)');
  expect(style.spacing).toBe('normal');

  const btn = page.getByRole('button', { name: 'Find my invitation' });
  const bs = await btn.evaluate((el) => getComputedStyle(el));
  expect(bs.backgroundColor).toBe('rgb(107, 39, 55)'); // --nd-color-primary, not red
  expect(bs.borderStyle).not.toBe('dashed');
  // And the widget's own styles don't leak out to the page.
  const footerFont = await page.locator('footer').evaluate((el) => getComputedStyle(el).fontFamily);
  expect(footerFont).toMatch(/comic/i);
});

test('rejects one-word names; a short not-found message when nothing matches', async ({ page }) => {
  await search(page, 'Patel');
  await expect(page.getByText('Please enter your first and last name.')).toBeVisible();
  await search(page, 'Nobody Atall');
  await expect(page.getByText(/couldn’t find an invitation/)).toBeVisible();
  await expect(page.getByText(/as it appears on your invitation|Still stuck/)).toHaveCount(0);
  await expect(page.locator('a[href^="mailto:"]')).toHaveCount(0);
});

test('two matches show an "Is this you?" picker', async ({ page }) => {
  await search(page, 'Priya Shah');
  await expect(page.getByText('Is this you?')).toBeVisible();
  const cards = page.getByRole('button', { name: /This is me/ });
  await expect(cards).toHaveCount(2);
  await page.getByRole('button', { name: /Groom's side/ }).click();
  await expect(page.getByRole('heading', { name: 'Welcome, Priya' })).toBeVisible();
});

test('full flow: pending party with an unnamed plus-one', async ({ page }) => {
  await search(page, 'Rajesh Patel');
  await expect(page.getByRole('heading', { name: 'Welcome, Rajesh' })).toBeVisible();
  // Only invited events are shown.
  await expect(events(page)).toHaveCount(2);
  await expect(event(page, 'Haldi')).toHaveCount(0);

  // Submitting empty lists what's missing; clicking an item focuses it.
  // The plus-one is one "Bringing a guest?" question, not a row per event.
  await expect(page.getByRole('radiogroup', { name: 'Guest of Rajesh' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Review RSVP' }).click();
  await expect(page.getByText('4 things to fix:')).toBeVisible();
  await expect(page.getByText('Please add your phone number')).toBeVisible();
  await expect(page.getByText('Please let us know if you’re bringing a guest')).toBeVisible();
  await expect(page.getByText(/Please respond for Rajesh Patel — Ceremony/)).toBeVisible();

  await choose(page, 'Ceremony', 'Rajesh Patel', 'Attending');
  await choose(page, 'Reception', 'Rajesh Patel', 'Attending');
  await page.getByRole('radiogroup', { name: 'Bringing a guest?' }).getByText('Yes', { exact: true }).click();

  // Name fields appear once, in the "Bringing a guest?" card, and rename the rows.
  await expect(page.getByText('Who are you bringing?')).toHaveCount(1);
  await page.getByLabel('First name').fill('Kavya');
  await page.getByLabel('Last name').fill('Iyer');
  await choose(page, 'Ceremony', 'Kavya Iyer', 'Attending');
  await choose(page, 'Reception', 'Kavya Iyer', 'Attending');

  // Reception meal question shows per attending guest (required).
  const reception = event(page, 'Reception');
  await expect(reception.getByRole('group', { name: /Meal preference/ })).toHaveCount(2);
  await page.getByRole('button', { name: 'Review RSVP' }).click();
  await expect(page.getByText(/Please answer: Meal preference/).first()).toBeVisible();
  await expect(page.getByText(/Please answer: Did you book in our room block/)).toBeVisible();

  await reception.getByRole('group', { name: /Meal preference/ }).nth(0).getByText('Vegetarian', { exact: true }).click();
  await reception.getByRole('group', { name: /Meal preference/ }).nth(1).getByText('Jain').click();
  await page.getByRole('group', { name: /room block/ }).getByText('Yes').click();
  await page.getByLabel('Arrival date').fill('2027-09-30');
  await page.getByLabel('Dietary restrictions or allergies').first().fill('No mushrooms');
  await page.getByLabel('Song request').fill('Kala Chashma');

  await fillPhone(page);
  await page.getByRole('button', { name: 'Review RSVP' }).click();
  await expect(page.getByRole('heading', { name: 'Review your RSVP' })).toBeFocused();
  await expect(page.getByText('Kala Chashma')).toBeVisible();
  await expect(page.getByText('Kavya Iyer').first()).toBeVisible();

  await page.getByRole('button', { name: 'Submit RSVP' }).click();
  await expect(page.getByRole('heading', { name: 'Thank you!' })).toBeVisible();
  await expect(page.getByText(/confirmation/i)).toHaveCount(0);   // no confirmation promised

  // Calendar export contains exactly the attended events.
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('button', { name: 'Add my events to calendar' }).click(),
  ]);
  const ics = fs.readFileSync((await download.path())!, 'utf8');
  expect(ics.match(/BEGIN:VEVENT/g)).toHaveLength(2);
  expect(ics).toContain('SUMMARY:Ceremony · Nikhita & Deep');
  expect(ics).toContain('DTSTART:20271002T170000Z'); // 10:00 AM in Los Cabos (UTC-7)

  // Database reflects it.
  const rows = await sql<{ n: string }>(`
    select count(*) n from responses r join invitations i on i.id = r.invitation_id
    join guests g on g.id = i.guest_id join parties p on p.id = g.party_id
    where p.external_key = 'seed-patel-rk' and r.status = 'attending'`);
  expect(rows[0].n).toBe('4');

  // Coming back later pre-fills everything.
  await page.goto('/');
  await search(page, 'Rajesh Patel');
  await expect(page.getByText('We have your RSVP. Feel free to make changes below.')).toBeVisible();
  await expect(page.getByLabel('First name')).toHaveValue('Kavya');
  await expect(page.getByLabel('Song request')).toHaveValue('Kala Chashma');
  await expect(
    event(page, 'Ceremony').getByRole('radiogroup', { name: 'Rajesh Patel' }).getByRole('radio', { name: 'Attending', exact: true }),
  ).toBeChecked();
});

test('declining everything skips attending-only questions', async ({ page }) => {
  await search(page, 'Aditi Rao');
  await choose(page, 'Ceremony', 'Aditi Rao', 'Not attending');
  await choose(page, 'Reception', 'Aditi Rao', 'Not attending');
  await expect(page.getByText('A few more details')).toBeVisible(); // message to the couple still shown
  await expect(page.getByRole('group', { name: /room block/ })).toHaveCount(0);
  await page.getByLabel('Message to the couple').fill('Sending love!');
  await fillPhone(page);
  await page.getByRole('button', { name: 'Review RSVP' }).click();
  await page.getByRole('button', { name: 'Submit RSVP' }).click();
  await expect(page.getByText('Your RSVP is saved. You’ll be missed!')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Add my events to calendar' })).toHaveCount(0);
});

test('phone is required (with country code); no email field', async ({ page }) => {
  await sql(`update guests set phone = null where first_name = 'Linh'`);
  await search(page, 'Linh Nguyen');
  await choose(page, 'Ceremony', 'Linh Nguyen', 'Attending');
  await choose(page, 'Reception', 'Linh Nguyen', 'Not attending');
  await page.getByRole('group', { name: /room block/ }).getByText('No').click();
  await page.getByRole('button', { name: 'Review RSVP' }).click();
  await expect(page.getByText('Please add your phone number')).toBeVisible();
  await expect(page.getByText(/email/i)).toHaveCount(0);   // no email anywhere on the form
  await fillPhone(page, '12345');
  await page.getByRole('button', { name: 'Review RSVP' }).click();
  await expect(page.getByText(/That phone number doesn’t look right/)).toBeVisible();
  await page.getByLabel('Country code').selectOption('+91');
  await fillPhone(page, '098765 43210');
  await page.getByRole('button', { name: 'Review RSVP' }).click();
  await page.getByRole('button', { name: 'Submit RSVP' }).click();
  await expect(page.getByRole('heading', { name: 'Thank you!' })).toBeVisible();
  const rows = await sql<{ phone: string }>(`select g.phone from guests g where g.first_name = 'Linh'`);
  expect(rows[0].phone).toBe('+919876543210');
  // Next visit: the number is on file (masked), not asked again.
  await page.reload();
  await search(page, 'Linh Nguyen');
  await expect(page.getByText('We’ll send wedding updates on WhatsApp to the number ending 3210.')).toBeVisible();
  await expect(page.getByLabel('Phone number (WhatsApp)')).toHaveCount(0);
});

test('personal link opens the party directly', async ({ page }) => {
  const [{ id }] = await sql<{ id: string }>(`select id from parties where external_key = 'seed-mehta'`);
  await page.goto(`/#rsvp=${id}`);
  await expect(page.getByRole('heading', { name: 'Welcome, Mehta Family' })).toBeVisible();
  await expect(events(page)).toHaveCount(7);
});

test('read-only when RSVPs are closed', async ({ page }) => {
  await sql(`update settings set rsvp_open = false`);
  try {
    await page.reload();
    await expect(page.getByText('RSVPs are now closed. You can still look up your response.')).toBeVisible();
    await search(page, 'Raj Patel');
    await expect(page.getByRole('heading', { name: 'Hi, Patel Family' })).toBeVisible();
    await expect(page.getByText('Attending').first()).toBeVisible();
    await expect(page.getByRole('button', { name: 'Review RSVP' })).toHaveCount(0);
    await expect(page.getByText('Need to make a change? Please reach out to Nikhita & Deep directly.')).toBeVisible();
  } finally {
    await sql(`update settings set rsvp_open = true`);
  }
});

test('deadline passing mid-edit is handled on submit', async ({ page }) => {
  await search(page, 'Neha Joshi');
  for (const ev of ['Ceremony', 'Reception']) {
    await choose(page, ev, 'Neha Joshi', 'Not attending');
    await choose(page, ev, 'Amit Joshi', 'Not attending');
  }
  await page.getByRole('button', { name: 'Review RSVP' }).click();
  await sql(`update settings set rsvp_deadline = now() - interval '1 minute'`);
  try {
    await page.getByRole('button', { name: 'Submit RSVP' }).click();
    await expect(page.getByRole('alert')).toHaveText('RSVPs are now closed.');
    await expect(page.getByRole('button', { name: 'Submit RSVP' })).toHaveCount(0);
  } finally {
    await sql(`update settings set rsvp_deadline = '2027-07-16 06:59:00+00'`);
  }
});

test('retries a dropped request, then shows a friendly error', async ({ page }) => {
  let calls = 0;
  await page.route('**/rest/v1/rpc/rsvp_search', (route) => (++calls === 1 ? route.abort() : route.continue()));
  await search(page, 'Claire Dubois');
  await expect(page.getByRole('heading', { name: 'Welcome, Claire' })).toBeVisible();
  expect(calls).toBe(2);

  await page.goto('/');
  await page.route('**/rest/v1/rpc/rsvp_search', (route) => route.abort());
  await search(page, 'Claire Dubois');
  await expect(page.getByRole('alert')).toHaveText(/couldn’t reach the server/);
  await expect(page.getByRole('button', { name: 'Find my invitation' })).toBeEnabled();
});

test('keyboard only: search, choose, review', async ({ page }) => {
  await page.getByLabel('Enter your first and last name').focus();
  await page.keyboard.type('Claire Dubois');
  await page.keyboard.press('Enter');
  await expect(page.getByRole('heading', { name: 'Welcome, Claire' })).toBeFocused();
  // Tab to the first radio and pick with the keyboard.
  const first = event(page, 'Ceremony').getByRole('radio', { name: 'Attending', exact: true });
  await first.focus();
  await page.keyboard.press('Space');
  await expect(first).toBeChecked();
  await page.keyboard.press('ArrowRight');
  await expect(event(page, 'Ceremony').getByRole('radio', { name: 'Not attending' })).toBeChecked();
});

test('production bundle: loads twice safely, mounts late containers', async ({ page }) => {
  const bundle = fs.readFileSync(path.resolve(import.meta.dirname, '../dist/rsvp.js'), 'utf8');
  // Fake public hosts: "squarespace" page, "github pages" script, "supabase" API.
  // (Chrome blocks public pages from calling localhost, so the API is proxied.)
  const origin = 'http://api.test';
  await page.route('http://api.test/**', async (r) => {
    const res = await r.fetch({ url: r.request().url().replace('http://api.test', 'http://localhost:5179') });
    await r.fulfill({ response: res });
  });
  await page.route('http://cdn.test/rsvp.js', (r) => r.fulfill({ body: bundle, contentType: 'text/javascript' }));
  await page.route('http://site.test/', (r) =>
    r.fulfill({
      contentType: 'text/html',
      body: `<!doctype html><body><p id="x">page</p>
        <script src="http://cdn.test/rsvp.js" defer></script>
        <script src="http://cdn.test/rsvp.js" defer></script></body>`,
    }),
  );
  const errors: string[] = [];
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto('http://site.test/');
  // No container yet: nothing happens, nothing throws.
  expect(await page.evaluate(() => window.NDRSVP?.version)).toBe('1.0.0');
  // Squarespace's editor inserting the block later.
  await page.evaluate((o) => {
    const d = document.createElement('div');
    d.id = 'nd-rsvp';
    d.dataset.supabaseUrl = o;
    d.dataset.supabaseKey = 'dev';
    d.dataset.primary = '#123456';
    document.body.appendChild(d);
  }, origin);
  await expect(page.getByRole('heading', { name: 'RSVP' })).toHaveCount(1);
  const color = await page.getByRole('button', { name: 'Find my invitation' }).evaluate((el) => getComputedStyle(el).backgroundColor);
  expect(color).toBe('rgb(18, 52, 86)'); // data-primary override
  await page.evaluate(() => window.NDRSVP!.mountAll());
  await expect(page.getByRole('heading', { name: 'RSVP' })).toHaveCount(1);
  expect(errors.filter((e) => !/CORS|Failed to load/.test(e))).toEqual([]);
});

test('"Everyone’s attending" is a centred button that marks the whole party', async ({ page }) => {
  await search(page, 'Rajesh Patel');
  const card = page.locator('.nd-event').filter({ hasText: 'Ceremony' });
  const btn = card.getByRole('button', { name: 'Everyone’s attending' });
  await expect(btn).toBeHidden();   // just Rajesh until he says he's bringing a guest
  await page.getByRole('radiogroup', { name: 'Bringing a guest?' }).getByText('Yes', { exact: true }).click();
  await expect(btn).toBeVisible();
  const [b, c] = await Promise.all([btn.boundingBox(), card.boundingBox()]);
  expect(Math.abs(b!.x + b!.width / 2 - (c!.x + c!.width / 2))).toBeLessThan(2);   // centred
  expect(b!.height).toBeGreaterThanOrEqual(44);                                     // tappable
  await btn.click();
  await expect(card.getByRole('radio', { name: 'Attending', exact: true })).toHaveCount(2);
  for (const r of await card.getByRole('radio', { name: 'Attending', exact: true }).all()) await expect(r).toBeChecked();
});

test('"No" hides the plus-one and declines them everywhere', async ({ page }) => {
  // Earlier tests share the DB; start this party from scratch.
  await sql(`delete from responses r using invitations i, guests g, parties p where r.invitation_id = i.id and i.guest_id = g.id
    and g.party_id = p.id and p.label = 'Rajesh Patel'`);
  await sql(`update guests g set first_name = null, last_name = null from parties p where g.party_id = p.id
    and p.label = 'Rajesh Patel' and g.is_plus_one`);
  await sql(`update guests g set phone = null from parties p where g.party_id = p.id and p.label = 'Rajesh Patel'`);
  await search(page, 'Rajesh Patel');
  const group = page.getByRole('radiogroup', { name: 'Bringing a guest?' });
  await group.getByText('Yes', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Guest of Rajesh' })).toHaveCount(2);
  await group.getByText('No', { exact: true }).click();
  await expect(page.getByRole('radiogroup', { name: 'Guest of Rajesh' })).toHaveCount(0);
  await expect(page.getByText('Who are you bringing?')).toHaveCount(0);
  await choose(page, 'Ceremony', 'Rajesh Patel', 'Not attending');
  await choose(page, 'Reception', 'Rajesh Patel', 'Not attending');
  await fillPhone(page);
  await page.getByRole('button', { name: 'Review RSVP' }).click();
  await expect(page.getByRole('heading', { name: 'Review your RSVP' })).toBeFocused();
  await expect(page.getByText('Guest of Rajesh')).toHaveCount(0);   // unused plus-one not listed
  await page.getByRole('button', { name: 'Submit RSVP' }).click();
  await expect(page.getByRole('heading', { name: /Thank you/ })).toBeVisible();
  const rows = await sql(`select g.is_plus_one, r.status from responses r join invitations i on i.id = r.invitation_id
    join guests g on g.id = i.guest_id join parties p on p.id = g.party_id where p.label = 'Rajesh Patel' and g.is_plus_one`);
  expect(rows.length).toBeGreaterThan(0);
  expect(rows.every((r) => r.status === 'declined')).toBe(true);
});

test('a family can add several guests, up to its limit (created only on submit)', async ({ page }) => {
  await sql(`update settings set max_guests = 3`);
  try {
    await sql(`with p as (insert into parties (label) values ('x') returning id),
      g as (insert into guests (party_id, first_name, last_name, sort_order) select id, 'Zelda', 'Quokka', 10 from p returning id)
      insert into invitations (guest_id, event_id) select g.id, e.id from g, events e where e.slug = 'ceremony'`);
    const plusOnes = () => sql(`select g.first_name from guests g join parties p on p.id = g.party_id
      where p.label like 'Zelda Quokka%' and g.is_plus_one order by g.sort_order`);
    expect(await plusOnes()).toHaveLength(0);   // nothing added to the guest list

    await search(page, 'Zelda Quokka');
    await page.getByRole('radiogroup', { name: 'Bringing any guests?' }).getByText('Yes', { exact: true }).click();
    await expect(page.getByLabel('First name')).toBeFocused();
    await page.getByLabel('First name').fill('Otto');
    await page.getByLabel('Last name').fill('Quokka');
    const add = page.getByRole('button', { name: '+ Add another guest' });
    await add.click();
    await page.getByLabel('First name').nth(1).fill('Pia');
    await add.click();
    await page.getByLabel('First name').nth(2).fill('Remy');
    await expect(add).toHaveCount(0);   // limit of 3 reached
    await expect(page.getByText('That’s the most guests we can add here.')).toBeVisible();
    await page.getByRole('button', { name: 'Remove Remy' }).click();
    await expect(page.getByLabel('First name')).toHaveCount(2);
    await expect(add).toBeVisible();

    await event(page, 'Ceremony').getByRole('button', { name: 'Everyone’s attending' }).click();
    await page.getByRole('group', { name: /room block/ }).getByText('Yes').click();
    await fillPhone(page);
    await page.getByRole('button', { name: 'Review RSVP' }).click();
    await page.getByRole('button', { name: 'Submit RSVP' }).click();
    await expect(page.getByRole('heading', { name: /Thank you/ })).toBeVisible();
    expect(await plusOnes()).toEqual([{ first_name: 'Otto' }, { first_name: 'Pia' }]);
  } finally {
    await sql(`update settings set max_guests = 0`);
  }
});
