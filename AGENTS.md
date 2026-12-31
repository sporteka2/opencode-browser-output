# Project instructions

## Browser tests

Browser tests and browser automation run on Selenium with Firefox (`selenium-webdriver` + geckodriver) — not Playwright, not Puppeteer, and Chromium/Chrome is not the default browser. If a test genuinely needs a capability Firefox's WebDriver does not have yet (currently the virtual WebAuthn authenticator for passkey ceremonies, mozilla/geckodriver#2262), use Chromium only for that test through Selenium + CDP; as soon as Firefox supports it, switch that test back to Firefox and drop Chromium.
