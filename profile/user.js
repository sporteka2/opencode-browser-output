user_pref("toolkit.legacyUserProfileCustomizations.stylesheets", true);
user_pref("extensions.activeThemeID", "firefox-compact-light@mozilla.org");
user_pref("layout.css.prefers-color-scheme", 1);
user_pref("devtools.theme", "light");
user_pref("zoom.siteSpecific", false);
user_pref("network.protocol-handler.external.opencode-open", true);
user_pref("network.protocol-handler.app.opencode-open", "/home/user/.local/bin/opencode-open-url");
user_pref("network.protocol-handler.warn-external.opencode-open", false);
user_pref("widget.gtk.overlay-scrollbars.enabled", false);

// Never restore a previous session. After an unclean exit (e.g. the X server
// restarted) Firefox would re-open the old output windows and the new window
// with the current URL could be hidden among them; the launcher then mistook
// the restored windows for the new one. Each launch must show exactly one
// window: the page it was asked to open.
user_pref("browser.sessionstore.restore_on_startup", false);
user_pref("browser.sessionstore.resume_from_crash", false);
user_pref("browser.startup.page", 0);

// Skip the first-run import/welcome flow so a launch produces a window
// immediately instead of sitting on the welcome page for ~30s.
user_pref("browser.aboutwelcome.enabled", false);
user_pref("browser.rights.3.shown", true);
user_pref("browser.startup.homepage_override.mstone", "ignore");
user_pref("browser.startup.homepage_override.buildID", "ignore");
user_pref("datareporting.policy.firstRunURL", "");
user_pref("datareporting.policy.dataSubmissionEnabled", false);
user_pref("toolkit.telemetry.enabled", false);
