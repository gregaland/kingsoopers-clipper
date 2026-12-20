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

## Environment variables

| Variable | Required | Description |
| --- | --- | --- |
| `KS_EMAIL` | no | Kroger account email. If set, the email prompt is skipped. |
| `KS_PASSWORD` | no | Kroger account password. If set, the password prompt is skipped. |

If either is unset, the app prompts for it in the terminal. With both set, the run is non-interactive
(unless Kroger asks for a verification code or captcha).

One-off:

```bash
KS_EMAIL=you@example.com KS_PASSWORD='your-password' npm run clip
```

### Example wrapper script

To keep credentials out of your shell history, put them in a small script, one per account (for example
`me.sh`). Don't commit it: `greg.sh` and `mom.sh` are already in `.gitignore`, so add any new script name there too.

```bash
#!/usr/bin/env bash
# me.sh - clip coupons for one account
set -euo pipefail
cd "$(dirname "$0")"

export KS_EMAIL='you@example.com'
export KS_PASSWORD='your-password'

npm run clip -- "$@"      # extra flags pass through, e.g. ./me.sh --delay 2500
```

```bash
chmod +x me.sh
./me.sh                   # clip
./me.sh --dry-run         # preview only
```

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
