/**
 * @wiizard/dsh-lane-web — DSH web profile plugin for the workflow-agent lane
 * workbench. Installs a tiny index.html transform so a launcher can deep-link
 * straight into a lane session:
 *
 *   http://127.0.0.1:3080/?session=<sessionId>
 *
 * The DSH web client persists the current session selection in
 * localStorage["dsh.sessions.current"] and rehydrates synchronously before
 * boot. This script runs while the document is being parsed, before the
 * deferred module bundle starts, so seeding that key makes the existing UI
 * open the requested session without any client-plugin build.
 */
const name = 'wf-lane-deeplink';
const inject = ['webServer'];

const SNIPPET = `<script>
try {
  var sid = new URLSearchParams(window.location.search).get('session');
  if (sid) localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid }));
} catch (e) {}
</script><div id="root"></div>`;

function apply(ctx) {
  return ctx.webServer.tapIndex((html) => {
    if (html.includes(SNIPPET)) return html;
    return html.replace('<div id="root"></div>', SNIPPET);
  });
}

export { apply, inject, name };
