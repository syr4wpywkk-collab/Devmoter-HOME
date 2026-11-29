// Applies the saved theme before first paint. Reads only the non-sensitive preference record.
(function () {
  try {
    var prefs = JSON.parse(localStorage.getItem("devmoter-home:preferences") || "{}");
    if (prefs.theme === "light" || prefs.theme === "dark") document.documentElement.dataset.theme = prefs.theme;
    if (prefs.locale === "en" || prefs.locale === "ja") document.documentElement.lang = prefs.locale;
  } catch (error) {
    // Ignore unreadable preferences and follow the system theme.
  }
})();
