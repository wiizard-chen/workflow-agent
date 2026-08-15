/**
 * @wiizard/dsh-lane-web — DSH web profile plugin for the workflow-agent lane
 * workbench.
 *
 * 1. Installs an index.html transform so a launcher can deep-link straight
 *    into a lane session:
 *
 *      http://127.0.0.1:3080/?session=<sessionId>
 *
 *    The DSH web client persists the current session selection in
 *    localStorage["dsh.sessions.current"] and rehydrates synchronously before
 *    boot. This script runs while the document is being parsed, before the
 *    deferred module bundle starts, so seeding that key makes the existing UI
 *    open the requested session without any client-plugin build.
 *
 * 2. Registers POST /wf/lane-launch as the lane creation boundary. It wraps
 *    the apiproxy session.create RPC (never ctx.agents.create, which would
 *    skip preset composition) and then pins the created lane session to the
 *    workspace-write permission preset. That makes the 3080 workbench show a
 *    real approval prompt for out-of-workspace/escalated writes instead of
 *    inheriting the deployment default (which may be danger-full-access),
 *    without changing the global default for ordinary web sessions.
 */
import { randomUUID } from 'node:crypto';

const name = 'wf-lane-deeplink';
const inject = ['webServer', 'apiProxy', 'sessions', 'permissionPresets'];

const SNIPPET = `<script>
try {
  var sid = new URLSearchParams(window.location.search).get('session');
  if (sid) localStorage.setItem('dsh.sessions.current', JSON.stringify({ sessionId: sid }));
} catch (e) {}
</script><div id="root"></div>`;

function sendJson(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readJson(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > 64 * 1024) throw new Error('request body too large');
  }
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error('request body must be JSON');
  }
}

function apply(ctx) {
  ctx.webServer.register({
    kind: 'exact',
    path: '/wf/lane-launch',
    handler: async (req, res) => {
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: 'POST only' } });
        return;
      }
      try {
        const body = await readJson(req);
        const payload = {
          cwd: typeof body.cwd === 'string' ? body.cwd : undefined,
          sessionId: typeof body.sessionId === 'string' ? body.sessionId : undefined,
          agentPreset: typeof body.agentPreset === 'string' ? body.agentPreset : 'wf-lane',
        };
        if (!payload.cwd || !payload.sessionId) {
          sendJson(res, 400, { ok: false, error: { code: 'bad-request', message: 'cwd and sessionId are required' } });
          return;
        }

        const reply = await ctx.apiProxy.sessions.create({
          rpcId: `wf-lane-launch-${randomUUID()}`,
          payload,
        });
        if (!reply?.result?.ok) {
          const error = reply?.result?.error ?? { code: 'unknown', message: 'session.create failed' };
          sendJson(res, 400, { ok: false, error });
          return;
        }

        const sessionId = reply.result.value?.sessionId;
        const session = ctx.sessions.get(sessionId);
        if (!session) {
          sendJson(res, 500, { ok: false, error: { code: 'session-not-found', message: `created session ${sessionId} is not mounted` } });
          return;
        }

        const requested = typeof body.permissionPreset === 'string' ? body.permissionPreset : 'workspace-write';
        const allowed = new Set(ctx.permissionPresets.names);
        if (!allowed.has(requested)) {
          sendJson(res, 400, {
            ok: false,
            error: {
              code: 'permission-preset-invalid',
              message: `unknown permission preset "${requested}" (available: ${[...allowed].join(', ')})`,
            },
          });
          return;
        }

        ctx.permissionPresets.set(session, requested);
        sendJson(res, 200, {
          ok: true,
          sessionId,
          agentPreset: reply.result.value?.agentPreset ?? payload.agentPreset,
          permissionPreset: requested,
        });
      } catch (error) {
        sendJson(res, 500, {
          ok: false,
          error: {
            code: 'internal',
            message: error instanceof Error ? error.message : String(error),
          },
        });
      }
    },
  });

  return ctx.webServer.tapIndex((html) => {
    if (html.includes(SNIPPET)) return html;
    return html.replace('<div id="root"></div>', SNIPPET);
  });
}

export { apply, inject, name };
