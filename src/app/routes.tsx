import { readFileSync } from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { streamSSE } from 'hono/streaming';
import { config } from '../config.ts';
import { bus } from '../bus.ts';
import {
  clientIp,
  grantJoin,
  grantSession,
  hasJoined,
  joinBudgetAvailable,
  rateLimit,
  rateLimited,
  recordWrongGuess,
  revokeSession,
} from '../auth.ts';
import { apiUserId, currentUserId, isOwner } from '../identity.ts';
import * as users from '../users.ts';
import * as store from './store.ts';
import { AccountsPage, HomePage, JoinPage, LoginPage, SessionPage, type SessionView, activityFeed, sessionList, topSection } from './views.tsx';

/** The live status an auto session's page shows: connected?, busy?, what target. */
function sessionView(session: store.Session): SessionView {
  const ex = store.getExecutor(session.id);
  return {
    status: store.sessionStatus(session),
    busy: store.runningSince(session.id) != null,
    runningSeq: store.runningCommandSeq(session.id),
    autoApprove: store.autoApproveOn(session.id),
    persist: Boolean(session.persist),
    target: ex?.host ? { host: ex.host, ps_version: ex.ps_version, elevated: Boolean(ex.elevated) } : null,
    autoEnabled: Boolean(session.auto_enabled),
    stoppedReason: ex?.stopped_reason ?? null,
  };
}

export const app = new Hono();

// Never let a browser cache an HTML page. These are all dynamic (the join box,
// the session view, the home list) and shipped no cache-control at all, so a
// browser could keep serving a stale copy after a deploy: paste a code into a
// page whose JS predates a fix and nothing happens, no matter how many times the
// server is updated. Assets and the agent script set their own caching and are
// not HTML, so they are untouched.
app.use('*', async (c, next) => {
  await next();
  if ((c.res.headers.get('content-type') ?? '').includes('text/html')) {
    c.res.headers.set('cache-control', 'no-store');
  }
});

/** A logged-in user can see their own sessions; a guest needs the join code. */
function canAccess(c: Context, session: store.Session): boolean {
  return currentUserId(c) === session.owner || hasJoined(c, session.id);
}

/** Parse a JSON body, returning null instead of throwing on malformed input. */
async function safeJson<T>(c: Context): Promise<T | null> {
  try {
    return (await c.req.json()) as T;
  } catch {
    return null;
  }
}

/** Parse JSON text, keeping the parser's own error message (which names the position). */
function safeParse<T>(raw: string): { ok: true; value: T } | { ok: false; error: string } {
  try {
    return { ok: true, value: JSON.parse(raw) as T };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}

/* ------------------------------------------------------------ web: auth --- */

app.get('/login', (c) => (isOwner(c) ? c.redirect('/') : c.html(LoginPage())));

app.post('/login', async (c) => {
  if (!rateLimit(`login:${clientIp(c)}`, 8, 300_000)) {
    return c.html(LoginPage('Too many attempts. Wait five minutes.'), 429);
  }
  const form = await c.req.parseBody();
  const username = String(form.username ?? '');
  const password = String(form.password ?? '');
  const uid = users.login(username, password);
  if (!uid) return c.html(LoginPage('Wrong username or password.'), 401);
  grantSession(c, uid);
  return c.redirect('/');
});

app.get('/logout', (c) => {
  revokeSession(c);
  return c.redirect('/login');
});

/* --------------------------------------------------------- web: accounts --- */

function requireOwner(c: Context): string | null {
  const uid = currentUserId(c);
  return uid && users.isOwnerId(uid) ? uid : null;
}

app.get('/accounts', (c) => {
  if (!requireOwner(c)) return c.redirect('/');
  return c.html(AccountsPage(users.listUsers()));
});

app.post('/accounts', async (c) => {
  if (!requireOwner(c)) return c.redirect('/');
  const form = await c.req.parseBody();
  try {
    const created = users.createUser(String(form.username ?? ''), String(form.password ?? ''));
    return c.html(AccountsPage(users.listUsers(), { username: created.username, token: created.token }));
  } catch (error) {
    return c.html(AccountsPage(users.listUsers(), undefined, String((error as Error).message)), 400);
  }
});

app.post('/accounts/:id/token', (c) => {
  if (!requireOwner(c)) return c.redirect('/');
  const id = c.req.param('id');
  const user = users.byId(id);
  if (!user || user.role === 'owner') return c.redirect('/accounts');
  const token = users.resetToken(id);
  return c.html(AccountsPage(users.listUsers(), { username: user.username, token }));
});

app.post('/accounts/:id/delete', (c) => {
  if (!requireOwner(c)) return c.redirect('/');
  const id = c.req.param('id');
  if (!users.isOwnerId(id)) {
    // Remove everything the member owned first, then the account itself.
    store.deleteOwner(id);
    try {
      users.deleteUser(id);
    } catch {
      // owner guard in users.deleteUser; ignore
    }
  }
  return c.redirect('/accounts');
});

// One-tap join: the whole code box as a link. This is the escape hatch for the
// person at the target machine, where typing or pasting a four digit code into a
// field is exactly where things went wrong (autofill wiping it, a fat-fingered
// digit). A bare /s/:slug does NOT work for them, it needs a join cookie first
// and just bounces to the landing page; this grants the cookie and lands them in.
// Same secret as the code box (four digits), so the same per-IP limit applies.
app.get('/j/:code', (c) => {
  if (rateLimited(`join:${clientIp(c)}`, 6) || !joinBudgetAvailable()) {
    return c.html(JoinPage('Too many attempts. Try again later.'), 429);
  }
  const session = store.getSessionByCode(String(c.req.param('code')).replace(/\D/g, '').slice(0, 4));
  if (!session) {
    // Only a wrong guess spends the per-IP budget: a correct code must never lock
    // anyone out, or one tester (or a shared office NAT) blocks everyone behind it.
    rateLimit(`join:${clientIp(c)}`, 6, 900_000);
    recordWrongGuess();
    return c.html(JoinPage('That code did not match a session.'), 404);
  }
  grantJoin(c, session.id);
  return c.redirect(`/s/${session.slug}`);
});

app.post('/join', async (c) => {
  // Four digits is only 9000 options, so guessing is limited per IP and globally.
  if (rateLimited(`join:${clientIp(c)}`, 6) || !joinBudgetAvailable()) {
    return c.html(JoinPage('Too many attempts. Try again later.'), 429);
  }
  const form = await c.req.parseBody();
  // Strip to digits, not just trim: a pasted code can carry spaces or stray
  // characters, and the four digits are all that identify the session.
  const code = String(form.code ?? '').replace(/\D/g, '').slice(0, 4);
  const session = store.getSessionByCode(code);
  if (!session) {
    // Only a wrong guess spends the per-IP budget: a correct code must never lock
    // anyone out, or one tester (or a shared office NAT) blocks everyone behind it.
    rateLimit(`join:${clientIp(c)}`, 6, 900_000);
    recordWrongGuess();
    return c.html(JoinPage('No session with that code.'), 404);
  }
  grantJoin(c, session.id);
  return c.redirect(`/s/${session.slug}`);
});

/* ------------------------------------------------------------ web: home --- */

// Joining is the common case: most visits come from a machine that is not
// yours, so the code box is the landing page rather than a login form.
app.get('/', (c) => {
  const uid = currentUserId(c);
  if (!uid) return c.html(JoinPage());
  const sessions = store.listSessions(uid).map((s) => ({ ...s, pending: store.pendingCommands(s.id), status: store.sessionStatus(s) }));
  return c.html(HomePage(store.getQuick(uid).body, sessions, users.isOwnerId(uid)));
});

app.get('/sessions/list', (c) => {
  const uid = currentUserId(c);
  if (!uid) return c.text('', 403);
  const sessions = store.listSessions(uid).map((s) => ({ ...s, pending: store.pendingCommands(s.id), status: store.sessionStatus(s) }));
  return c.html(sessionList(sessions));
});

app.post('/sessions', async (c) => {
  const uid = currentUserId(c);
  if (!uid) return c.redirect('/login');
  const form = await c.req.parseBody();
  const session = store.createSession(String(form.title ?? ''), uid);
  return c.redirect(`/s/${session.slug}`);
});

app.get('/quick', (c) => {
  const uid = currentUserId(c);
  if (!uid) return c.json({ error: 'unauthorised' }, 403);
  return c.json(store.getQuick(uid));
});

app.post('/quick', async (c) => {
  const uid = currentUserId(c);
  if (!uid) return c.json({ error: 'unauthorised' }, 403);
  const { body } = await c.req.json<{ body?: string }>();
  store.setQuick(uid, String(body ?? '').slice(0, 500_000));
  return c.json({ ok: true });
});

app.get('/stream', (c) => {
  const uid = currentUserId(c);
  if (!uid) return c.text('', 403);
  return streamSSE(c, async (stream) => {
    const send = (event: string) => stream.writeSSE({ event, data: String(Date.now()) });
    // Quick paste sync is per-user; session-list changes are global but harmless
    // to hear (the list endpoint re-scopes to this user anyway).
    const offQuick = bus.subscribe(`quick:${uid}`, () => void send('quick'));
    const offSessions = bus.subscribe('sessions', () => void send('sessions'));
    try {
      while (!c.req.raw.signal.aborted) {
        await stream.sleep(25_000);
        await stream.writeSSE({ event: 'ping', data: '1' });
      }
    } finally {
      offQuick();
      offSessions();
    }
  });
});

/* --------------------------------------------------------- web: session --- */

app.get('/s/:slug', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.notFound();
  if (!canAccess(c, session)) return c.redirect('/');
  return c.html(
    SessionPage(session, store.listEntries(session.id), currentUserId(c) === session.owner, sessionView(session)),
  );
});


// Read-only activity log for an auto session's page (refreshed live).
app.get('/s/:slug/activity', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.notFound();
  if (!canAccess(c, session)) return c.text('', 403);
  return c.html(activityFeed(store.listEntries(session.id), sessionView(session)));
});

// The whole top of the page (status + setup), so it restructures as the agent
// connects or drops.
app.get('/s/:slug/status', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.notFound();
  if (!canAccess(c, session)) return c.text('', 403);
  return c.html(topSection(session, sessionView(session), store.listEntries(session.id)));
});

/**
 * Approve or deny a held command. Anyone in the session can decide : it is their
 * machine. A denial writes a result so whoever is waiting on that command gets
 * an answer instead of blocking until the timeout.
 */
function decide(c: Context, approve: boolean) {
  // Standalone helper, so the params are not route-narrowed for us.
  const session = store.getSession(c.req.param('slug') ?? '');
  if (!session) return c.notFound();
  if (!canAccess(c, session)) return c.redirect('/');
  const seq = Number(c.req.param('seq'));
  const who = currentUserId(c) === session.owner ? 'admin' : 'guest';
  recordDecision(session.id, seq, approve, who);
  return c.redirect(`/s/${session.slug}`);
}

// Both surfaces share the atomic pending -> decided transition and denial result.
function recordDecision(sessionId: string, seq: number, approve: boolean, who: string) {
  const entry = Number.isSafeInteger(seq) && seq > 0 ? store.decideCommand(sessionId, seq, approve, who) : null;
  if (entry && !approve) {
    store.addResult(sessionId, {
      stdout: '',
      stderr: 'Denied at the machine. The command was not run.',
      exitCode: null,
      durationMs: null,
      truncated: false,
      status: 'denied',
      hadErrors: true,
      replyTo: seq,
      errorsJson: null,
    });
  }
  return entry;
}

app.post('/s/:slug/approve/:seq', (c) => decide(c, true));
app.post('/s/:slug/deny/:seq', (c) => decide(c, false));

// Anyone in the session (the owner, or the person at the machine who joined) can
// stop auto-run : it is their machine the agent is running on.
app.post('/s/:slug/autorun-stop', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.notFound();
  if (!canAccess(c, session)) return c.redirect('/');
  store.haltAuto(session.id, 'explicit_stop', currentUserId(c) === session.owner ? 'owner' : 'session_member');
  return c.redirect(`/s/${session.slug}`);
});

app.post('/s/:slug/autorun-enable', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.notFound();
  if (!canAccess(c, session)) return c.redirect('/');
  store.enableAuto(session.id);
  return c.redirect(`/s/${session.slug}`);
});


/** Pasted screenshots. The client sends the clipboard's image as multipart. */
app.post('/s/:slug/upload', async (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.notFound();
  if (!canAccess(c, session)) return c.json({ error: 'unauthorised' }, 403);

  const form = await c.req.parseBody();
  const file = form.file;
  if (!(file instanceof File)) return c.json({ error: 'no file' }, 400);
  if (file.size === 0) return c.json({ error: 'empty' }, 400);
  if (file.size > config.maxUploadBytes) {
    return c.json({ error: `too large, max ${Math.round(config.maxUploadBytes / 1024 / 1024)}MB` }, 413);
  }

  const bytes = new Uint8Array(await file.arrayBuffer());
  const stored = store.saveFile(session.id, file.name, file.type || 'application/octet-stream', bytes);
  const author = currentUserId(c) === session.owner ? 'admin' : 'guest';
  const entry = store.addEntry(session.id, author, 'file', stored.name, null, stored.id);
  return c.json({ ok: true, seq: entry.seq, id: stored.id });
});

app.get('/s/:slug/f/:id', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.notFound();
  if (!canAccess(c, session)) return c.text('', 403);
  const file = store.getFile(c.req.param('id'));
  // Scoped to the session, so a join code cannot reach another session's files.
  if (!file || file.session_id !== session.id) return c.notFound();
  return serveFile(c, file);
});

app.post('/s/:slug/delete', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session || currentUserId(c) !== session.owner) return c.redirect('/');
  store.deleteSession(session.id);
  return c.redirect('/');
});

app.get('/s/:slug/stream', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.notFound();
  if (!canAccess(c, session)) return c.text('', 403);
  return streamSSE(c, async (stream) => {
    const off = bus.subscribe(`session:${session.id}`, () => {
      void stream.writeSSE({ event: 'update', data: String(Date.now()) });
    });
    try {
      while (!c.req.raw.signal.aborted) {
        await stream.sleep(25_000);
        await stream.writeSSE({ event: 'ping', data: '1' });
      }
    } finally {
      off();
    }
  });
});

/* -------------------------------------------------------------- api --- */

const api = new Hono<{ Variables: { uid: string } }>();

// Resolve the bearer token to a user once, and hang it on the context. Every
// session the API touches must belong to this user.
api.use('*', async (c, next) => {
  const uid = apiUserId(c);
  if (!uid) return c.json({ error: 'unauthorised' }, 401);
  c.set('uid', uid);
  await next();
});

/** The named session, but only if it belongs to the calling user. */
function ownedSession(c: Context, uid: string) {
  const session = store.getSession(c.req.param('slug') ?? '');
  return session && session.owner === uid ? session : null;
}

api.get('/sessions', (c) =>
  c.json({
    sessions: store.listSessions(c.get('uid'), true).map((s) => ({
      slug: s.slug,
      title: s.title,
      code: s.code,
      status: store.sessionStatus(s),
      outcome: s.outcome ?? null,
      closed: Boolean(s.closed),
      updated_at: s.updated_at,
      url: `${config.publicUrl}/s/${s.slug}`,
      pending: store.pendingCommands(s.id),
    })),
  }),
);

api.post('/sessions', async (c) => {
  const { title } = await c.req.json<{ title?: string }>();
  const session = store.createSession(String(title ?? 'Troubleshooting session'), c.get('uid'));
  return c.json(
    {
      slug: session.slug,
      title: session.title,
      code: session.code,
      url: `${config.publicUrl}/s/${session.slug}`,
      join_url: `${config.publicUrl}/j/${session.code}`,
    },
    201,
  );
});

api.get('/sessions/:slug', (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const compact = c.req.query('compact') === '1' || c.req.query('fields') === 'result';
  return c.json({
    slug: session.slug,
    title: session.title,
    code: session.code,
    // Where the session stands, so a driving assistant need not scrape the page.
    status: store.sessionStatus(session),
    outcome: session.outcome ?? null,
    outcome_note: session.outcome_note ?? null,
    url: `${config.publicUrl}/s/${session.slug}`,
    entries: store.listEntries(session.id).map((e) => toApiEntry(e, compact)),
  });
});

api.post('/sessions/:slug/command', async (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);

  // Three ways in, so a Windows command full of backslashes never has to survive
  // JSON escaping: raw text/plain (whole body is the command), a base64 body_b64
  // field, or plain JSON body. Escaping is the single thing that trips callers.
  const ctype = c.req.header('content-type') ?? '';
  let text: string;
  let lang: string | null = c.req.query('lang') ?? 'powershell';
  let kind = c.req.query('kind') ?? 'command';
  // The action log. Query params work with a text/plain body, so the command
  // itself still needs no escaping.
  let intent: string | null = c.req.query('intent') ?? null;
  let why: string | null = c.req.query('why') ?? null;
  let risk: string | null = c.req.query('risk') ?? null;
  // Per-command run cap for watch-style steps. Clamped in the store to 1..600.
  let timeoutSeconds: number | null = Number(c.req.query('timeout_seconds')) || null;
  // format=json -> the agent also returns ConvertTo-Json of the pipeline output.
  let format: string | null = c.req.query('format') ?? null;

  if (ctype.startsWith('text/plain')) {
    // Decode the raw body as UTF-8 explicitly. A Norwegian path (C:\Users\Bjørn),
    // a folder under Årsoppgjør, an æ/ø/å service name must survive verbatim; a
    // wrong default codepage would silently corrupt the command before it runs.
    text = Buffer.from(await c.req.arrayBuffer()).toString('utf8');
  } else {
    const raw = await c.req.raw.clone().text();
    const parsed = safeParse<{
      body?: string;
      body_b64?: string;
      lang?: string;
      kind?: string;
      intent?: string;
      why?: string;
      risk?: string;
      timeout_seconds?: number;
      format?: string;
    }>(raw);
    if (!parsed.ok) {
      return c.json({ error: 'invalid JSON body', detail: parsed.error, hint: 'send Content-Type: text/plain with the raw command instead, or use body_b64' }, 400);
    }
    const p = parsed.value;
    text = p.body_b64 ? Buffer.from(p.body_b64, 'base64').toString('utf8') : String(p.body ?? '');
    if (p.lang !== undefined) lang = p.lang;
    if (p.kind !== undefined) kind = p.kind;
    if (p.intent !== undefined) intent = p.intent;
    if (p.why !== undefined) why = p.why;
    if (p.risk !== undefined) risk = p.risk;
    if (p.timeout_seconds !== undefined) timeoutSeconds = Number(p.timeout_seconds) || null;
    if (p.format !== undefined) format = p.format;
  }

  if (!text.trim()) return c.json({ error: 'body required' }, 400);
  // 'upload' is a command whose body is a path the agent sends back; 'json' runs
  // the block and also returns ConvertTo-Json of its output. A note is prose.
  const isUpload = kind === 'upload';
  const runMode = format === 'json' ? 'json' : isUpload ? 'upload' : null;
  const isNote = kind === 'note';
  const entryLang = isNote && c.req.query('lang') == null ? null : lang;
  const entry = store.addEntry(session.id, 'claude', isNote ? 'note' : 'command', text.slice(0, 200_000), entryLang, null, {
    intent,
    why,
    risk,
    timeoutSeconds,
    runMode,
  });

  // Tell the caller which loop it is in: will this run by itself, or wait for a human?
  const ex = store.getExecutor(session.id);
  const autorun = session.auto_enabled ? (ex?.armed && !ex.stop ? 'armed' : 'waiting-to-arm') : 'manual';
  const held = entry.approval === 'pending';
  // The server classifies risk itself, so a caller that posted without a risk
  // flag can still find its command held. Saying why, right here, is the
  // difference between "waiting on a human" and what otherwise looks like a
  // hung agent.
  const reason = held ? store.riskReason(text) : null;
  return c.json(
    {
      ok: true,
      seq: entry.seq,
      autorun,
      // 'pending' means a human at the machine must approve before it runs.
      approval: entry.approval ?? null,
      ...(held
        ? {
            risk_reason: reason,
            held_note: `Held for approval: ${reason ?? 'flagged as risky'}. Someone at the machine must approve on the web panel or choose A then Enter in the target console before it runs. Tell the user, do not re-post it.`,
          }
        : {}),
      url: `${config.publicUrl}/s/${session.slug}`,
      ...(store.agentGone(session)
        ? { agent_gone: store.agentGone(session), agent_note: 'No agent is connected to run this. Tell the user instead of waiting for a result.' }
        : {}),
    },
    201,
  );
});

/**
 * Long poll. Holds the connection until the human pastes something back, so the
 * caller can simply await a reply instead of polling in a loop.
 */
api.get('/sessions/:slug/wait', async (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);

  const since = Number(c.req.query('since') ?? 0);
  const timeoutMs = Math.min(Number(c.req.query('timeout') ?? 60), 300) * 1000;
  const deadline = Date.now() + timeoutMs;

  const replies = () => store.listEntries(session.id, since).filter((e) => e.author !== 'claude');

  // Never wait on an agent that is not there: a closed window, a stop or a
  // silent agent ends the wait at once, so the caller can tell the user instead
  // of blocking until the timeout. Re-checked every 15 s for a silent agent,
  // which sends no goodbye.
  let found = replies();
  let gone = found.length === 0 ? store.agentGone(session) : null;
  while (found.length === 0 && !gone && Date.now() < deadline) {
    const remaining = Math.min(deadline - Date.now(), 15_000);
    await bus.wait(`reply:${session.id}`, remaining, c.req.raw.signal);
    if (c.req.raw.signal.aborted) break;
    found = replies();
    if (found.length === 0) gone = store.agentGone(session);
  }

  const compact = c.req.query('compact') === '1' || c.req.query('fields') === 'result';
  return c.json({
    timed_out: found.length === 0 && !gone,
    seq: store.latestSeq(session.id),
    entries: found.map((e) => toApiEntry(e, compact)),
    ...(gone
      ? {
          agent_gone: gone,
          note:
            gone === 'closed'
              ? 'The agent on the target machine was closed, so nothing will answer. Stop waiting and tell the user; a new session or a re-paste is needed to continue.'
              : gone === 'stopped'
                ? 'This session was stopped, so nothing will answer. Stop waiting and tell the user.'
                : 'The agent has not been heard from for over 45 seconds (closed, crashed, asleep or offline). Stop waiting and tell the user.',
        }
      : {}),
  });
});

api.delete('/sessions/:slug', (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);
  store.deleteSession(session.id);
  return c.json({ ok: true });
});

api.get('/files/:id', (c) => {
  const file = store.getFile(c.req.param('id'));
  if (!file) return c.json({ error: 'not found' }, 404);
  return serveFile(c, file);
});

api.get('/quick', (c) => c.json(store.getQuick(c.get('uid'))));

// Accepts either {"body":"..."} or a raw text/plain body, because every other
// write endpoint here takes text/plain and guessing wrong used to raise a 500
// from the unguarded JSON parse rather than saying what was expected.
api.put('/quick', async (c) => {
  const ctype = c.req.header('content-type') ?? '';
  let body: string;
  if (ctype.startsWith('text/plain')) {
    body = Buffer.from(await c.req.arrayBuffer()).toString('utf8');
  } else {
    const parsed = safeParse<{ body?: string }>(await c.req.raw.clone().text());
    if (!parsed.ok) {
      return c.json(
        { error: 'invalid JSON body', detail: parsed.error, hint: 'send {"body":"..."}, or Content-Type: text/plain with the raw text' },
        400,
      );
    }
    body = String(parsed.value.body ?? '');
  }
  store.setQuick(c.get('uid'), body.slice(0, 500_000));
  return c.json({ ok: true });
});

/* --- auto-run control (token-gated: only Claude and the owner) --- */

/**
 * Turn on auto-run and mint a single-use arming code. The code comes back only
 * here, to the API-token holder, so it reaches the person at the machine solely
 * by Claude relaying it : which is the whole security of the scheme.
 */
api.post('/sessions/:slug/autorun', (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);
  // A caller expecting a reboot can ask for a longer window, so the code is
  // issued before the machine goes down rather than after it comes back.
  const ttl = Number(c.req.query('arming_ttl_seconds')) || null;
  const armingCode = store.enableAuto(session.id, ttl);
  return c.json({
    ok: true,
    arming_code: armingCode,
    // The code expires; without this the caller could not tell a slow user from
    // a dead code, and had to re-mint blind.
    arming_expires_at: store.getExecutor(session.id)?.arm_expires ?? null,
    arming_expires_in_seconds: Math.max(
      0,
      Math.round(((store.getExecutor(session.id)?.arm_expires ?? Date.now()) - Date.now()) / 1000),
    ),
    expires_in_seconds: 900,
    join_code: session.code,
    // One-tap join, and the link to actually hand out: it grants access and lands
    // on the session page. A bare /s/:slug does NOT work for the person at the
    // machine (no join cookie yet) and bounces them to the code box, which is the
    // fiddly step to avoid. join_url skips the code box entirely.
    join_url: `${config.publicUrl}/j/${session.code}`,
    join_page_url: `${config.publicUrl}/`,
    note: 'Easiest: send the person at the machine the join_url, which opens the session with no code to type. Otherwise they open the instance home page, enter the join code, then Copy the auto-run snippet into PowerShell and enter the arming code when it asks. The arming code goes in PowerShell, never in the web page.',
  });
});

api.get('/sessions/:slug/autorun', (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const ex = store.getExecutor(session.id);
  const pending = store.pendingCommandSeqs(session.id);
  const runningSince = store.runningSince(session.id);
  // One coherent state, rather than armed and stopped both reading true.
  const state = !session.auto_enabled
    ? ex?.stop
      ? 'stopped'
      : 'off'
    : ex?.armed
      ? 'armed'
      : 'waiting-to-arm';
  return c.json({
    state,
    enabled: Boolean(session.auto_enabled),
    armed: Boolean(ex?.armed) && !ex?.stop,
    stopped: Boolean(ex?.stop),
    stopped_reason: ex?.stopped_reason ?? null,
    stopped_at: ex?.stopped_at ?? null,
    stopped_by: ex?.stopped_by ?? null,
    last_seen: ex?.last_seen ?? null,
    // Only meaningful before the agent arms; null once it has.
    arming_expires_in_seconds:
      ex && !ex.armed && ex.arm_expires ? Math.max(0, Math.round((ex.arm_expires - Date.now()) / 1000)) : null,
    // last_seen freezes while a command runs; `busy` says the agent is executing,
    // so a stale last_seen with busy:true is working, not dead.
    busy: runningSince != null,
    running_since: runningSince,
    approvals: store.autoApproveOn(session.id) ? 'off' : 'on',
    persist: Boolean(session.persist),
    pending_command_seqs: pending,
    // Commands held for a human decision. While one sits here the agent is
    // deliberately idle : it is not stuck.
    awaiting_approval: store.pendingApprovals(session.id).map((e) => ({
      seq: e.seq,
      intent: e.intent ?? null,
      why: e.why ?? null,
      body: e.body,
    })),
    // What the agent reported it actually is, so you can shape commands for it.
    target: ex?.host
      ? { host: ex.host, ps_version: ex.ps_version, elevated: Boolean(ex.elevated) }
      : null,
  });
});

/**
 * Report the task finished. Without this a completed run looked like a failure:
 * the page only knew the agent had gone away, not that the work was done.
 */
api.post('/sessions/:slug/complete', async (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const body = await safeJson<{ note?: string; outcome?: string }>(c);
  const note = body?.note ? store.plainText(String(body.note)).slice(0, 400) : null;
  const outcome = body?.outcome === 'stopped' ? null : 'done';
  store.setOutcome(session.id, outcome, note);
  return c.json({ ok: true, outcome, note });
});

// Turn the approval gate off (risky commands run straight away) or back on.
// { on: true } disables approvals. Anyone in the session could reach this via
// the API, but it is owner-scoped like the rest of the driving surface.
api.post('/sessions/:slug/approvals', async (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const body = await safeJson<{ on?: boolean; required?: boolean }>(c);
  // Accept either { on } (auto-approve on) or { required } (approvals required).
  const off = body?.on === true || body?.required === false;
  store.setAutoApprove(session.id, off);
  return c.json({ ok: true, approvals: off ? 'off' : 'on' });
});

api.post('/sessions/:slug/autorun/stop', (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);
  store.haltAuto(session.id, 'explicit_stop', 'api_token');
  return c.json({ ok: true });
});

// Revive a session that was stopped, without a re-arm, while the agent is still
// holding its post-stop pause. Clears the stop flag so the paused agent resumes.
api.post('/sessions/:slug/autorun/resume', (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const revived = store.resumeAuto(session.id);
  return c.json({ ok: true, revived });
});

// Arm (or clear) reboot persistence. On the next poll the armed agent installs a
// one-shot logon entry that, after one restart, fetches /rearm-agent and comes
// back armed with no code to type. This is a live unattended shell that survives
// a reboot, so it is opt-in, one restart per call, and shown on the session page.
api.post('/sessions/:slug/autorun/persist', (c) => {
  const session = ownedSession(c, c.get('uid'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const off = c.req.query('off') === '1' || c.req.query('on') === 'false';
  const r = store.setPersist(session.id, !off);
  if (!off && !r.persist) {
    return c.json({ error: 'no armed agent to persist; arm one first' }, 409);
  }
  return c.json({
    ok: true,
    persist: r.persist,
    expires_in_seconds: r.expires_at ? Math.max(0, Math.round((r.expires_at - Date.now()) / 1000)) : null,
  });
});

app.route('/api', api);

/* ----------------------------------------------------- executor (agent) --- */

/**
 * These endpoints are called by the PowerShell agent on the target machine, not
 * by Claude. They authenticate with the executor token issued at arming, never
 * with the API token, so a leaked API token cannot drive a machine and a leaked
 * executor token is scoped to one session and revocable.
 */

function executorAuth(c: Context, session: store.Session): store.Executor | null {
  const header = c.req.header('authorization') ?? '';
  if (!header.startsWith('Bearer ')) return null;
  return store.executorBySession(session.id, header.slice(7));
}

// Arming: swap the code for a token. Rate limited hard because the code is short.
app.post('/x/:slug/arm', async (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session || !session.auto_enabled) return c.json({ error: 'not available' }, 404);
  // A check only: the budget is spent further down, and only on a wrong code.
  if (rateLimited(`arm:${clientIp(c)}:${session.id}`, 5) || !joinBudgetAvailable()) {
    return c.json({ error: 'too many attempts' }, 429);
  }
  const parsed = await safeJson<{ code?: string; host?: string; user?: string; ps?: string; elevated?: boolean }>(c);
  if (!parsed) return c.json({ error: 'invalid JSON body' }, 400);
  const token = store.armExecutor(session.id, String(parsed.code ?? '').trim(), {
    host: parsed.host,
    user: parsed.user,
    psVersion: parsed.ps,
    elevated: parsed.elevated,
  });
  if (!token) {
    // Say which it was. A wrong code can be retyped; an expired one needs
    // Claude to mint a fresh one, and the person at the machine cannot tell
    // the two apart from one combined message. Only a real guess counts
    // against the limiters: retrying an expired code is not brute force.
    const ex = store.getExecutor(session.id);
    if (!ex || !ex.arm_hash) return c.json({ error: 'no arming code is active - ask Claude for a fresh one' }, 410);
    if (ex.arm_expires && ex.arm_expires < Date.now()) {
      return c.json({ error: 'arming code expired - ask Claude for a fresh one' }, 410);
    }
    rateLimit(`arm:${clientIp(c)}:${session.id}`, 5, 600_000);
    recordWrongGuess();
    return c.json({ error: 'wrong arming code - check the digits and try again' }, 401);
  }
  return c.json({ ok: true, token });
});

// Executor-only human decisions: never accept the assistant's API token here.
app.post('/x/:slug/decision/:seq', async (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const ex = executorAuth(c, session);
  if (!ex) return c.json({ error: 'unauthorised' }, 401);
  if (ex.stop) return c.json({ error: 'agent stopped' }, 409);
  const body = await safeJson<{ approve?: unknown }>(c);
  if (typeof body?.approve !== 'boolean') return c.json({ error: 'approve must be a boolean' }, 400);
  const entry = recordDecision(session.id, Number(c.req.param('seq')), body.approve, 'console');
  if (!entry) return c.json({ error: 'no longer awaiting approval' }, 409);
  return c.json({ ok: true, seq: entry.seq, approval: entry.approval });
});

// Long-poll for work; only approved commands can ever be claimed.
app.get('/x/:slug/poll', async (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const ex = executorAuth(c, session);
  if (!ex) return c.json({ error: 'unauthorised' }, 401);
  if (ex.stop) return c.json({ stop: true });

  const timeoutMs = Math.min(Number(c.req.query('timeout') ?? 60), 90) * 1000;
  const deadline = Date.now() + timeoutMs;

  // Reboot persistence: hand over the re-arm token whenever one is armed, on
  // whichever response the poll returns.
  const rearm = store.pendingRearm(session.id);
  // Capability opt-in: older pasted agents must never mistake a held command
  // for runnable work. Keep serving independent read-only work as before.
  const consoleApprovals = c.req.query('approvals') === '1';
  let held = consoleApprovals ? store.pendingApprovals(session.id)[0] : undefined;
  let cmd = store.claimNextCommand(session.id);
  while (!cmd && !held && Date.now() < deadline) {
    if (store.getExecutor(session.id)?.stop) return c.json({ stop: true });
    await bus.wait(`session:${session.id}`, deadline - Date.now(), c.req.raw.signal);
    if (c.req.raw.signal.aborted) break;
    cmd = store.claimNextCommand(session.id);
    held = consoleApprovals ? store.pendingApprovals(session.id)[0] : undefined;
  }
  if (!cmd && held) return c.json({ awaiting_approval: held, ...(rearm ? { rearm_token: rearm } : {}) });
  if (!cmd) return c.json({ timed_out: true, ...(rearm ? { rearm_token: rearm } : {}) });
  return c.json({
    seq: cmd.seq,
    body: cmd.body,
    lang: cmd.lang,
    intent: cmd.intent ?? null,
    why: cmd.why ?? null,
    risk: cmd.risk ?? null,
    // Null means "use your own default"; the agent clamps again on its side.
    timeout_seconds: cmd.timeout_seconds ?? null,
    // null = run it; 'json' = run it and also return ConvertTo-Json data;
    // 'upload' = the body is a path to read and send back as a file.
    run_mode: cmd.run_mode ?? null,
    ...(rearm ? { rearm_token: rearm } : {}),
  });
});

// Lightweight liveness check for a paused agent. Unlike poll it claims nothing
// and returns at once: it only reports whether the session is stopped, so an
// agent holding a revivable pause can tell the instant the owner resumes it.
app.get('/x/:slug/ping', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const ex = executorAuth(c, session);
  if (!ex) return c.json({ error: 'unauthorised' }, 401);
  return c.json({ stopped: Boolean(ex.stop) || !session.auto_enabled });
});

// The agent says goodbye on its way out (Ctrl+C, pause expiry), so the page
// shows "not connected" immediately rather than after the heartbeat goes stale.
app.post('/x/:slug/bye', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const ex = executorAuth(c, session);
  if (!ex) return c.json({ error: 'unauthorised' }, 401);
  store.executorBye(session.id);
  return c.json({ ok: true });
});


// A rebooted agent's logon entry fetches this with its single-use re-arm token.
// On success it returns the agent script already armed (no prompt), so the shell
// comes straight back. No cookie: after a reboot there is none, and the token is
// the credential.
app.get('/x/:slug/rearm-agent', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session || !session.auto_enabled) return c.text('# auto-run is not enabled', 404);
  const token = String(c.req.query('t') ?? '');
  const execToken = token ? store.redeemRearm(session.id, token) : null;
  if (!execToken) return c.text('# re-arm token invalid or expired', 401);
  const safeTitle = session.title.replace(/'/g, "''").replace(/[\r\n]+/g, ' ').slice(0, 60);
  return c.text(agentScript(`${config.publicUrl}`, session.slug, safeTitle, execToken) + '\n', 200, {
    'content-type': 'text/plain; charset=utf-8',
  });
});

// The logon entry's first stage. It runs in a hidden Windows PowerShell, so it
// only starts the agent again in the same kind of window it had before the
// reboot: Windows Terminal or a console, pwsh or Windows PowerShell, elevated
// or not (one UAC prompt, falling back to unelevated if declined). Without this
// a rebooted agent came back in a bare 5.1 console in plain-text mode. It does
// not redeem the token: the window it starts fetches /rearm-agent, which does.
app.get('/x/:slug/relaunch', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session || !session.auto_enabled) return c.text('# auto-run is not enabled', 404);
  const token = String(c.req.query('t') ?? '');
  const pending = store.pendingRearm(session.id);
  if (!pending || !/^[A-Za-z0-9_-]+$/.test(token) || pending.length !== token.length
    || !timingSafeEqual(Buffer.from(pending), Buffer.from(token))) {
    return c.text('# re-arm token invalid or expired', 401);
  }
  const pwsh = c.req.query('h') === 'pwsh';
  const wt = c.req.query('wt') === '1';
  const admin = c.req.query('a') === '1';
  const url = `${config.publicUrl}/x/${session.slug}/rearm-agent?t=${token}`;
  // -NoExit: the window stays a shell once the agent ends, as the pasted one did.
  const psArgs = `-NoProfile -NoExit -Command "irm '${url}' | iex"`;
  const lines = [
    `$exe = 'powershell.exe'`,
    pwsh ? `$p = Get-Command pwsh.exe -ErrorAction SilentlyContinue; if ($p) { $exe = $p.Source }` : '',
    `$al = '${psArgs.replace(/'/g, "''")}'`,
    `$file = $exe`,
    wt ? `if (Get-Command wt.exe -ErrorAction SilentlyContinue) { $file = 'wt.exe'; $al = '"' + $exe + '" ' + $al }` : '',
    admin
      ? `try { Start-Process -FilePath $file -ArgumentList $al -Verb RunAs -ErrorAction Stop } catch { Start-Process -FilePath $file -ArgumentList $al }`
      : `Start-Process -FilePath $file -ArgumentList $al`,
  ];
  return c.text(lines.filter(Boolean).join('\n') + '\n', 200, { 'content-type': 'text/plain; charset=utf-8' });
});

// Post a command's result back; mark that command done so it is never re-served.
// Accepts the structured shape from the agent, and the old {output} for safety.
app.post('/x/:slug/result', async (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const ex = executorAuth(c, session);
  if (!ex) return c.json({ error: 'unauthorised' }, 401);
  const parsed = await safeJson<{
    seq?: number;
    output?: string;
    stdout?: string;
    stderr?: string;
    exit_code?: number | null;
    duration_ms?: number | null;
    truncated?: boolean;
    status?: string;
    had_errors?: boolean;
    errors?: unknown;
    data?: string;
  }>(c);
  if (!parsed) return c.json({ error: 'invalid JSON body' }, 400);

  const seq = Number(parsed.seq ?? 0);
  if (seq > 0) store.markCommandDone(session.id, seq);
  // The structured error records are stored verbatim as JSON text. PowerShell's
  // ConvertTo-Json unwraps a single-element array into a bare object, so coerce
  // back to an array; always store one (empty if none) so a consumer can rely on
  // result.errors being present and use .length safely.
  const rawErrors = parsed.errors;
  const errorsArr = rawErrors == null ? [] : Array.isArray(rawErrors) ? rawErrors : [rawErrors];
  const errorsJson = JSON.stringify(errorsArr);
  store.addResult(session.id, {
    stdout: String(parsed.stdout ?? parsed.output ?? ''),
    stderr: String(parsed.stderr ?? ''),
    exitCode: parsed.exit_code == null ? null : Number(parsed.exit_code),
    durationMs: parsed.duration_ms == null ? null : Number(parsed.duration_ms),
    truncated: Boolean(parsed.truncated),
    status: parsed.status ?? 'ok',
    hadErrors: Boolean(parsed.had_errors),
    replyTo: seq > 0 ? seq : null,
    errorsJson,
    data: parsed.data != null ? String(parsed.data) : null,
  });
  return c.json({ ok: true, ran_seq: seq });
});

// A file the agent pulled off the target machine (item: get a file back). Raw
// bytes in the body, name+seq in the query; token-gated like the other /x
// endpoints. Lands as a kind:file entry, and writes the command's result so the
// caller waiting on that seq is released.
app.post('/x/:slug/upload', async (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session) return c.json({ error: 'not found' }, 404);
  const ex = executorAuth(c, session);
  if (!ex) return c.json({ error: 'unauthorised' }, 401);
  // The name is display-only (files are stored by generated id, never by name),
  // but strip path separators and control chars so it reads cleanly in the log.
  const name = ((c.req.query('name') ?? 'file').replace(/[\\/\r\n\t]/g, '_').slice(0, 200)) || 'file';
  const seq = Number(c.req.query('seq')) || 0;
  const bytes = new Uint8Array(await c.req.arrayBuffer());
  if (bytes.length === 0) return c.json({ error: 'empty file' }, 400);
  if (bytes.length > config.maxAgentUploadBytes) {
    return c.json({ error: `too large, max ${Math.round(config.maxAgentUploadBytes / 1024 / 1024)}MB` }, 413);
  }
  const mime = (c.req.header('content-type') ?? 'application/octet-stream').split(';')[0]!.trim() || 'application/octet-stream';
  const stored = store.saveFile(session.id, name, mime, bytes);
  store.addEntry(session.id, 'auto', 'file', stored.name, null, stored.id);
  if (seq > 0) {
    store.markCommandDone(session.id, seq);
    store.addResult(session.id, {
      stdout: `Pulled ${stored.name} off the machine (${bytes.length} bytes).`,
      stderr: '',
      exitCode: 0,
      durationMs: null,
      truncated: false,
      status: 'ok',
      hadErrors: false,
      replyTo: seq,
      errorsJson: null,
    });
  }
  return c.json({ ok: true, id: stored.id, size: bytes.length });
});

// The self-contained agent, filled in for this session. Served to the browser
// on the session page; never a download-and-execute one-liner.
app.get('/x/:slug/agent.ps1', (c) => {
  const session = store.getSession(c.req.param('slug'));
  if (!session || !session.auto_enabled) return c.text('auto-run is not enabled', 404);
  if (!canAccess(c, session)) return c.text('join the session first', 403);
  // Doubled single-quotes and no line breaks, so the title is safe inside the
  // agent's single-quoted PowerShell string literal.
  const safeTitle = session.title.replace(/'/g, "''").replace(/[\r\n]+/g, ' ').slice(0, 60);
  // Trailing newline: the console executes every newline-terminated line, so the
  // last one otherwise sits in the buffer waiting for Enter. This makes the paste
  // run on its own where the terminal honours it, and is harmless where bracketed
  // paste holds it back (you just press Enter as before).
  return c.text(agentScript(`${config.publicUrl}`, session.slug, safeTitle) + '\n', 200, {
    'content-type': 'text/plain; charset=utf-8',
  });
});

/* ------------------------------------------------------------- helpers --- */

/**
 * The auto-run agent, pasted into an admin PowerShell on the target machine.
 * Deliberately self-contained: no download-and-execute, so it does not trip
 * ASR's script rules and there is nothing fetched-then-run beyond the commands
 * the session itself carries. It arms with a code delivered by Claude, then
 * runs each command and posts the output back, until the owner stops it or
 * Ctrl+C.
 */
function agentScript(base: string, slug: string, title: string, rearm = ''): string {
  // Rendered as a live terminal dashboard on the target machine. String.raw so
  // the figlet banner's backslashes survive; the PowerShell uses [char] code
  // points instead of backticks, so nothing here needs escaping but ${base},
  // ${slug} and ${title}, which interpolate.
  return String.raw`# TempShell auto-run agent  (pasted as one script block, so the console buffers the
# whole thing and runs it on a single Enter instead of line by line)
& {
$ErrorActionPreference = 'Continue'
$base  = '${base}'
$instance = $base -replace '^https?://', ''
$slug  = '${slug}'
$title = '${title}'
$CAP = 100000
$TIMEOUT = 120
$PAUSE = 300
$E = [char]27

# The console often defaults to an OEM code page (CP850), which renders the
# rounded box corners and braille spinner as '?' and mangles non-ASCII output.
# Force UTF-8 so the dashboard draws and so accented characters survive.
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}
try { [Console]::InputEncoding = [System.Text.Encoding]::UTF8 } catch {}
$OutputEncoding = [System.Text.Encoding]::UTF8

# ANSI is used on Windows Terminal and PowerShell 7, which both process
# virtual-terminal sequences. Elsewhere we fall back to plain lines.
$fancy = $false
if ($env:WT_SESSION) { $fancy = $true } elseif ($PSVersionTable.PSVersion.Major -ge 7) { $fancy = $true }

# ---- ansi helpers ------------------------------------------------------------
function Put($s) { if ($null -ne $global:drawBuffer) { $null = $global:drawBuffer.Append([string]$s) } else { [Console]::Write($s) } }
function At($r, $c) { return $E + '[' + $r + ';' + $c + 'H' }
function Col($n) { return $E + '[38;5;' + $n + 'm' }
$RST = $E + '[0m'
$EL  = $E + '[K'
$BOLD = $E + '[1m'

$SP = @([char]0x280B,[char]0x2819,[char]0x2839,[char]0x2838,[char]0x283C,[char]0x2834,[char]0x2826,[char]0x2827,[char]0x2807,[char]0x280F)
$BLK = @([char]0x2581,[char]0x2582,[char]0x2583,[char]0x2584,[char]0x2585,[char]0x2586,[char]0x2587,[char]0x2588)
$global:spin = 0
$global:frame = 0
$global:said = $false
$global:inAlt = $false
$global:armedOk = $false
$global:flash = 0
$global:approvalVisible = $false
$global:heldApproval = $null
$global:approvalSelection = ''
$global:approvalKeyboard = $true
$global:approvalInputBatch = $false
$global:approvalDiscardPending = $false
$global:approvalBusy = $false
$global:approvalCanConfirm = $true
$global:approvalNotice = ''
$global:approvalScroll = 0
$global:approvalPageSize = 1
$global:approvalMaxScroll = 0
$global:approvalLines = @()
$global:approvalWrapWidth = 0
$global:approvalScreenSize = ''
$global:approvalNeedsClear = $false
$global:drawBuffer = $null
$global:approvalOcclusion = $null
$global:frameCols = 100

# Visible length: box math must ignore ANSI colour codes, or a coloured value
# counts hundreds of escape chars and blows past the column width.
function VisLen([string]$s) { if ($null -eq $s) { return 0 } return ($s -replace ([char]27 + '\[[0-9;]*m'), '').Length }

function Clamp([string]$s, [int]$n) {
  if ($null -eq $s) { return '' }
  $s = ($s -replace '[\r\n\t]', ' ')
  if ((VisLen $s) -gt $n) { $s = ($s -replace ([char]27 + '\[[0-9;]*m'), ''); return $s.Substring(0, [Math]::Max(0, $n - 1)) + [char]0x2026 }
  return $s
}

# ---- target / state ----------------------------------------------------------
$hostName = $env:COMPUTERNAME
$userName = $env:USERNAME
$psv = $PSVersionTable.PSVersion.ToString()
$elevated = $false
try { $elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) } catch {}

$state = 'connecting'
$curIntent = '-'
$curWhy = ''
$curRisk = ''
$lastLine = '-'
$lastCol = 240
$ranCount = 0
$startedAt = Get-Date
$runStart = Get-Date
$pauseEnd = Get-Date
$conn = 'connected'

# ---- drawing -----------------------------------------------------------------
# The five-line logo, drawn with a purple gradient and a highlight band that
# sweeps down the letters a little on each frame, so the banner shimmers.
$LOGO = @(
  ' _____                   ____  _          _ _ ',
  '|_   _|__ _ __ ___  _ __/ ___|| |__   ___| | |',
  '  | |/ _ \ ''_ @ _ \| ''_ \___ \| ''_ \ / _ \ | |',
  '  | |  __/ | | | | | |_) |__) | | | |  __/ | |',
  '  |_|\___|_| |_| |_| .__/____/|_| |_|\___|_|_|',
  '                   |_|                        '
)
$LOGO = @($LOGO | ForEach-Object { $_.Replace('@', [char]96) })
$GRAD = @(55, 92, 93, 99, 105, 141)

# ANSI writes are not atomic on a terminal, even inside one Console.Write.
# Never emit background text OR erase-to-end-of-line across the popup's cells.
function ANSI-Slice([string]$text, [int]$start, [int]$length) {
  $result = New-Object System.Text.StringBuilder
  $pos = 0; $end = $start + $length
  foreach ($token in [regex]::Matches($text, ([string][char]27 + '\[[0-9;]*m|[^' + [char]27 + ']+'))) {
    if ($pos -ge $end) { break }
    if ($token.Value[0] -eq [char]27) { $null = $result.Append($token.Value) }
    else {
      # Slice plain runs in bulk, not one PowerShell iteration per character.
      $from = [Math]::Max(0, $start - $pos)
      $to = [Math]::Min($token.Length, $end - $pos)
      if ($to -gt $from) { $null = $result.Append($token.Value.Substring($from, $to - $from)) }
      $pos += $token.Length
    }
  }
  return $result.ToString()
}
function Dashboard-Line([int]$row, [int]$left, [string]$text) {
  $mask = $global:approvalOcclusion
  if (-not $mask -or $row -lt $mask.top -or $row -gt $mask.bottom) {
    Put (At $row $left); Put ($text + $EL)
    return
  }
  # Replace EL with explicit spaces, and emit only the spans beside the modal.
  # Keep its shadow protected as well; it must not blank the modal each frame.
  $text += ' ' * [Math]::Max(0, $global:frameCols - $left - (VisLen $text))
  $before = [Math]::Max(0, $mask.left - $left)
  if ($before -gt 0) { Put (At $row $left); Put ($RST + (ANSI-Slice $text 0 $before) + $RST) }
  $after = [Math]::Max($left, $mask.right + 1)
  $remaining = $global:frameCols - $after
  if ($remaining -gt 0) { Put (At $row $after); Put ($RST + (ANSI-Slice $text ($after - $left) $remaining) + $RST) }
}

function Banner($rowOff) {
  $hp = ([Math]::Floor($global:frame / 2)) % ($LOGO.Count + 5)
  for ($i = 0; $i -lt $LOGO.Count; $i++) {
    $col = $GRAD[$i]
    $d = $i - ($hp - 2)
    if ($d -eq 0) { $col = 183 } elseif ($d -eq 1 -or $d -eq -1) { $col = 141 }
    $line = (Col $col) + $LOGO[$i] + $RST
    if ($i -eq 1) { $line += (Col 240) + '   auto-run agent' + $RST }
    if ($i -eq 2) { $line += (Col 15) + '   ' + $instance + $RST }
    Dashboard-Line ($rowOff + $i) 5 $line
  }
}

function Width { $cols = 100; try { $cols = [Console]::WindowWidth } catch {}; if ($cols -lt 40) { $cols = 40 }; return [Math]::Min($cols - 6, 132) }

function BoxTop($row, $spc, $bcol) {
  $W = Width
  $seg = 2 + 3 + 9 + 10
  $dash = $W - $seg - 1; if ($dash -lt 0) { $dash = 0 }
  Dashboard-Line $row 4 ((Col $bcol) + ([char]0x256D) + ([char]0x2500) + (Col 141) + ' ' + $spc + ' ' + (Col 15) + $instance + (Col 240) + ' auto-run ' + (Col $bcol) + (([string][char]0x2500) * $dash) + ([char]0x256E) + $RST)
}
function BoxRule($row, $bcol) {
  $W = Width
  Dashboard-Line $row 4 ((Col $bcol) + ([char]0x251C) + (([string][char]0x2500) * ($W - 2)) + ([char]0x2524) + $RST)
}
function BoxBot($row, $bcol) {
  $W = Width
  Dashboard-Line $row 4 ((Col $bcol) + ([char]0x2570) + (([string][char]0x2500) * ($W - 2)) + ([char]0x256F) + $RST)
}
function BoxRow($row, $label, $value, $vcol, $bcol) {
  $W = Width
  $v = Clamp $value ($W - 12)
  $line = (Col $bcol) + ([char]0x2502) + $RST + ' ' + (Col 244) + ('{0,-9}' -f $label) + $RST + (Col $vcol) + $v + $RST
  $pad = $W - 12 - (VisLen $v); if ($pad -lt 0) { $pad = 0 }
  $line += (' ' * $pad) + (Col $bcol) + ([char]0x2502) + $RST
  Dashboard-Line $row 4 $line
}

# Knight-rider loader with a soft trailing gradient.
function Loader($frame, $width) {
  $span = ($width * 2) - 2
  $pos = $frame % $span
  if ($pos -ge $width) { $pos = $span - $pos }
  $s = ''
  for ($i = 0; $i -lt $width; $i++) {
    $d = [Math]::Abs($i - $pos)
    if ($d -eq 0) { $s += (Col 183) + ([char]0x2588) } elseif ($d -eq 1) { $s += (Col 141) + ([char]0x2593) } elseif ($d -eq 2) { $s += (Col 99) + ([char]0x2592) } else { $s += (Col 54) + ([char]0x2591) }
  }
  return $s + $RST
}

# The connected heartbeat: a bright band slides along a dim rule and loops, so
# there is always motion while the link is up, whether or not a command is running.
function Heartbeat($frame, $width) {
  $pos = $frame % ($width + 8)
  $s = ''
  for ($i = 0; $i -lt $width; $i++) {
    $d = $pos - $i
    if ($d -eq 0 -or $d -eq 1) { $s += (Col 183) + ([char]0x2501) }
    elseif ($d -eq 2) { $s += (Col 141) + ([char]0x2501) }
    elseif ($d -eq 3) { $s += (Col 98) + ([char]0x2500) }
    else { $s += (Col 54) + ([char]0x2500) }
  }
  return $s + $RST
}

function StatusText {
  switch ($state) {
    'connecting' { return @('connecting', 208) }
    'waiting'    { return @('ready for the next step', 40) }
    'running'    { return @('working', 220) }
    'sending'    { return @('sending result', 44) }
    'paused'     { return @('paused', 141) }
    'stopped'    { return @('stopped', 240) }
    default      { return @($state, 250) }
  }
}

$PT = 9
function Draw {
  if ($global:approvalVisible) { Read-ApprovalKey }
  if (-not $fancy) { return }
  $global:drawBuffer = New-Object System.Text.StringBuilder
  try {
  if ($global:approvalNeedsClear) { Put ($E + '[2J'); $global:approvalNeedsClear = $false }
  $sz = Console-Size
  $global:frameCols = $sz.cols
  $global:approvalOcclusion = $null
  if ($global:approvalVisible) {
    $sizeKey = [string]$sz.cols + ':' + [string]$sz.rows
    if ($global:approvalScreenSize -and $sizeKey -ne $global:approvalScreenSize) { Put ($E + '[2J') }
    $global:approvalScreenSize = $sizeKey
  }
  $global:frame++
  $dot = $SP[$global:spin % $SP.Count]; $global:spin++
  if ($global:approvalVisible -and ($sz.cols -lt 76 -or $sz.rows -lt 25)) {
    # A short/narrow terminal cannot fit the full dashboard. Keep a live compact
    # backdrop, and keep every popup coordinate inside the actual viewport.
    Put (At 1 2); Put ((Col 141) + (Clamp ('TempShell ' + $dot + ' connected') ($sz.cols - 3)) + $RST + $EL)
    Draw-Approval $sz
    return
  }
  if ($global:approvalVisible) { $global:approvalOcclusion = Approval-Rect $sz }
  $st = StatusText
  # One steady colour per state. An animated border reads as a flash, not as life.
  $bcol = 92; if ($state -eq 'paused') { $bcol = 98 } elseif ($state -eq 'stopped') { $bcol = 240 }

  Banner ($PT - 7)
  $adm = 'not admin'; if ($elevated) { $adm = 'admin' }
  BoxTop ($PT + 0) $dot $bcol
  BoxRow ($PT + 1) 'target' ("$hostName  $([char]0x00B7)  $userName  $([char]0x00B7)  PS $psv  $([char]0x00B7)  $adm") 15 $bcol
  BoxRow ($PT + 2) 'session' $title 250 $bcol
  BoxRule ($PT + 3) $bcol

  BoxRow ($PT + 4) 'status' $st[0] $st[1] $bcol

  # The human status line: what this step is doing, from the web side. Brighter
  # for a beat when it changes, and tinted amber while a risky step runs.
  $dcol = 253; if ($global:flash -gt 0) { $dcol = 231; $global:flash-- } elseif ($state -ne 'running') { $dcol = 250 }
  if ($state -eq 'running' -and $curRisk -eq 'risky') { $dcol = 214 }
  # "doing" only while a command runs. Between commands the row keeps the last
  # step but is labelled "previous", so a finished task never reads as in progress.
  $dlab = 'doing'; if ($state -ne 'running' -and $curIntent -ne '-') { $dlab = 'previous' }
  BoxRow ($PT + 5) $dlab $curIntent $dcol $bcol
  BoxRow ($PT + 6) 'why' $curWhy 244 $bcol
  BoxRule ($PT + 7) $bcol

  if ($state -eq 'running') {
    $secs = ((Get-Date) - $runStart).TotalSeconds
    BoxRow ($PT + 8) 'working' ((Loader $global:spin 22) + ('  {0,5:0.0}s' -f $secs)) 170 $bcol
  } elseif ($state -eq 'paused') {
    $left = [int][Math]::Ceiling(($pauseEnd - (Get-Date)).TotalSeconds); if ($left -lt 0) { $left = 0 }
    $bar = Loader $global:spin 22
    BoxRow ($PT + 8) 'reviving' ($bar + ('   closes in {0}:{1:00}' -f [int]($left/60), ($left % 60))) 141 $bcol
  } elseif ($state -eq 'stopped') {
    BoxRow ($PT + 8) '' '' 240 $bcol
  } else {
    # Connected and idle: the heartbeat keeps moving so the link never looks dead.
    BoxRow ($PT + 8) 'link' ((Heartbeat $global:frame 22) + '   connected') 141 $bcol
  }
  BoxRule ($PT + 9) $bcol

  BoxRow ($PT + 10) 'result' $lastLine $lastCol $bcol
  BoxRule ($PT + 11) $bcol

  $up = ((Get-Date) - $startedAt).TotalSeconds
  $statsTxt = ("ran $ranCount   $([char]0x00B7)   up {0:0}s   $([char]0x00B7)   $conn" -f $up)
  BoxRow ($PT + 12) 'stats' $statsTxt 240 $bcol
  BoxBot ($PT + 13) $bcol

  Put (At ($PT + 15) 4)
  if ($state -eq 'paused') {
    Put ((Col 141) + 'Revive from Claude to keep going, or Ctrl+C to close now.' + $RST + $EL)
  } else {
    Put ((Col 240) + 'Ctrl+C to stop' + $RST + $EL)
  }
  if ($global:approvalVisible) { Draw-Approval $sz }
  } finally {
    # Buffer to reduce output calls. Occlusion above, not this buffer, prevents
    # paint-through when the terminal presents the individual ANSI operations.
    $frameText = $global:drawBuffer.ToString()
    $global:drawBuffer = $null
    [Console]::Write($frameText)
  }
}

function Plain([string]$m, [int]$c) {
  if ($fancy) { return }
  $fg = 'Gray'
  if ($c -eq 40) { $fg = 'Green' } elseif ($c -eq 220) { $fg = 'Yellow' } elseif ($c -eq 196) { $fg = 'Red' } elseif ($c -eq 44) { $fg = 'Cyan' } elseif ($c -eq 141) { $fg = 'Magenta' }
  Write-Host $m -ForegroundColor $fg
}

# The parting screen: leave the alternate buffer, wipe the pasted wall of code
# from the normal screen, and rest on the logo and a sign-off instead.
function Goodbye {
  if ($global:said) { return }
  $global:said = $true
  if (-not $global:armedOk) {
    if ($fancy -and $global:inAlt) { Put ($E + '[?25h'); Put ($E + '[?1049l') }
    return
  }
  if ($fancy) {
    Put ($E + '[?25h')
    if ($global:inAlt) { Put ($E + '[?1049l'); $global:inAlt = $false }
    Put ($E + '[2J'); Put ($E + '[H')
    for ($i = 0; $i -lt $LOGO.Count; $i++) {
      Put (At (2 + $i) 5); Put ((Col $GRAD[$i]) + $LOGO[$i] + $RST)
    }
    Put (At 9 5);  Put ((Col 141) + $BOLD + 'see ya later' + $RST)
    Put (At 10 5); Put ((Col 240) + "session closed  $([char]0x00B7)  ran $ranCount command(s)" + $RST)
    Put (At 12 1)
  } else {
    Write-Host ''
    Write-Host 'TempShell - see ya later.' -ForegroundColor Magenta
  }
}

# Normalise a stream: drop CR (so CRLF and lone CR both become LF) and trim
# trailing whitespace, so stdout and stderr share one line-ending convention.
function NL([string]$s) { if ($null -eq $s) { return '' } return ($s -replace [char]13, '').TrimEnd() }

# Split an over-long stream head+tail: console output puts the exceptions and
# summaries at the END, so keep both ends and mark the gap.
function Trunc([string]$s) {
  if ($null -eq $s) { return @('', $false) }
  if ($s.Length -le $CAP) { return @($s, $false) }
  $head = 60000; $tail = 40000
  $dropped = $s.Length - $head - $tail
  $mark = [char]10 + '... [tempshell trimmed ' + $dropped + ' chars] ...' + [char]10
  return @(($s.Substring(0, $head) + $mark + $s.Substring($s.Length - $tail)), $true)
}

# Run one command in its own runspace, streaming output into a collection so a
# throw, a parse error or a timeout cannot swallow what was already produced.
# A command that does not finish normally never reports status 'ok'.
function Invoke-Cmd($cmd, $limit, $asJson) {
  # Per-command cap when the poster asked for one, else the agent default.
  # Clamped here too: the server is not the only thing that can post a command.
  $cap = $TIMEOUT
  if ($limit) { $cap = [int]$limit; if ($cap -lt 1) { $cap = 1 }; if ($cap -gt 600) { $cap = 600 } }
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  $ps = [PowerShell]::Create()
  $null = $ps.AddScript('$OutputEncoding=[System.Text.Encoding]::UTF8; try{[Console]::OutputEncoding=[System.Text.Encoding]::UTF8}catch{}').AddStatement().AddScript($cmd + [char]10 + '$global:__tsReachedEnd = $true')
  $out = New-Object System.Management.Automation.PSDataCollection[psobject]
  $in  = New-Object System.Management.Automation.PSDataCollection[psobject]
  $in.Complete()
  $term = $null; $timedOut = $false
  try {
    $h = $ps.BeginInvoke($in, $out)
    while (-not $h.IsCompleted) {
      if ($sw.Elapsed.TotalSeconds -ge $cap) { $ps.Stop(); $timedOut = $true; break }
      Draw; Start-Sleep -Milliseconds 110
    }
    if (-not $timedOut) { $null = $ps.EndInvoke($h) }
  } catch { $term = $_ }
  $sw.Stop()

  $so = NL ($out | Out-String -Width 200)
  $info = @($ps.Streams.Information | ForEach-Object { $_.ToString() }) -join [char]10
  if ($info) { $info = NL $info; if ($so) { $so = $so + [char]10 + $info } else { $so = $info } }

  $errRecords = @()
  foreach ($er in $ps.Streams.Error) {
    $ln = $null; if ($er.InvocationInfo -and $er.InvocationInfo.ScriptLineNumber -gt 0) { $ln = $er.InvocationInfo.ScriptLineNumber }
    $tg = $null; if ($null -ne $er.TargetObject) { $tg = [string]$er.TargetObject }
    $errRecords += [ordered]@{ message = (NL ([string]$er.Exception.Message)); fq_error_id = [string]$er.FullyQualifiedErrorId; category = [string]$er.CategoryInfo.Category; exception_type = [string]$er.Exception.GetType().FullName; target = $tg; script_line = $ln }
  }
  $errLines = @($ps.Streams.Error | ForEach-Object { [string]$_.Exception.Message })
  if ($term) {
    $rec = $term; $unwrapped = $false
    $scan = $term.Exception
    while ($scan) {
      if (($scan -is [System.Management.Automation.ActionPreferenceStopException]) -and $scan.ErrorRecord) { $rec = $scan.ErrorRecord; $unwrapped = $true; break }
      $scan = $scan.InnerException
    }
    $ex = $rec.Exception
    while ($ex.InnerException) { $ex = $ex.InnerException }
    $ln = $null
    if ($unwrapped -and $rec.InvocationInfo -and $rec.InvocationInfo.ScriptLineNumber -gt 0) { $ln = $rec.InvocationInfo.ScriptLineNumber }
    $tg = $null; if ($null -ne $rec.TargetObject) { $tg = [string]$rec.TargetObject }
    $errLines += [string]$ex.Message
    $errRecords += [ordered]@{ message = (NL ([string]$ex.Message)); fq_error_id = [string]$rec.FullyQualifiedErrorId; category = [string]$rec.CategoryInfo.Category; exception_type = [string]$ex.GetType().FullName; target = $tg; script_line = $ln }
  }
  foreach ($wn in $ps.Streams.Warning) { $errLines += 'WARNING: ' + [string]$wn.Message }
  foreach ($vb in $ps.Streams.Verbose) { $errLines += 'VERBOSE: ' + [string]$vb.Message }
  foreach ($db in $ps.Streams.Debug)   { $errLines += 'DEBUG: '   + [string]$db.Message }
  if ($timedOut) { $errLines += "Command exceeded $cap seconds and was stopped." }
  $se = NL ($errLines -join [char]10)

  $lec = $null
  try { $lec = $ps.Runspace.SessionStateProxy.PSVariable.GetValue('LASTEXITCODE') } catch { }
  $reachedEnd = $false
  try { $reachedEnd = [bool]$ps.Runspace.SessionStateProxy.PSVariable.GetValue('__tsReachedEnd') } catch { }
  $exitedEarly = ((-not $reachedEnd) -and (-not $term) -and (-not $timedOut) -and ($errRecords.Count -eq 0))
  if ($exitedEarly) { $errLines += 'Script called exit before completing. PowerShell does not surface the exit code through the agent, so it is reported as a failure without a code.'; $se = NL ($errLines -join [char]10) }
  $nativeFail = (($null -ne $lec) -and ([int]$lec -ne 0))
  if ($nativeFail -and ($errRecords.Count -eq 0)) {
    $errRecords += [ordered]@{ message = ('A native command exited with code ' + [int]$lec + '.'); fq_error_id = 'NativeExitCode'; category = 'NotSpecified'; exception_type = ''; target = $null; script_line = $null }
  }
  $hadErr = ([bool]$term) -or ($errRecords.Count -gt 0) -or $timedOut -or $exitedEarly -or $nativeFail
  if ($timedOut) { $status = 'timeout' } elseif ($hadErr) { $status = 'error' } else { $status = 'ok' }
  try { $ps.Dispose() } catch { }

  # For format=json: serialize the raw pipeline objects, not the rendered text.
  # Pre-serialized to a string here so the outer result payload does not have to
  # walk (and possibly choke on) live objects.
  $data = $null
  if ($asJson) { try { $data = @($out) | ConvertTo-Json -Depth 4 -Compress } catch { $data = '"json conversion failed: ' + ($_.Exception.Message -replace '"','') + '"' } }
  return @{ stdout = "$so"; stderr = "$se"; exit_code = $(if ($null -ne $lec) { [int]$lec } else { $null }); status = $status; had = $hadErr; ms = $sw.ElapsedMilliseconds; errors = $errRecords; data = $data }
}

# Run an HTTP request in its own runspace, drawing at a steady rate while it is in
# flight. The dashboard used to redraw only when a long poll returned, so idle
# animation stuttered while a running command animated smoothly; now every state
# advances at the same cadence regardless of what the network is doing.
function Get-Async($url, $hdr, $timeoutSec, $method = 'GET', $body = $null) {
  $ps = [PowerShell]::Create()
  $null = $ps.AddScript({
    param($u, $h, $t, $m, $b)
    try {
      $request = @{ Uri = $u; Headers = $h; TimeoutSec = $t; UseBasicParsing = $true; Method = $m; ErrorAction = 'Stop' }
      if ($m -eq 'POST') { $request.ContentType = 'application/json'; $request.Body = $b }
      $wr = Invoke-WebRequest @request
      return @{ ok = $true; text = [System.Text.Encoding]::UTF8.GetString($wr.RawContentStream.ToArray()) }
    } catch {
      $code = 0
      try { $code = [int]$_.Exception.Response.StatusCode.value__ } catch {}
      return @{ ok = $false; code = $code }
    }
  }).AddArgument($url).AddArgument($hdr).AddArgument($timeoutSec).AddArgument($method).AddArgument($body)
  $res = $null
  try {
    $h = $ps.BeginInvoke()
    while (-not $h.IsCompleted) { Draw; Start-Sleep -Milliseconds 110 }
    $res = @($ps.EndInvoke($h))[0]
  } catch { $res = $null }
  try { $ps.Dispose() } catch {}
  if ($null -eq $res) { return @{ ok = $false; code = 0 } }
  return $res
}

# Animate in place for a stretch, instead of a dead Start-Sleep.
function Idle($ms) {
  $until = (Get-Date).AddMilliseconds($ms)
  while ((Get-Date) -lt $until) { Draw; Start-Sleep -Milliseconds 110 }
}

# A terminal modal, painted over the still-animated dashboard in the SAME
# alternate buffer. Never leave that buffer just to ask for approval.
function Approval-Text([string]$s) { return ($s -replace '[\x00-\x08\x0B-\x1F\x7F-\x9F]', '') }
function Console-Size {
  $cols = 100; $rows = 30
  try { if ([Console]::WindowWidth -gt 0) { $cols = [Console]::WindowWidth }; if ([Console]::WindowHeight -gt 0) { $rows = [Console]::WindowHeight } } catch {}
  return @{ cols = $cols; rows = $rows }
}
function Approval-Notice([string]$text) {
  $global:approvalNotice = $text
  if (-not $fancy -and -not $global:approvalInputBatch) { Write-Host $text -ForegroundColor Yellow }
}
function Clear-Approval {
  if (-not $global:approvalVisible) { return }
  $global:approvalVisible = $false
  $global:heldApproval = $null
  $global:approvalSelection = ''
  $global:approvalNeedsClear = $true
  $global:approvalScreenSize = ''
}
function Show-Approval($held) {
  if ($global:heldApproval -and $global:heldApproval.seq -eq $held.seq) { return }
  $global:heldApproval = $held
  $global:approvalVisible = $true
  $global:approvalSelection = ''
  $global:approvalNotice = 'Choose A or D, then Enter. Esc cancels.'
  $global:approvalKeyboard = $true
  $global:approvalScroll = 0
  $global:approvalWrapWidth = 0
  if (-not $fancy) {
    Write-Host ''
    Write-Host ('=== APPROVAL NEEDED - command #' + $held.seq + ' ===') -ForegroundColor Yellow
    Write-Host (Approval-Text ([string]$held.intent)) -ForegroundColor White
    if ($held.why) { Write-Host ('Why: ' + (Approval-Text ([string]$held.why))) }
    Write-Host 'Full command:' -ForegroundColor Yellow
    Write-Host (Approval-Text ([string]$held.body))
    Write-Host 'A = Approve, D = Deny, then Enter to confirm. Or decide on the web.' -ForegroundColor Yellow
  }
  # Discard keys typed before the request appeared. Enter alone is always inert.
  try { $global:approvalDiscardPending = -not (Discard-ApprovalKeys) } catch {
    $global:approvalKeyboard = $false
    Approval-Notice 'Console input unavailable. Decide on the web.'
  }
}
function Approval-Wrap([string]$text, [int]$width) {
  foreach ($line in ((Approval-Text $text) -split [char]10)) {
    while ($line.Length -gt $width) { $line.Substring(0, $width); $line = $line.Substring($width) }
    $line
  }
}
function Popup-Line($row, $left, $width, [string]$text, $colour = 253) {
  $inner = $width - 4
  $text = Clamp $text $inner
  Put (At $row $left)
  Put ($E + '[48;5;234m' + (Col 214) + [char]0x2502 + ' ' + (Col $colour) + $text)
  Put ((' ' * [Math]::Max(0, $inner - (VisLen $text))) + ' ' + (Col 214) + [char]0x2502 + $RST)
}
function Popup-Rule($row, $left, $width, [char]$first, [char]$last) {
  Put (At $row $left)
  Put ($E + '[48;5;234m' + (Col 214) + $first + (([string][char]0x2500) * ($width - 2)) + $last + $RST)
}
function Approval-Rect($sz) {
  $width = [Math]::Min(82, $sz.cols - 16)
  $height = [Math]::Min(12, $sz.rows - 4)
  $left = [int][Math]::Floor(($sz.cols - $width) / 2) + 1
  $top = [Math]::Min(9, $sz.rows - $height - 1)
  return @{ width = $width; height = $height; left = $left; top = $top; right = ($left + $width + 1); bottom = ($top + $height - 1) }
}
function Draw-Approval($sz) {
  $rect = Approval-Rect $sz
  $width = $rect.width; $height = $rect.height
  # Very tiny windows retain safe controls without drawing outside the viewport.
  if ($width -lt 24 -or $height -lt 8) {
    $global:approvalCanConfirm = $false
    Put (At 2 1); Put ((Col 214) + (Clamp 'Approval needed: use web' ($sz.cols - 1)) + $RST + $EL)
    return
  }
  $global:approvalCanConfirm = $true
  $left = $rect.left; $top = $rect.top
  $inner = $width - 4
  $count = $height - 7
  if ($inner -ne $global:approvalWrapWidth) {
    $held = $global:heldApproval
    $global:approvalLines = @(Approval-Wrap ('Request: ' + [string]$held.intent) $inner)
    if ($held.why) { $global:approvalLines += @(Approval-Wrap ('Why: ' + [string]$held.why) $inner) }
    $global:approvalLines += 'COMMAND (not run):'
    $global:approvalLines += @(Approval-Wrap ([string]$held.body) $inner)
    $global:approvalWrapWidth = $inner
  }
  $global:approvalPageSize = $count
  $global:approvalMaxScroll = [Math]::Max(0, $global:approvalLines.Count - $count)
  $global:approvalScroll = [Math]::Max(0, [Math]::Min($global:approvalScroll, $global:approvalMaxScroll))
  # A subtle offset shadow and an opaque surface: no screen-buffer switch.
  for ($i = 1; $i -lt $height; $i++) {
    # Only the exposed right edge is a shadow. Filling the whole offset box
    # would erase the request text before repainting it, causing another flash.
    Put (At ($top + $i) ($left + $width)); Put ($E + '[48;5;232m' + '  ' + $RST)
  }
  Popup-Rule $top $left $width ([char]0x256D) ([char]0x256E)
  $spinner = $SP[$global:spin % $SP.Count]
  Popup-Line ($top + 1) $left $width ($BOLD + $spinner + ' APPROVAL NEEDED  #' + $global:heldApproval.seq + $RST + $E + '[48;5;234m') 220
  Popup-Rule ($top + 2) $left $width ([char]0x251C) ([char]0x2524)
  for ($i = 0; $i -lt $count; $i++) {
    $index = $global:approvalScroll + $i
    $line = ''; if ($index -lt $global:approvalLines.Count) { $line = $global:approvalLines[$index] }
    Popup-Line ($top + 3 + $i) $left $width $line
  }
  $range = ('{0}-{1}/{2}' -f ($global:approvalScroll + 1), [Math]::Min($global:approvalScroll + $count, $global:approvalLines.Count), $global:approvalLines.Count)
  $scrollHint = $range + '  Up/Down PgUp/PgDn'
  if ($global:approvalMaxScroll -eq 0) { $scrollHint = 'Full request shown. Also on the web.' }
  Popup-Line ($top + $height - 4) $left $width $scrollHint 244
  $yes = (Col 40) + '[A] Approve'; $no = (Col 203) + '[D] Deny'
  if ($global:approvalSelection -eq 'approve') { $yes = $E + '[48;5;40m' + (Col 16) + '[A] APPROVE' + $E + '[48;5;234m' }
  if ($global:approvalSelection -eq 'deny') { $no = $E + '[48;5;203m' + (Col 16) + '[D] DENY' + $E + '[48;5;234m' }
  Popup-Line ($top + $height - 3) $left $width ($yes + '   ' + $no + (Col 244) + '   Enter confirms')
  $notice = $global:approvalNotice
  if ($global:approvalBusy) { $notice = 'Recording decision ' + $spinner }
  Popup-Line ($top + $height - 2) $left $width $notice 220
  Popup-Rule ($top + $height - 1) $left $width ([char]0x2570) ([char]0x256F)
}
function Next-ApprovalKey {
  if ([Console]::KeyAvailable) { return [Console]::ReadKey($true).Key }
  return $null
}
function Discard-ApprovalKeys {
  for ($i = 0; $i -lt 2048; $i++) { if ($null -eq (Next-ApprovalKey)) { return $true } }
  return $false
}
function Read-ApprovalKey {
  if ($global:approvalBusy -or -not $global:approvalKeyboard -or -not $global:heldApproval) { return }
  $noticeBefore = $global:approvalNotice
  $global:approvalInputBatch = $true
  try {
    if ($global:approvalDiscardPending) {
      # An oversized stale queue is discarded across bounded updates. Do not
      # interpret its tail as fresh input merely because one batch hit its cap.
      $global:approvalDiscardPending = -not (Discard-ApprovalKeys)
      return
    }
    # Drain a burst before the next render; one key per 110ms animation tick
    # created a minutes-long replay queue after rapid typing or key-repeat.
    # The bound still lets the UI/network progress under continuous input.
    for ($i = 0; $i -lt 2048; $i++) {
      $key = Next-ApprovalKey
      if ($null -eq $key) { break }
      $confirming = $key -eq [ConsoleKey]::Enter -and [bool]$global:approvalSelection
      Handle-ApprovalKey $key
      if ($confirming -or -not $global:heldApproval) {
        # A confirmation ends this batch. Never replay typeahead into a retry
        # or a different request, including keys typed during the HTTP POST.
        $global:approvalDiscardPending = -not (Discard-ApprovalKeys)
        break
      }
    }
  } catch { $global:approvalKeyboard = $false; Approval-Notice 'Console input unavailable. Decide on the web.' }
  finally {
    $global:approvalInputBatch = $false
    if (-not $fancy -and $global:heldApproval -and $global:approvalNotice -ne $noticeBefore) { Write-Host $global:approvalNotice -ForegroundColor Yellow }
  }
}
function Handle-ApprovalKey($key) {
  if ($global:approvalBusy -or -not $global:heldApproval) { return }
  if ($key -eq [ConsoleKey]::A) { $global:approvalSelection = 'approve'; Approval-Notice 'Approve selected. Enter confirms; Esc cancels.' }
  elseif ($key -eq [ConsoleKey]::D) { $global:approvalSelection = 'deny'; Approval-Notice 'Deny selected. Enter confirms; Esc cancels.' }
  elseif ($key -eq [ConsoleKey]::Escape) { $global:approvalSelection = ''; Approval-Notice 'Selection cancelled. Choose A or D.' }
  elseif ($key -eq [ConsoleKey]::DownArrow) { $global:approvalScroll = [Math]::Min($global:approvalMaxScroll, $global:approvalScroll + 1) }
  elseif ($key -eq [ConsoleKey]::UpArrow) { $global:approvalScroll = [Math]::Max(0, $global:approvalScroll - 1) }
  elseif ($key -eq [ConsoleKey]::PageDown) { $global:approvalScroll = [Math]::Min($global:approvalMaxScroll, $global:approvalScroll + $global:approvalPageSize) }
  elseif ($key -eq [ConsoleKey]::PageUp) { $global:approvalScroll = [Math]::Max(0, $global:approvalScroll - $global:approvalPageSize) }
  elseif ($key -eq [ConsoleKey]::Home) { $global:approvalScroll = 0 }
  elseif ($key -eq [ConsoleKey]::End) { $global:approvalScroll = $global:approvalMaxScroll }
  elseif ($key -eq [ConsoleKey]::Enter -and $global:approvalSelection) {
    if ($fancy -and -not $global:approvalCanConfirm) { Approval-Notice 'Enlarge the window or decide on the web.'; return }
    $decision = @{ approve = ($global:approvalSelection -eq 'approve') } | ConvertTo-Json
    $global:approvalSelection = ''
    $global:approvalBusy = $true
    try {
      # Keep drawing the popup, logo and heartbeat even while the POST is in flight.
      $sent = Get-Async "$base/x/$slug/decision/$($global:heldApproval.seq)" $hdr 6 'POST' $decision
      if ($sent.ok) { Clear-Approval } else { Approval-Notice 'Not confirmed. Refreshing; web may have decided.' }
    } finally { $global:approvalBusy = $false }
  }
}

# ---- arm (on a clean alternate screen when fancy) ----------------------------
# ${rearm} is empty for a normal paste. When the agent is re-launched after a
# reboot by its logon entry, the server bakes an executor token in here, so it
# skips the prompt and the /arm call and comes straight back armed.
$rearm = '${rearm}'
if ($fancy) { Put ($E + '[?1049h'); Put ($E + '[2J'); Put ($E + '[H'); $global:inAlt = $true; Banner ($PT - 7); Put (At ($PT + 1) 5) }
if ($rearm) {
  $tok = $rearm
} else {
  $pin = Read-Host '   Arming code from Claude'
  $armBody = @{ code = $pin; host = $hostName; user = $userName; ps = $psv; elevated = $elevated } | ConvertTo-Json
  try {
    $armed = Invoke-RestMethod "$base/x/$slug/arm" -Method Post -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($armBody))
  } catch {
    $global:said = $true
    if ($fancy -and $global:inAlt) { Put ($E + '[?1049l'); Put ($E + '[?25h') }
    # The server says whether the code was wrong (retype it) or expired (ask for
    # a fresh one); show that rather than a guess that lumps both together.
    $why = 'wrong or expired code'
    try { $m = ($_.ErrorDetails.Message | ConvertFrom-Json).error; if ($m) { $why = $m } } catch {}
    Write-Host ('   Arming failed - ' + $why) -ForegroundColor Red
    return
  }
  $tok = $armed.token
}
$hdr = @{ Authorization = "Bearer $tok" }
$global:armedOk = $true
$state = 'waiting'
if ($fancy) { Put ($E + '[2J'); Put ($E + '[?25l'); Draw } else { Plain "Armed on $hostName as $userName (PS $psv, elevated $elevated). Ctrl+C to stop." 40 }

# ---- main loop ---------------------------------------------------------------
try {
  $running = $true
  while ($running) {
    # A long server-side wait is fine now that it no longer freezes the redraw.
    $pollSeconds = 20; if ($global:approvalVisible) { $pollSeconds = 1 }
    $pr = Get-Async "$base/x/$slug/poll?timeout=$pollSeconds&approvals=1" $hdr 40
    if (-not $pr.ok) {
      if ($pr.code -eq 401) { $conn = 'ended'; break }
      $global:approvalSelection = ''
      $conn = 'reconnecting'; if ($state -ne 'paused') { $state = 'waiting' }
      Idle 800
      continue
    }
    $conn = 'connected'
    $c = $pr.text | ConvertFrom-Json

    if ($c.rearm_token) {
      # Reboot persistence is armed: write a one-shot logon entry that fetches a
      # pre-armed agent after the next restart. Idempotent; rewritten each poll.
      try {
        $rk = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\RunOnce'
        if (-not (Test-Path $rk)) { New-Item -Path $rk -Force | Out-Null }
        # Remember the window this agent runs in (Terminal or console, pwsh or
        # 5.1, elevated or not) so /relaunch brings it back the same way.
        $hk = 'powershell'; if ($PSVersionTable.PSEdition -eq 'Core') { $hk = 'pwsh' }
        $q = '&h=' + $hk
        if ($env:WT_SESSION) { $q += '&wt=1' }
        if ($elevated) { $q += '&a=1' }
        $rc = 'powershell -NoProfile -WindowStyle Hidden -Command "irm ''' + $base + '/x/' + $slug + '/relaunch?t=' + $c.rearm_token + $q + ''' | iex"'
        New-ItemProperty -Path $rk -Name 'TempShellRearm' -Value $rc -PropertyType String -Force | Out-Null
      } catch {}
    }

    if ($c.stop) {
      Clear-Approval
      # Do not tear down: hold a revivable pause so the owner can pick this
      # session back up within the window. Poll ping (which claims nothing) to
      # learn the moment they resume; on timeout, sign off.
      $state = 'paused'; $conn = 'connected'; $pauseEnd = (Get-Date).AddSeconds($PAUSE)
      $revived = $false
      while ((Get-Date) -lt $pauseEnd) {
        $pg = Get-Async "$base/x/$slug/ping" $hdr 6
        if ($pg.ok) {
          if (-not (($pg.text | ConvertFrom-Json).stopped)) { $revived = $true; break }
        } elseif ($pg.code -eq 401) { break }
        Idle 900
      }
      if ($revived) { $state = 'waiting'; $conn = 'connected'; $lastLine = 'revived'; $lastCol = 40; Draw; continue }
      break
    }

    if ($c.awaiting_approval) { Show-Approval $c.awaiting_approval; Idle 1000; continue }
    Clear-Approval

    if ($c.timed_out) { if ($state -ne 'waiting') { $state = 'waiting' }; Draw; continue }

    $curIntent = if ($c.intent) { [string]$c.intent } else { [string]$c.body }
    $curWhy = if ($c.why) { [string]$c.why } else { '' }
    $curRisk = [string]$c.risk
    $mode = [string]$c.run_mode
    $global:flash = 4
    $state = 'running'; $runStart = Get-Date
    Plain ("> " + $curIntent) 44

    if ($mode -eq 'upload') {
      # Pull a file OFF the machine: read the path in the body, POST the bytes.
      # 5.1 has no -Form, so send raw octet-stream with name+seq in the query.
      $path = ([string]$c.body).Trim()
      $ok = $false; $msg = ''
      try {
        $fi = Get-Item -LiteralPath $path -ErrorAction Stop
        if ($fi.PSIsContainer) { $msg = 'that path is a folder, not a file' }
        elseif ($fi.Length -gt 26214400) { $msg = ('file is {0:0.0} MB, over the 25 MB limit' -f ($fi.Length / 1MB)) }
        else {
          $bytes = [System.IO.File]::ReadAllBytes($fi.FullName)
          $u = "$base/x/$slug/upload?seq=$($c.seq)&name=$([uri]::EscapeDataString($fi.Name))"
          Invoke-RestMethod $u -Method Post -Headers $hdr -ContentType 'application/octet-stream' -Body $bytes -TimeoutSec 120 | Out-Null
          $ok = $true
        }
      } catch { $msg = $_.Exception.Message }
      if (-not $ok) {
        # The server writes the result on success; on failure the agent must, so
        # whoever is waiting on this seq is released instead of blocking.
        $eb = @{ seq = $c.seq; stdout = ''; stderr = ("Upload failed: " + $msg); exit_code = $null; duration_ms = $null; status = 'error'; truncated = $false; had_errors = $true; errors = @() } | ConvertTo-Json -Depth 4
        for ($try = 0; $try -lt 4; $try++) { try { Invoke-RestMethod "$base/x/$slug/result" -Method Post -Headers $hdr -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($eb)) | Out-Null; break } catch { Start-Sleep -Seconds 2 } }
      }
      $ranCount++; $curRisk = ''
      if ($ok) { $lastLine = 'uploaded'; $lastCol = 40 } else { $lastLine = 'upload failed'; $lastCol = 196 }
      $state = 'waiting'; Draw
      continue
    }

    $r = Invoke-Cmd $c.body $c.timeout_seconds ($mode -eq 'json')

    $to = Trunc $r.stdout; $te = Trunc $r.stderr
    $out = $to[0]; $err = $te[0]; $truncated = ($to[1] -or $te[1])

    $state = 'sending'; Draw
    $payload = @{ seq = $c.seq; stdout = $out; stderr = $err; exit_code = $r.exit_code; duration_ms = $r.ms; status = $r.status; truncated = $truncated; had_errors = $r.had; errors = $r.errors }
    if ($mode -eq 'json' -and $r.data) { $payload.data = [string]$r.data }
    $body = $payload | ConvertTo-Json -Depth 5
    for ($try = 0; $try -lt 4; $try++) {
      try { Invoke-RestMethod "$base/x/$slug/result" -Method Post -Headers $hdr -ContentType 'application/json; charset=utf-8' -Body ([System.Text.Encoding]::UTF8.GetBytes($body)) | Out-Null; break } catch { Start-Sleep -Seconds 2 }
    }

    $ranCount++
    # Leave $curIntent and $curWhy on the dashboard: the last thing done stays
    # under "doing" until the next command replaces it, rather than blanking to '-'.
    $curRisk = ''
    if ($r.status -eq 'timeout') { $lastLine = 'timed out'; $lastCol = 196 } elseif ($r.had) { $lastLine = ("errors  ({0:0.0}s)" -f ($r.ms / 1000)); $lastCol = 196 } else { $lastLine = ('ok  ({0:0.0}s)' -f ($r.ms / 1000)); $lastCol = 40 }
    Plain ("  " + $lastLine) $lastCol
    $state = 'waiting'
    Draw
  }
} finally {
  # Tell the server we are leaving, so the page flips to "not connected" now
  # rather than after the poll heartbeat goes stale. Best effort: a dead server
  # must not hold up the exit, and before arming there is nothing to tell.
  if ($hdr) { try { Invoke-RestMethod "$base/x/$slug/bye" -Method Post -Headers $hdr -TimeoutSec 3 -UseBasicParsing | Out-Null } catch {} }
  Goodbye
}
}`;
}

function serveFile(c: Context, file: store.StoredFile) {
  let bytes: Buffer;
  try {
    bytes = readFileSync(store.filePath(file.id));
  } catch {
    return c.text('file missing on disk', 410);
  }
  return c.body(new Uint8Array(bytes), 200, {
    'content-type': file.mime,
    'content-length': String(file.size),
    // inline so images render; the filename still applies if you save it
    'content-disposition': `inline; filename="${file.name.replace(/["\\]/g, '')}"`,
    'cache-control': 'private, max-age=86400',
    'x-content-type-options': 'nosniff',
  });
}

/** Errors were stored as JSON text the agent posted; parse defensively. */
function safeData(raw: string): unknown {
  try { return JSON.parse(raw); } catch { return raw; }
}

function safeErrors(json: string): unknown {
  try {
    return JSON.parse(json);
  } catch {
    return undefined;
  }
}

function toApiEntry(e: store.Entry, compact = false) {
  const file = e.file_id ? store.getFile(e.file_id) : null;
  const hasResult = e.run_status != null || e.stderr != null;
  return {
    seq: e.seq,
    author: e.author,
    kind: e.kind,
    // In compact mode the flattened body is dropped when a structured result is
    // present, since body is just stdout+stderr concatenated : halves the bytes
    // on a long output.
    ...(compact && hasResult ? {} : { body: e.body }),
    lang: e.lang,
    created_at: e.created_at,
    ...(e.reply_to != null ? { in_reply_to: e.reply_to } : {}),
    // The action log: what this step does, why, and whether a human had to allow it.
    ...(e.intent ? { intent: e.intent } : {}),
    ...(e.why ? { why: e.why } : {}),
    ...(e.risk ? { risk: e.risk } : {}),
    ...(e.timeout_seconds ? { timeout_seconds: e.timeout_seconds } : {}),
    ...(e.run_mode ? { run_mode: e.run_mode } : {}),
    ...(e.approval ? { approval: e.approval } : {}),
    ...(e.decided_at ? { approval_decided_at: e.decided_at } : {}),
    ...(e.decided_by ? { approval_decided_by: e.decided_by } : {}),
    ...(hasResult
      ? {
          result: {
            stdout: e.stdout ?? e.body,
            stderr: e.stderr ?? '',
            exit_code: e.exit_code ?? null,
            had_errors: Boolean(e.had_errors),
            duration_ms: e.duration_ms ?? null,
            truncated: Boolean(e.truncated),
            status: e.run_status ?? 'ok',
            // Structured error records (message, fq_error_id, category, type,
            // target, script_line) when the agent supplied them.
            ...(e.errors_json ? { errors: safeErrors(e.errors_json) } : {}),
            // ConvertTo-Json of the pipeline output for a json-mode command,
            // returned parsed so a caller can read fields without shaping text.
            ...(e.result_data ? { data: safeData(e.result_data) } : {}),
          },
        }
      : {}),
    ...(file
      ? {
          file: {
            id: file.id,
            name: file.name,
            mime: file.mime,
            size: file.size,
            // Fetchable with the API token, so an image can be downloaded and viewed.
            url: `${config.publicUrl}/api/files/${file.id}`,
          },
        }
      : {}),
  };
}
