try {
  const saved = localStorage.getItem('gridhelm-theme');
  const prefersDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  if (saved === 'dark' || (!saved && prefersDark)) {
    document.documentElement.classList.add('dark');
  }
} catch {
  // Keep the default theme if browser settings are unavailable.
}
