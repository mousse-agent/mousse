// Reports a page's full current state to the bench server for scoring. Not shown on the page.
(function () {
  window.benchTruth = {
    report: function (page, state) {
      try {
        fetch('/__truth', {
          method: 'POST',
          keepalive: true,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ page: page, state: state }),
        }).catch(function () {});
      } catch (e) {}
    },
  };
})();
