import { describe, expect, test, setDefaultTimeout } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { HERMETIC_ENV } from './helpers/hermetic-env'
import { useTmp } from './helpers/tmp.ts'

const mkTmp = useTmp()
setDefaultTimeout(60_000)

/**
 * A model named `gemini-decision*` goes to Google's Decisions API (Gemini Developer API, v1beta):
 * POST {model, input, questions} with `x-goog-api-key`, answers already in Jev's shape. It never falls
 * back to Jev or OpenAI — an A/B against Jev would be contaminated by a silent fallback — so any
 * failure comes back `unavailable`. Every stub is an in-process Bun.serve, so decisionsCall runs in
 * an async child (it blocks on spawnSync).
 */

const ROOT = join(import.meta.dir, '..')
const GKEY = 'g-test-key-not-a-secret'

type Seen = { path: string; headers: Record<string, string>; body: any }

function stub(reply: (body: any) => { status: number; body: string }) {
  const seen: Seen[] = []
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = JSON.parse(await req.text())
      seen.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body })
      const r = reply(body)
      return new Response(r.body, { status: r.status, headers: { 'content-type': 'application/json' } })
    },
  })
  return { server, seen, url: `http://127.0.0.1:${server.port}/v1beta/decisions` }
}

/** Google's documented reply: answers keyed by question, usage in total_input_tokens. */
const googleAnswers = (p: number) => (b: any) => ({
  status: 200,
  body: JSON.stringify({
    answers: Object.fromEntries(Object.entries(b.questions as Record<string, any>).map(([k, q]) => [k,
      q.type === 'choice'
        ? { type: 'choice', choice: p >= 0.5 ? 'VIOLATED' : 'SATISFIED', probabilities: { VIOLATED: p, SATISFIED: 1 - p }, confidence: Math.max(p, 1 - p) }
        : { type: 'noul', noul: p, confidence: Math.max(p, 1 - p) }])),
    usage: { total_input_tokens: 4000, input_tokens_by_modality: [{ modality: 'text', tokens: 4000 }], total_output_tokens: 0, total_tokens: 4000 },
  }),
})
const jevAnswers = (p: number) => (b: any) => ({
  status: 200,
  body: JSON.stringify({
    answers: Object.fromEntries(Object.keys(b.questions).map(k => [k, { type: 'noul', noul: p }])),
    usage: { input_tokens: 500, output_tokens: 3, cost: 0.00002 },
  }),
})
const status = (s: number) => () => ({ status: s, body: JSON.stringify({ error: { code: 'payment_required', message: `upstream ${s}` } }) })

function env(dir: string, jev: string, google: string, oa: string, extra: Record<string, string> = {}) {
  const { OPENAI_API_KEY: _a, OPENAI_DECISIONS_URL: _b, GEMINI_API_KEY: _c, GEMINI_DECISIONS_URL: _d, WORK_HOLD_DECISIONS_MODEL: _e, ...rest } = HERMETIC_ENV
  return {
    ...rest,
    TMPDIR: dir,
    XDG_RUNTIME_DIR: '/nonexistent-so-no-agenix-key',
    WORK_HOLD_JUDGE_TOKEN: 'test-token-not-a-secret',
    WORK_HOLD_DECISIONS_URL: jev,
    GEMINI_DECISIONS_URL: google,
    GEMINI_API_KEY: GKEY,
    OPENAI_DECISIONS_URL: oa,
    OPENAI_API_KEY: 'sk-test',
    JEV_CALL_LOG: join(dir, 'calls.ndjson'),
    JEV_CACHE: 'off',
    JEV_CACHE_DIR: join(dir, 'jev-cache'),
    ...extra,
  }
}

const QS = {
  q0: { type: 'noul', instructions: 'The report is written.' },
  q1: { type: 'choice', instructions: 'Every claim cites a source.', criteria: { VIOLATED: 'A claim has no source.', SATISFIED: 'Every claim has a source.' } },
}

async function decide(e: Record<string, string>, opts = '{ caller: "t-gemini" }', state = 'STATE-G') {
  const p = Bun.spawn(['bun', '-e', `import * as wh from './hooks/work-hold.ts'; ` +
    `console.log(JSON.stringify(wh.decisionsCall(${JSON.stringify(state)}, ${JSON.stringify(QS)}, ${opts})))`],
    { cwd: ROOT, env: e, stdout: 'pipe', stderr: 'pipe' })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  await p.exited
  try {
    return JSON.parse(out)
  } catch {
    throw new Error(`child printed no JSON: ${err.slice(0, 500)}`)
  }
}

function three(g: (b: any) => { status: number; body: string }) {
  return { jev: stub(jevAnswers(0.11)), google: stub(g), oa: stub(jevAnswers(0.22)) }
}
const stop = (s: ReturnType<typeof three>) => { s.jev.server.stop(true); s.google.server.stop(true); s.oa.server.stop(true) }

describe('a gemini-decision model goes to the Google Decisions API', () => {
  test('opts.model gemini-decision-2 -> one POST to $GEMINI_DECISIONS_URL with x-goog-api-key and {model, input, questions}; Jev untouched', async () => {
    const s = three(googleAnswers(0.93))
    try {
      const dir = mkTmp('gd-')
      const res = await decide(env(dir, s.jev.url, s.google.url, s.oa.url), '{ caller: "t-gemini", model: "gemini-decision-2" }')
      expect(s.jev.seen.length).toBe(0)
      expect(s.oa.seen.length).toBe(0)
      expect(s.google.seen.length).toBe(1)
      const req = s.google.seen[0]
      expect(req.headers['x-goog-api-key']).toBe(GKEY)
      expect(req.headers['authorization']).toBeUndefined()
      expect(req.body).toEqual({ model: 'gemini-decision-2', input: 'STATE-G', questions: QS })
      expect(res.unavailable).toBeNull()
      const reply = JSON.parse(res.stdout)
      // the same fields every rule reader takes: noul, and probabilities.VIOLATED for a choice
      expect(reply.answers.q0.noul).toBe(0.93)
      expect(reply.answers.q1.probabilities.VIOLATED).toBe(0.93)
      expect(reply.provider).toBe('google')
      // usage normalized to Jev's field names; $0.10/M input, $0 output
      expect(reply.usage.input_tokens).toBe(4000)
      expect(reply.usage.output_tokens).toBe(0)
      expect(reply.usage.cost).toBeCloseTo(0.0004, 10)
      const log = readFileSync(join(dir, 'calls.ndjson'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
      expect(log.length).toBe(1)
      expect(log[0]).toMatchObject({ provider: 'google', model: 'gemini-decision-2', inTokens: 4000, status: 200 })
    } finally {
      stop(s)
    }
  })

  test('$WORK_HOLD_DECISIONS_MODEL=gemini-decision-2 selects Google too', async () => {
    const s = three(googleAnswers(0.4))
    try {
      const res = await decide(env(mkTmp('gd-'), s.jev.url, s.google.url, s.oa.url, { WORK_HOLD_DECISIONS_MODEL: 'gemini-decision-2' }))
      expect(s.google.seen.length).toBe(1)
      expect(s.jev.seen.length).toBe(0)
      expect(JSON.parse(res.stdout).answers.q0.noul).toBe(0.4)
    } finally {
      stop(s)
    }
  })

  test('the default model still goes to Jev, never Google', async () => {
    const s = three(googleAnswers(0.4))
    try {
      const res = await decide(env(mkTmp('gd-'), s.jev.url, s.google.url, s.oa.url))
      expect(s.google.seen.length).toBe(0)
      expect(s.jev.seen.length).toBe(1)
      expect(s.jev.seen[0].body.model).toBe('typesafe/jev-1.13')
      expect(JSON.parse(res.stdout).answers.q0.noul).toBe(0.11)
    } finally {
      stop(s)
    }
  })
})

describe('a Google failure is reported, never answered by Jev or OpenAI', () => {
  for (const code of [402, 429, 500]) {
    test(`HTTP ${code} -> unavailable; neither Jev nor OpenAI is asked`, async () => {
      const s = three(status(code))
      try {
        const res = await decide(env(mkTmp('gd-'), s.jev.url, s.google.url, s.oa.url), '{ caller: "t-gemini", model: "gemini-decision-2" }')
        expect(res.stdout).toBeNull()
        expect(typeof res.unavailable).toBe('string')
        expect(res.unavailable).toContain('gemini')
        expect(s.jev.seen.length).toBe(0)
        expect(s.oa.seen.length).toBe(0)
      } finally {
        stop(s)
      }
    })
  }

  test('a reply missing an answer -> unavailable, no fallback', async () => {
    const s = three(() => ({ status: 200, body: JSON.stringify({ answers: { q0: { type: 'noul', noul: 0.5 } } }) }))
    try {
      const res = await decide(env(mkTmp('gd-'), s.jev.url, s.google.url, s.oa.url), '{ caller: "t-gemini", model: "gemini-decision-2" }')
      expect(res.stdout).toBeNull()
      expect(s.jev.seen.length + s.oa.seen.length).toBe(0)
    } finally {
      stop(s)
    }
  })

  test('no Gemini key -> unavailable naming it, nothing sent anywhere', async () => {
    const s = three(googleAnswers(0.5))
    try {
      const e = env(mkTmp('gd-'), s.jev.url, s.google.url, s.oa.url)
      delete (e as any).GEMINI_API_KEY
      const res = await decide(e, '{ caller: "t-gemini", model: "gemini-decision-2" }')
      expect(res.stdout).toBeNull()
      expect(res.unavailable).toContain('gemini')
      expect(s.google.seen.length + s.jev.seen.length + s.oa.seen.length).toBe(0)
    } finally {
      stop(s)
    }
  })

  test('Jev stubbed and $GEMINI_DECISIONS_URL unset -> unavailable, never the real Google endpoint', async () => {
    const s = three(googleAnswers(0.5))
    try {
      const e = env(mkTmp('gd-'), s.jev.url, s.google.url, s.oa.url)
      delete (e as any).GEMINI_DECISIONS_URL
      const res = await decide(e, '{ caller: "t-gemini", model: "gemini-decision-2" }')
      expect(res.stdout).toBeNull()
      expect(s.jev.seen.length + s.oa.seen.length).toBe(0)
    } finally {
      stop(s)
    }
  })
})

describe('the reply cache is keyed by url and model', () => {
  test('the same state and questions under Jev and under Gemini each ask their own endpoint; a repeat is a hit', async () => {
    const s = three(googleAnswers(0.77))
    try {
      const dir = mkTmp('gd-')
      const e = env(dir, s.jev.url, s.google.url, s.oa.url, { JEV_CACHE: 'on' })
      const a = await decide(e)
      const b = await decide(e, '{ caller: "t-gemini", model: "gemini-decision-2" }')
      const c = await decide(e, '{ caller: "t-gemini", model: "gemini-decision-2" }')
      expect(s.jev.seen.length).toBe(1)
      expect(s.google.seen.length).toBe(1)
      expect(JSON.parse(a.stdout).answers.q0.noul).toBe(0.11)
      expect(JSON.parse(b.stdout).answers.q0.noul).toBe(0.77)
      expect(JSON.parse(c.stdout).answers.q0.noul).toBe(0.77)
    } finally {
      stop(s)
    }
  })
})
