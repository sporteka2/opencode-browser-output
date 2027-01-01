# Project instructions

## Browser tests

Browser tests and browser automation run on Selenium with Firefox (`selenium-webdriver` + geckodriver) — not Playwright, not Puppeteer, and Chromium/Chrome is not the default browser. If a test genuinely needs a capability Firefox's WebDriver does not have yet (currently the virtual WebAuthn authenticator for passkey ceremonies, mozilla/geckodriver#2262), use Chromium only for that test through Selenium + CDP; as soon as Firefox supports it, switch that test back to Firefox and drop Chromium.

## Git workflow: trunk-based

The only long-lived branch is the default branch (`main`/`master`); it is protected and receives changes only through a pull request. Each change goes through a short-lived branch (`feature/...`, `fix/...`, `docs/...`) created from the current `origin/<default>`: one task per branch, rebased on the default branch before the PR, Conventional Commits. CI (and review when a reviewer is available) must pass before merge; prefer squash or rebase merge for a linear history. Delete the branch after merge. Never push directly to the default branch and never force-push a shared branch.
