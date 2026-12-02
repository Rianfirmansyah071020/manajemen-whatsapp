(function () {
  try {
    if (localStorage.getItem('wa_gateway_theme') === 'dark') {
      document.documentElement.classList.add('dark');
    }
  } catch (e) {}
})();
