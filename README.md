# King Soopers food coupon clipper

Clips every **food** digital coupon at https://www.kingsoopers.com/savings/cl/coupons/ by driving the
[Playwright MCP server](https://github.com/microsoft/playwright-mcp) (`@playwright/mcp`) from a small Node MCP client.
No LLM is involved, so a run costs nothing and does the same thing every time.

## Run

```bash
npm install
npm run preview          # dry run: lists what would be clipped (no sign-in needed)
npm run clip             # sign in and clip
```

A real Chrome window opens. If you aren't already signed in, the app asks for your email and password in the
terminal (the password is hidden) and types them into the Kroger sign-in form. Leave the email blank to sign in
yourself in the browser window. If Kroger asks for a verification code or captcha, complete it in the window; the
app waits up to 5 minutes.

You can also pass credentials through the environment: `KS_EMAIL=... KS_PASSWORD=... npm run clip`.

Flags: `--manual-login`, `--delay <ms>` (base pause between clips, default 1500).

## What counts as food

Each coupon card carries its departments (`data-category`). A coupon is clipped when:

- it has at least one food department: Bakery, Baking Goods, Beverages, Breakfast, Candy, Canned & Packaged,
  Condiment & Sauces, Dairy, Deli, Frozen, International, Meat & Seafood, Pasta, Produce, Snacks,
  Adult Beverage, or its only department is Natural & Organic
- it is **not** tagged Pet Care
- its description doesn't match the non-food keyword list (dog, cat, detergent, diaper, ...) or the
  medicine/tobacco keyword list (tablets, caplets, ibuprofen, cough, cigarette, nicotine, ...)

Medicine and tobacco are never clipped. Coupons that are **already clipped** and are tagged Health or Tobacco
(with no food department) or match the medicine/tobacco keywords are **unclipped** at the start of each run, to
free up room under the site's clip limit. The site mis-tags some foods (candy, Pillsbury, snack bars) as Tobacco
or Health; those also carry a food department, so they are kept.

Store-wide offers are always clipped regardless of department: points multipliers ("4X Points on ...",
"Get 4x POINTS") and order discounts ("$20 off Your First Pickup or Delivery Order ...").

Skipped: Health, Tobacco, Pet Care, Cleaning Products, Personal Care, Beauty, Baby, Gift Cards, Hardware, Home Decor, Sporting Goods, General.
Change the lists at the top of `clip.mjs`.

## Files

- `.browser-profile/`: the persistent Chrome profile. It keeps you signed in between runs. Delete it to sign out.
- `runs/*.json`: a log of every run, with what was clipped, unclipped, skipped, or failed.
