import { expect, test, type Page } from '@playwright/test';
import fs from 'node:fs';
import { sql } from './db';

const SHOTS = 'test-results/screens/';

async function signIn(page: Page, email = 'admin1@example.com') {
  await page.goto('/');
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: /Sign in/ }).click();
}

test.beforeEach(({ page }) => {
  page.on('pageerror', (e) => {
    throw e;
  });
});

test('non-admins are turned away', async ({ page }) => {
  await signIn(page, 'stranger@example.com');
  await expect(page.getByRole('alert')).toContainText('stranger@example.com isn’t authorized');
  await expect(page.getByRole('link', { name: 'Guests' })).toHaveCount(0);
});

test('dashboard shows seeded numbers', async ({ page }) => {
  await signIn(page);
  await expect(page.getByRole('heading', { name: 'RSVP tracker' })).toBeVisible();
  const [{ invited }] = await sql<{ invited: string }>(
    `select count(distinct g.id) invited from guests g join invitations i on i.guest_id = g.id join events e on e.id = i.event_id and e.is_active`);
  await expect(page.locator('.kpi').filter({ hasText: 'Invited guests' }).locator('.kpi-value')).toHaveText(invited);
  const table = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Headcount by event' }) });
  await expect(table.locator('tbody tr')).toHaveCount(7);
  await expect(page.getByRole('heading', { name: /Meal preference · Reception/ })).toBeVisible();
  await expect(page.locator('.feed li').first()).toContainText('submitted their RSVP');
  await page.screenshot({ path: SHOTS + 'dashboard.png', fullPage: true });

  const [dl] = await Promise.all([page.waitForEvent('download'), table.getByRole('button', { name: 'Export CSV' }).click()]);
  const csv = fs.readFileSync((await dl.path())!, 'utf8');
  expect(csv).toContain('Event,Date,Invited,Attending,Adults attending,Kids attending,Declined,Pending');
  expect(csv.trim().split('\n')).toHaveLength(8);
});

test('admin RSVP override is saved and logged', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Guests' }).click();
  await page.getByLabel('Search').fill('rajesh');
  await page.getByRole('button', { name: 'Rajesh Patel', exact: true }).click();
  await page.getByLabel('Rajesh Patel RSVP for Ceremony').selectOption('attending');
  await expect(page.getByText('RSVP updated')).toBeVisible();
  const rows = await sql(`select r.status, r.source from responses r join invitations i on i.id = r.invitation_id
    join guests g on g.id = i.guest_id join events e on e.id = i.event_id where g.first_name = 'Rajesh' and e.slug = 'ceremony'`);
  expect(rows).toEqual([{ status: 'attending', source: 'admin' }]);
  const log = await sql(`select actor from activity_log where action = 'admin_edit'`);
  expect(log).toEqual([{ actor: 'admin1@example.com' }]);
  await page.screenshot({ path: SHOTS + 'guests-expanded.png', fullPage: true });

  await page.getByRole('link', { name: 'Dashboard' }).click();
  await expect(page.locator('.feed li').first()).toContainText('admin1@example.com set Rajesh Patel → attending (Ceremony)');
});

test('add a party, edit a guest, add a plus-one, invite all', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Guests' }).click();
  await page.getByRole('button', { name: 'Add family' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Person 1 first name').fill('Tara');
  await dlg.getByLabel('Person 1 last name').fill('Tester');
  await expect(dlg.getByText('Will appear as Tara Tester')).toBeVisible();
  // A second person inherits the surname; the family name follows.
  await dlg.getByRole('button', { name: '+ Add another person' }).click();
  await expect(dlg.getByLabel('Person 2 last name')).toHaveValue('Tester');
  await dlg.getByLabel('Person 2 first name').fill('Tom');
  await expect(dlg.getByText('Will appear as Tara & Tom Tester')).toBeVisible();
  await dlg.getByRole('button', { name: 'Remove person 2' }).click();
  await dlg.getByLabel('Haldi').uncheck();
  await dlg.getByRole('button', { name: 'Add family' }).click();
  await expect(page.getByText('Tara Tester added')).toBeVisible();

  // The new party opens expanded.
  await page.getByLabel('Last name for Tara Tester').fill('Testerson');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Guest saved')).toBeVisible();
  await page.getByRole('button', { name: 'Add +1' }).click();
  await expect(page.getByText('Plus-one added')).toBeVisible();
  await expect(page.getByLabel('Guest of Tara RSVP for Ceremony')).toBeVisible();
  // Plus-one inherits host's invitations (not Haldi).
  await expect(page.getByLabel('Guest of Tara invited to Haldi')).not.toBeChecked();
  await page.locator('th').filter({ hasText: /^Haldi/ }).getByRole('button', { name: 'invite all' }).click();
  await expect(page.getByLabel('Guest of Tara invited to Haldi')).toBeChecked();
  await expect(page.getByLabel('Tara Testerson invited to Haldi')).toBeChecked();

  // Adding people renames the family automatically.
  await page.getByLabel('First name', { exact: true }).fill('Tim');
  await page.getByRole('button', { name: '+ Add person' }).click();
  await expect(page.getByText('Tim added')).toBeVisible();
  await expect(page.getByLabel('Tim Testerson invited to Ceremony')).toBeChecked();
  await expect(page.getByLabel('Tim Testerson invited to Haldi')).toBeChecked();
  await expect(page.getByRole('button', { name: 'Tara & Tim Testerson', exact: true })).toBeVisible();
});

test('CSV import: preview, errors block, then import', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Guests' }).click();
  await page.getByRole('button', { name: 'Import CSV' }).click();
  const dlg = page.getByRole('dialog');

  const [tpl] = await Promise.all([page.waitForEvent('download'), dlg.getByRole('button', { name: 'Download template' }).click()]);
  expect(fs.readFileSync((await tpl.path())!, 'utf8')).toContain('party_key,party_label,side');

  const bad = 'party_key,party_label,first_name,last_name,events\nnew-fam,New Family,Ana,Lopez,ceremony;nope\n';
  await dlg.locator('input[type=file]').setInputFiles({ name: 'bad.csv', mimeType: 'text/csv', buffer: Buffer.from(bad) });
  await expect(dlg.getByText('unknown event: nope')).toBeVisible();
  await expect(dlg.getByRole('button', { name: /^Import/ })).toBeDisabled();

  const good = [
    'Party Key,Party Label,Side,Tags,First Name,Last Name,Email,Is Child,Plus One,Events',
    'new-fam,"The Lopez Family",bride,"family;cousins",Ana,López,ana@example.org,no,yes,ceremony;reception',
    'new-fam,,,,Leo,López,,yes,no,ceremony;reception',
  ].join('\n');
  await dlg.locator('input[type=file]').setInputFiles({ name: 'good.csv', mimeType: 'text/csv', buffer: Buffer.from(good) });
  await expect(dlg.getByText('Preview: nothing has been saved yet.')).toBeVisible();
  await expect(dlg.getByText('2 new guests, 0 updated, 1 plus-ones added')).toBeVisible();
  expect(await sql(`select 1 from parties where external_key = 'new-fam'`)).toHaveLength(0);
  await page.screenshot({ path: SHOTS + 'import.png' });
  await dlg.getByRole('button', { name: 'Import 2 rows' }).click();
  await expect(page.getByText('Imported 2 rows')).toBeVisible();
  await page.getByLabel('Search').fill('lopez');
  await expect(page.getByRole('button', { name: 'Ana & Leo López', exact: true })).toBeVisible();
  const g = await sql<{ n: string }>(`select count(*) n from guests g join parties p on p.id = g.party_id where p.external_key = 'new-fam'`);
  expect(g[0].n).toBe('3');
});

test('CSV export has a column per event and per question', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Guests' }).click();
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Export CSV' }).click()]);
  const csv = fs.readFileSync((await dl.path())!, 'utf8');
  const [header] = csv.split('\r\n');
  for (const col of ['RSVP: Haldi', 'RSVP: Reception', 'Meal preference (Reception)', 'Arrival date', 'events']) expect(header).toContain(col);
  const [{ n }] = await sql<{ n: string }>(`select count(*) n from guests`);
  expect(csv.trim().split('\r\n')).toHaveLength(Number(n) + 1);
  expect(csv).toContain('Sofía'); // UTF-8 preserved
});

test('follow-up list shows only parties still to respond', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Guests' }).click();
  await page.getByRole('tab', { name: /Follow-up/ }).click();
  await expect(page.getByRole('cell', { name: /Rajesh Patel/ })).toBeVisible();
  await expect(page.getByRole('cell', { name: /Shah Family/ })).toHaveCount(0);
  await expect(page.getByRole('button', { name: /Copy \d+ emails/ })).toBeEnabled();

  // WhatsApp: a wa.me link with the reminder (and their RSVP link) typed in.
  await sql(`update settings set rsvp_page_url = 'https://example.com/rsvp'`);
  await sql(`update guests set phone = '(555) 010-2222' where first_name = 'Rajesh'`);
  await page.reload();
  await page.getByRole('tab', { name: /Follow-up/ }).click();
  const wa = page.getByRole('link', { name: 'WhatsApp Rajesh Patel' });
  const href = (await wa.getAttribute('href'))!;
  expect(href).toMatch(/^https:\/\/wa\.me\/15550102222\?text=/);
  const text = decodeURIComponent(href.split('text=')[1]);
  expect(text).toMatch(/^Hi Rajesh! Just a reminder to RSVP/);
  expect(text).toMatch(/https:\/\/example\.com\/rsvp#rsvp=[0-9a-f-]{36}$/);
  await expect(page.getByRole('row', { name: /Rajesh Patel/ }).getByText('No phone')).toHaveCount(0);

  // Phone contacts file for a WhatsApp broadcast list.
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Phone contacts (.vcf)' }).click()]);
  const vcf = fs.readFileSync((await dl.path())!, 'utf8');
  expect(vcf).toContain('BEGIN:VCARD');
  expect(vcf).toContain('FN:Rajesh Patel\r\nTEL;TYPE=CELL:+15550102222');
  expect(vcf.charCodeAt(0)).not.toBe(0xfeff);
});

test('events: edit time in venue timezone, reorder, hide', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Events' }).click();
  await page.getByRole('row', { name: /Sangeet/ }).getByRole('button', { name: 'Edit' }).click();
  await page.getByLabel(/Starts/).fill('2027-10-01T19:30');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Event saved')).toBeVisible();
  const [{ starts_at }] = await sql<{ starts_at: Date }>(`select starts_at from events where slug = 'sangeet'`);
  expect(starts_at.toISOString()).toBe('2027-10-02T02:30:00.000Z'); // 7:30 PM in Los Cabos (UTC-7)

  await page.getByRole('button', { name: 'Move Mehndi up' }).click();
  await expect(page.locator('tbody tr').first()).toContainText('Mehndi');

  await page.getByRole('row', { name: /Pithi/ }).getByRole('button', { name: 'Hide' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Hide event' }).click();
  await expect(page.getByRole('row', { name: /Pithi/ })).toContainText('Hidden');

  // Deleting an event with RSVPs is refused with a helpful message.
  await page.getByRole('button', { name: 'Delete Haldi' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(page.getByText('Deactivate it instead of deleting it')).toBeVisible();
  await sql(`update events set is_active = true where slug = 'pithi'`);
});

test('questions: add with live preview; answered questions get deactivated not deleted', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Questions' }).click();
  await page.getByRole('button', { name: 'Add question' }).click();
  const dlg = page.getByRole('dialog');
  await dlg.getByLabel('Question', { exact: true }).fill('Need airport transfer?');
  await dlg.getByLabel('Answer type').selectOption('single_select');
  await dlg.getByRole('textbox', { name: 'Option 1' }).fill('Yes, arriving SJD');
  await dlg.getByRole('textbox', { name: 'Option 2' }).fill('No thanks');
  // Preview is the real widget renderer (inside Shadow DOM).
  await expect(dlg.locator('.preview-host').getByText('Need airport transfer?')).toBeVisible();
  await expect(dlg.locator('.preview-host').getByText('Yes, arriving SJD')).toBeVisible();
  await page.screenshot({ path: SHOTS + 'question-editor.png' });
  await dlg.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Question added')).toBeVisible();
  expect(await sql(`select options from questions where label = 'Need airport transfer?'`)).toEqual([{ options: ['Yes, arriving SJD', 'No thanks'] }]);

  await page.getByRole('button', { name: 'Delete “Meal preference”' }).click();
  await expect(page.getByText(/answers would be lost/)).toBeVisible();
  await page.getByRole('dialog').getByRole('button', { name: 'Deactivate' }).click();
  await expect(page.getByRole('row', { name: /Meal preference/ })).toContainText('Hidden');
  await sql(`update questions set is_active = true where label = 'Meal preference'`);
});

test('settings: close RSVPs and manage admins', async ({ page }) => {
  await signIn(page);
  await page.getByRole('link', { name: 'Settings' }).click();
  await page.getByRole('button', { name: 'Close RSVPs' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Close RSVPs' }).click();
  await expect(page.locator('.pill')).toHaveText('Closed');
  expect(await sql(`select rsvp_open from settings`)).toEqual([{ rsvp_open: false }]);
  await page.getByRole('button', { name: 'Open RSVPs' }).click();
  await expect(page.locator('.pill')).toHaveText('Open');

  await page.getByLabel('RSVP deadline (America/Mazatlan)').fill('2027-08-01T23:59');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByText('Settings saved')).toBeVisible();
  const [{ rsvp_deadline }] = await sql<{ rsvp_deadline: Date }>(`select rsvp_deadline from settings`);
  expect(rsvp_deadline.toISOString()).toBe('2027-08-02T06:59:00.000Z');

  await page.getByLabel('New admin email').fill('Partner@Example.com');
  await page.getByRole('button', { name: 'Add admin' }).click();
  await expect(page.getByText('partner@example.com', { exact: true })).toBeVisible();
  await page.getByRole('listitem').filter({ hasText: 'partner@example.com' }).getByRole('button', { name: 'Remove' }).click();
  await page.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
  await expect(page.getByText('partner@example.com', { exact: true })).toHaveCount(0);
});

test('email: setup, confirmation preview, campaign with daily budget', async ({ page }) => {
  await sql(`delete from email_outbox; delete from email_campaigns; update settings set email_from = null, daily_email_limit = 100, daily_email_reserve = 20`);
  await signIn(page);
  await page.getByRole('link', { name: 'Email' }).click();
  await expect(page.getByText('Email isn’t set up yet.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Send queued now' })).toBeDisabled();

  await page.getByRole('tab', { name: 'Setup' }).click();
  await page.getByLabel('From address').fill('rsvp@example.com');
  await page.getByLabel('Daily sending limit').fill('12');
  await page.getByLabel('Kept free for confirmations').fill('4');
  await page.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByText('Email settings saved')).toBeVisible();
  await expect(page.getByText('Email isn’t set up yet.')).toHaveCount(0);

  // Confirmation preview uses the same renderer as the edge function.
  await page.getByRole('tab', { name: 'Confirmation email' }).click();
  const conf = page.frameLocator('iframe[title="Confirmation preview"]');
  await expect(conf.getByText('Here’s what we have for you')).toBeVisible();
  await page.getByLabel('Opening message (optional)').fill('Namaste {{first_names}}! **Thank you.**');
  await expect(conf.getByText('Namaste')).toBeVisible();
  await expect(conf.getByText(/^Dear /)).toHaveCount(0);
  await expect(conf.locator('strong', { hasText: 'Thank you.' })).toBeVisible();
  await page.getByRole('combobox', { name: 'Preview as' }).selectOption({ label: 'Shah Family' });
  await expect(conf.getByText('Meal preference: Vegetarian').first()).toBeVisible();
  await page.screenshot({ path: SHOTS + 'email-confirmation.png', fullPage: true });

  // Compose to parties who haven't started.
  await page.getByRole('tab', { name: 'Compose' }).click();
  await page.getByLabel('RSVP status').selectOption('pending');
  const [{ n: pendingWithEmail }] = await sql<{ n: string }>(`
    -- same recipient rule as private.party_recipient(): override, else first named guest's email
    with r as (select distinct on (p.id) coalesce(nullif(p.confirmation_email, ''), g.email) addr
               from parties p join guests g on g.party_id = p.id and not g.is_plus_one and g.email is not null
               where not exists (select 1 from guests g2 join invitations i on i.guest_id = g2.id
                                 join responses x on x.invitation_id = i.id where g2.party_id = p.id)
               order by p.id, g.sort_order, g.created_at)
    select count(distinct addr) n from r`);
  await expect(page.getByRole('button', { name: `Queue ${pendingWithEmail} emails` })).toBeEnabled();
  const pv = page.frameLocator('iframe[title="Email preview"]');
  await expect(pv.getByText('We haven’t received your RSVP yet.')).toBeVisible();
  await expect(pv.getByRole('link', { name: 'Open your RSVP' })).toHaveAttribute('href', /#rsvp=/);
  await page.screenshot({ path: SHOTS + 'email-compose.png', fullPage: true });

  await page.getByRole('button', { name: 'Send me a test' }).click();
  await expect(page.getByText('Test queued to admin1@example.com')).toBeVisible();
  await expect.poll(() => sql(`select status from email_outbox where to_email = 'admin1@example.com'`)).toEqual([{ status: 'sent' }]);

  await page.getByLabel('Campaign name (only you see this)').fill('Reminder 1');
  await page.getByRole('button', { name: /^Queue \d+ emails$/ }).click();
  await expect(page.getByRole('dialog')).toContainText('over about');
  await page.getByRole('dialog').getByRole('button', { name: 'Queue emails' }).click();
  await expect(page.getByText('Emails queued')).toBeVisible();

  // Limit 12, 1 test already sent, 4 kept for confirmations → 7 bulk go out today.
  await expect.poll(() => sql<{ n: string }>(`select count(*) n from email_outbox o join email_campaigns c on c.id = o.campaign_id
                                               where c.name = 'Reminder 1' and o.status = 'sent'`)).toEqual([{ n: '7' }]);
  await page.reload();
  await page.getByRole('tab', { name: /Campaigns/ }).click();
  await expect(page.getByRole('row', { name: /Reminder 1/ })).toContainText(`7 of ${pendingWithEmail}`);
  await page.screenshot({ path: SHOTS + 'email-campaigns.png', fullPage: true });

  // The local mail catcher got the real rendered HTML.
  const caught = await page.request.get('/dev/mail');
  expect(await caught.text()).toContain('A note from Nikhita');
  await sql(`update settings set email_from = null, daily_email_limit = 100, daily_email_reserve = 20`);
});

test.describe('phone layout', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test('every page fits the screen; bottom tabs and More sheet navigate', async ({ page }) => {
    await signIn(page);
    for (const r of ['dashboard', 'guests', 'events', 'questions', 'email', 'settings']) {
      await page.goto(`/#/${r}`);
      await page.locator('main h1').first().waitFor();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      expect(overflow, `${r} scrolls sideways`).toBeLessThanOrEqual(0);
    }
    const tabs = page.getByRole('navigation', { name: 'Main (mobile)' });
    await tabs.getByRole('link', { name: 'Guests' }).tap();
    await expect(page.getByRole('heading', { name: 'Guests', level: 1 })).toBeVisible();
    await tabs.getByRole('button', { name: 'More' }).tap();
    await page.getByRole('menuitem', { name: 'Settings' }).tap();
    await expect(page.getByRole('heading', { name: 'Settings', level: 1 })).toBeVisible();
    await expect(page.getByRole('menu')).toHaveCount(0);
    // Opening a party keeps the page within the screen.
    await page.goto('/#/guests');
    await page.getByRole('button', { name: 'Rajesh Patel', exact: true }).tap();
    await expect(page.getByLabel('Side', { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
});
