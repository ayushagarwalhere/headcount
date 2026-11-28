import { test, expect } from '@playwright/test';
import { headcount, tracers, tracer, journal, progress } from './headcount.mjs';

// One shopper journey: sign in, add a mug, open checkout, and pay (or abandon).
// Every fourth shopper abandons at checkout, so conversions are a subset of exposures.
async function checkout(page, t) {
  const { n, id } = tracer(t);
  const abandons = n % 4 === 0;

  progress({ tracer: id });
  // Web fonts play no part in the journey; skip the third-party fetch.
  await page.route(/fonts\.(googleapis|gstatic)\.com/, (route) => route.abort());
  await page.goto('/', { waitUntil: 'domcontentloaded' });
  await expect(page.locator('body')).toHaveAttribute('data-ready', 'true');
  await page.getByLabel('Email or username').fill(id);
  await page.getByLabel('Ship to').selectOption('GB');
  await page.getByRole('button', { name: 'Continue' }).click();

  await page.locator('[data-add="mug"]').click();
  await page.getByRole('button', { name: 'Go to checkout' }).click();

  const section = page.locator('#checkout');
  await expect(section).toBeVisible();
  const arm = await section.getAttribute('data-variant');
  progress({ tracer: id, arm });
  await expect(section).toHaveAttribute('data-events-sent', 'true');
  const paypal = page.getByRole('button', { name: /pay with paypal/i });
  if (arm === 'show-paypal') await expect(paypal).toBeVisible();
  else await expect(paypal).toBeHidden();

  if (abandons) {
    journal({ tracer: id, arm, events: {} });
    return;
  }

  if (arm === 'show-paypal') await paypal.click();
  else await page.getByRole('button', { name: 'Pay by card' }).click();

  const confirmed = page.locator('#confirmed');
  await expect(confirmed).toBeVisible();
  await expect(confirmed).toHaveAttribute('data-events-sent', 'true');
  journal({ tracer: id, arm, events: { checkout_completed: 1 } });
}

// One test per tracer. Each test gets its own browser context (fresh cookies and storage), so
// every tracer is a separate shopper, while the worker's browser is launched once, not per tracer.
for (const t of tracers()) {
  test(headcount ? `shopper checks out (tracer ${t})` : 'shopper checks out', ({ page }) => checkout(page, t));
}
