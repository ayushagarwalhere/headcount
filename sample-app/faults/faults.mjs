// The planted faults. Each one is a small, plausible pull request that silently stops Flagsmith
// from counting the experiment, one per cause in Flagsmith's own troubleshooting list
// (docs: experimentation/run-an-experiment, "Troubleshooting"), plus one Headcount cannot catch.
//
// `node faults/make-patches.mjs` turns these edits into faults/<id>.patch.

export const FAULTS = [
  {
    id: 'event-name-case',
    cause: 'event-name',
    title: 'Use camelCase for analytics event names',
    doc: 'Event names match your metrics exactly, including case.',
    edits: [
      ['public/lib/store.mjs', "export const CONVERSION_EVENT = 'checkout_completed';", "export const CONVERSION_EVENT = 'checkoutCompleted';"],
    ],
  },
  {
    id: 'paypal-only-event-name',
    cause: 'event-name',
    title: 'Report PayPal orders with their own completion event',
    doc: 'Event names match your metrics exactly, including case (here in one arm only).',
    edits: [
      [
        'public/app.mjs',
        '  flagsmith.trackEvent(CONVERSION_EVENT);\n',
        "  // PayPal orders report their own completion event for the PayPal dashboard.\n  flagsmith.trackEvent(method === 'paypal' ? 'checkoutCompleted' : CONVERSION_EVENT);\n",
      ],
    ],
  },
  {
    id: 'logout-before-conversion',
    cause: 'unidentified',
    title: 'Forget the shopper as soon as the order is placed',
    doc: 'The user is identified.',
    edits: [
      [
        'public/app.mjs',
        '  const order = await res.json();\n  flagsmith.trackEvent(CONVERSION_EVENT);',
        '  const order = await res.json();\n  // Shared in-store tablets: forget the shopper as soon as the order is placed.\n  await flagsmith.logout();\n  flagsmith.trackEvent(CONVERSION_EVENT);',
      ],
    ],
  },
  {
    id: 'identify-at-checkout',
    cause: 'identified-late',
    title: 'Identify the shopper lazily, at checkout',
    doc: 'The user is identified (before the experiment flag is read).',
    edits: [
      [
        'public/app.mjs',
        '  // Identify before any experiment flag is read, so the exposure carries the identity.\n  await flagsmith.identify(state.shopper.id, shopperTraits(state.shopper));\n',
        '  // Identify lazily at checkout so signing in stays instant.\n',
      ],
      [
        'public/app.mjs',
        '  const methods = paymentMethods(flag);\n',
        '  const methods = paymentMethods(flag);\n  await flagsmith.identify(state.shopper.id, shopperTraits(state.shopper));\n',
      ],
    ],
  },
  {
    id: 'variation-without-key',
    cause: 'unkeyed-variation',
    title: 'Re-export the experiment after the variation was recreated through the API',
    doc: 'Every variation of the flag has a label.',
    edits: [
      ['.headcount/experiment.json', '{ "key": "show-paypal", "value": "show-paypal" }', '{ "key": null, "value": "show-paypal" }'],
      ['.headcount/experiment.json', '"split": { "show-paypal": 50 }', '"split": { "value:show-paypal": 50 }'],
    ],
  },
  {
    id: 'rename-country-trait',
    cause: 'outside-rollout',
    title: 'Rename the country trait to shipping_country',
    doc: 'The identity is inside the experiment\'s rollout (and its audience).',
    edits: [
      ['public/lib/store.mjs', '  return { country: shopper.country };', '  return { shipping_country: shopper.country };'],
      ['tests/unit/store.test.mjs', "{ country: 'GB' });", "{ shipping_country: 'GB' });"],
    ],
  },
  {
    id: 'drop-explicit-flush',
    cause: 'not-flushed',
    title: 'Let the SDK batch events on its own timer',
    doc: 'Buffered events were sent before your application exited.',
    edits: [
      ['public/app.mjs', '  // Send the exposure now, so a shopper who abandons checkout is still counted.\n  await flagsmith.flushEvents();\n', ''],
      ['public/app.mjs', '  // Send the conversion before the shopper can close the tab.\n  await flagsmith.flushEvents();\n', ''],
    ],
  },
  {
    id: 'server-side-conversion-seconds',
    cause: 'timestamp',
    title: 'Record the conversion on the server, where ad blockers cannot drop it',
    doc: 'Event timestamps are within the accepted window.',
    edits: [
      ['public/app.mjs', '  const order = await res.json();\n  flagsmith.trackEvent(CONVERSION_EVENT);\n', '  const order = await res.json();\n'],
      [
        'server.mjs',
        "let orderSeq = 1000;\n",
        "let orderSeq = 1000;\n\n// Record the conversion from the server, where ad blockers cannot drop it.\nasync function recordConversion(identifier) {\n  await fetch(`${FLAGSMITH_URL}/api/v1/events`, {\n    method: 'POST',\n    headers: { 'content-type': 'application/json', 'X-Environment-Key': ENV_KEY },\n    body: JSON.stringify({\n      events: [{ event: 'checkout_completed', identifier, timestamp: Math.floor(Date.now() / 1000) }],\n    }),\n  });\n}\n",
      ],
      [
        'server.mjs',
        '    orderSeq += 1;\n',
        '    orderSeq += 1;\n    await recordConversion(order.shopper).catch(() => {});\n',
      ],
    ],
  },
  {
    id: 'receipt-image-on-event',
    cause: 'batch-size',
    title: 'Attach the receipt image to checkout_completed for the analytics team',
    doc: 'A batch over 2 MiB is rejected whole.',
    edits: [
      [
        'public/app.mjs',
        '  flagsmith.trackEvent(CONVERSION_EVENT);\n',
        '  flagsmith.trackEvent(CONVERSION_EVENT, { value: receiptImage(order) });\n',
      ],
      [
        'public/app.mjs',
        '// ---- rendering -----------------------------------------------------------\n',
        "// A photo of the packed order, so analytics can show what was bought.\n// (Random pixels stand in for the camera image in this sample.)\nfunction receiptImage(order) {\n  const canvas = document.createElement('canvas');\n  canvas.width = 900;\n  canvas.height = 900;\n  const ctx = canvas.getContext('2d');\n  const img = ctx.createImageData(900, 900);\n  for (let i = 0; i < img.data.length; i++) img.data[i] = i % 4 === 3 ? 255 : Math.random() * 256;\n  ctx.putImageData(img, 0, 0);\n  ctx.fillText(order.number, 20, 40);\n  return canvas.toDataURL('image/png');\n}\n\n// ---- rendering -----------------------------------------------------------\n",
      ],
    ],
  },
  // ---- faults that leave no mark lint can read ----
  // Each one is the same class of bug as a fault above, written so the broken part only exists
  // at run time: a name read from a data file, an identify() in another module that runs too
  // late, a close() on a shutdown path the process never takes, a trait value changed in flight.
  // The server-side ones run through the checkout API (local evaluation, HTTP driver).
  {
    id: 'server-event-names-from-config',
    cause: 'event-name',
    driver: 'http',
    title: 'Read server-side analytics event names from the tracking plan file',
    doc: 'Event names match your metrics exactly, including case (the name is read from a JSON file at run time).',
    edits: [
      ['service/events.json', '', '{\n  "checkout": {\n    "completed": "checkout.completed"\n  }\n}\n'],
      ['service/checkout-api.mjs', "import http from 'node:http';\n", "import http from 'node:http';\nimport { readFileSync } from 'node:fs';\n"],
      [
        'service/checkout-api.mjs',
        "import { PAYPAL_FLAG, CONVERSION_EVENT, paymentMethods } from '../public/lib/store.mjs';\n",
        "import { PAYPAL_FLAG, paymentMethods } from '../public/lib/store.mjs';\n\n// Event names come from the data team's tracking plan, so they can rename one without a code change.\nconst EVENTS = JSON.parse(readFileSync(new URL('./events.json', import.meta.url), 'utf8'));\n",
      ],
      ['service/checkout-api.mjs', '        flagsmith.trackEvent(CONVERSION_EVENT, { identifier: user });\n', '        flagsmith.trackEvent(EVENTS.checkout.completed, { identifier: user });\n'],
      // The PR updates the unit test it breaks, as a real one would.
      ['tests/unit/checkout-api.test.mjs', "[['trackEvent', CONVERSION_EVENT, { identifier: 'u1' }]]", "[['trackEvent', 'checkout.completed', { identifier: 'u1' }]]"],
    ],
  },
  {
    id: 'server-close-in-exit-hook',
    cause: 'not-flushed',
    driver: 'http',
    title: 'Batch server events every five minutes and flush them in one exit hook',
    doc: 'Buffered events were sent before your application exited (close() is called, on a path the process never takes).',
    edits: [
      ['service/checkout-api.mjs', '      flushInterval: 10_000,\n', '      // One batch every five minutes; the exit hook sends whatever is left.\n      flushInterval: 300_000,\n'],
      [
        'service/checkout-api.mjs',
        "  const shutdown = async () => {\n    await stop();\n    process.exit(0);\n  };\n  process.on('SIGTERM', shutdown);\n  process.on('SIGINT', shutdown);\n",
        "  // One place for shutdown work, whichever way the process ends.\n  process.on('exit', () => stop());\n",
      ],
    ],
  },
  {
    id: 'server-country-lowercase',
    cause: 'outside-rollout',
    driver: 'http',
    title: 'Quote shipping on the checkout options, with country codes in lower case',
    doc: "The identity is inside the experiment's rollout (and its audience): the trait is set, with a value the segment does not match.",
    edits: [
      [
        'service/checkout-api.mjs',
        'const json = (res, status, body) => {\n',
        "// Shipping rates are keyed by lower-case country code, so codes are normalised on the way in.\nconst SHIPPING_PENCE = { gb: 495, us: 1295, de: 895 };\nconst normaliseCountry = (code) => (code ?? 'GB').trim().toLowerCase();\n\nconst json = (res, status, body) => {\n",
      ],
      ['service/checkout-api.mjs', "        const country = url.searchParams.get('country') ?? 'GB';\n", "        const country = normaliseCountry(url.searchParams.get('country'));\n"],
      [
        'service/checkout-api.mjs',
        "        return json(res, 200, { variant: methods.includes('paypal') ? 'show-paypal' : 'control', methods });\n",
        "        return json(res, 200, { variant: methods.includes('paypal') ? 'show-paypal' : 'control', methods, shipping: SHIPPING_PENCE[country] ?? null });\n",
      ],
      // The PR updates the unit test it breaks, as a real one would.
      ['tests/unit/checkout-api.test.mjs', "{ variant: 'show-paypal', methods: ['card', 'paypal'] });", "{ variant: 'show-paypal', methods: ['card', 'paypal'], shipping: 1295 });"],
      ['tests/unit/checkout-api.test.mjs', "'u2', { country: 'GB' }]);", "'u2', { country: 'gb' }]);"],
      ['tests/unit/checkout-api.test.mjs', "'u1', { country: 'US' }]);", "'u1', { country: 'us' }]);"],
    ],
  },
  {
    id: 'identify-on-first-order',
    cause: 'identified-late',
    title: 'Create Flagsmith identities only for shoppers who place an order',
    doc: 'The user is identified (before the experiment flag is read; here identify() moved to another module).',
    edits: [
      [
        'public/lib/session.mjs',
        '',
        "// Flagsmith identities are billed, so a shopper becomes one only once they place an order.\nimport { shopperTraits } from './store.mjs';\n\nlet identified = null;\n\n/** Identify the shopper once per page; later calls reuse the first one. */\nexport function identifyShopper(flagsmith, shopper) {\n  identified ??= flagsmith.identify(shopper.id, shopperTraits(shopper));\n  return identified;\n}\n",
      ],
      ['public/app.mjs', "} from '/lib/store.mjs';\n", "} from '/lib/store.mjs';\nimport { identifyShopper } from '/lib/session.mjs';\n"],
      [
        'public/app.mjs',
        '  // Identify before any experiment flag is read, so the exposure carries the identity.\n  await flagsmith.identify(state.shopper.id, shopperTraits(state.shopper));\n',
        '  // The shopper becomes a Flagsmith identity at their first order (lib/session.mjs).\n',
      ],
      [
        'public/app.mjs',
        '  const order = await res.json();\n  flagsmith.trackEvent(CONVERSION_EVENT);\n',
        '  const order = await res.json();\n  await identifyShopper(flagsmith, state.shopper);\n  flagsmith.trackEvent(CONVERSION_EVENT);\n',
      ],
    ],
  },
  {
    id: 'consent-gate-germany',
    cause: null, // the negative result: Headcount is expected to pass this one
    title: 'Wait for consent before identifying shoppers in Germany',
    doc: 'Not catchable here: the tests only ship to GB, so the broken path never runs in CI.',
    edits: [
      [
        'public/app.mjs',
        '  await flagsmith.identify(state.shopper.id, shopperTraits(state.shopper));\n  render();',
        "  // German shoppers are identified once they accept analytics cookies.\n  if (country !== 'DE') await flagsmith.identify(state.shopper.id, shopperTraits(state.shopper));\n  render();",
      ],
    ],
  },
];
