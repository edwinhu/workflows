// The plugin guards (hooks/guards/mod.ts) under the mod kit, through the engine's own host: the
// module loads with no Node, the tool.call matcher routes, and a deny or a context reaches the
// result. Files come from a fake tree behind $.fs.
import { expect, mock, test } from 'claude-code/testing'

type Tree = Record<string, string>

/** Stub the nouns the guards read: session, env, and $.fs over `tree` (a dir is any prefix). */
function world(on: Parameters<Parameters<typeof test>[1]>[1], tree: Tree, env: Record<string, string> = {}) {
  on('session.id', () => ({ value: 'S1' }))
  on('session.cwd', () => ({ value: '/w' }))
  mock.env(on, { TMPDIR: '/tmpx', ...env })
  const isDir = (p: string) => Object.keys(tree).some(k => k.startsWith(p.replace(/\/$/, '') + '/'))
  on('fs.read', (_$, e: { path: string }) => (e.path in tree ? { value: tree[e.path]! } : { deny: 'ENOENT' }))
  on('fs.stat', (_$, e: { path: string }) =>
    e.path in tree
      ? { value: { kind: 'file', size: tree[e.path]!.length, mtimeMs: 1, isLink: false } }
      : isDir(e.path)
        ? { value: { kind: 'dir', size: 0, mtimeMs: 1, isLink: false } }
        : { deny: 'ENOENT' },
  )
  on('fs.list', (_$, e: { path: string }) => {
    if (!isDir(e.path)) return { deny: 'ENOENT' }
    const base = e.path.replace(/\/$/, '') + '/'
    const names = [...new Set(Object.keys(tree).filter(k => k.startsWith(base)).map(k => k.slice(base.length).split('/')[0]!))]
    return { value: names.map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 1, isLink: false })) }
  })
  on('fs.write', (_$, e: { path: string; text: string }) => {
    tree[e.path] = e.text
    return { value: undefined }
  })
  on('tool.call', () => ({ result: 'ran' }))
}

test('an image Read is denied with the original-case path and the look-at script; .svg is allowed', async ($, on) => {
  world(on, {})
  const r = await $.tool.call({ tool: 'Read', file_path: '/w/Shot.PNG' })
  expect(r.deny).toContain('--file "/w/Shot.PNG"')
  expect(r.deny).toContain('/skills/look-at/scripts/look_at.sh')
  expect(await $.tool.call({ tool: 'Read', file_path: '/w/logo.svg' })).toEqual({ result: 'ran' })
  expect(await $.tool.call({ tool: 'Read', file_path: '/w/Logo.SVG' })).toEqual({ result: 'ran' })
})

test('a self-matching pkill is denied; a bracketed one runs', async ($, on) => {
  world(on, {})
  expect((await $.tool.call({ tool: 'Bash', command: 'pkill -f myjob' })).deny).toContain('kill it')
  expect(await $.tool.call({ tool: 'Bash', command: "pkill -f '[m]yjob'" })).toEqual({ result: 'ran' })
})

test('RULE 3: signalling a shared runtime by name is denied; scoped or literal-pid signals run', async ($, on) => {
  world(on, {})
  const denied = [
    'pkill -x bun -u eh',
    'kill -TERM $(pgrep -x -o bun)',
    'killall bun',
    'pgrep -x node | xargs kill',
    "kill $(pgrep -f 'python3 -m pytest')",
    'kill `pgrep -x claude`',
    "pkill -f 'bun test ./skills/'",
    'pkill python3',
  ]
  for (const command of denied) {
    const r = await $.tool.call({ tool: 'Bash', command })
    expect(r.deny, command).toContain('signal only PIDs you launched')
  }
  const allowed = [
    'pkill -P $$ bun',
    'kill $pid',
    'kill -TERM $!',
    'kill 12345',
    "pkill -f '/abs/path/[m]y_server.py'",
    'pgrep -x bun',
    'kill $(pgrep -P $$ bun)',
    'echo "killall bun"',
  ]
  for (const command of allowed) {
    expect(await $.tool.call({ tool: 'Bash', command }), command).toEqual({ result: 'ran' })
  }
})

test('a serial multi-file bun test is denied; a parallel one and a single file run', async ($, on) => {
  world(on, {})
  expect((await $.tool.call({ tool: 'Bash', command: 'cd /w && bun test ./tests' })).deny).toContain('bun test --parallel')
  expect(await $.tool.call({ tool: 'Bash', command: 'bun test --parallel ./tests' })).toEqual({ result: 'ran' })
  expect(await $.tool.call({ tool: 'Bash', command: 'bun test ./tests/a.test.ts' })).toEqual({ result: 'ran' })
})

test('a headless farm child is guarded too (FARM_OUT_CHILD=1)', async ($, on) => {
  world(on, {}, { FARM_OUT_CHILD: '1' })
  expect((await $.tool.call({ tool: 'Monitor', command: 'rg foo' })).deny).toContain('has no path argument')
})

test('a script written with a sec.gov filing URL gets the EDGAR advisory; a clean script and prose do not', async ($, on) => {
  const url = ['https://www.sec.gov/', 'Archives/edgar/data/1/2.txt'].join('')
  world(on, { '/w/get.py': `import requests\nrequests.get("${url}")\n`, '/w/ok.py': 'print(1)\n', '/w/notes.md': url + '\n' })
  const hit = await $.tool.call({ tool: 'Write', file_path: 'get.py', content: 'x' })
  expect(hit.result).toBe('ran')
  expect(hit.context?.join('\n')).toContain('EDGAR SOURCE: get.py has sec.gov filing URLs (line 2)')
  expect(await $.tool.call({ tool: 'Write', file_path: 'ok.py', content: 'x' })).toEqual({ result: 'ran' })
  expect(await $.tool.call({ tool: 'Write', file_path: 'notes.md', content: 'x' })).toEqual({ result: 'ran' })
})

test('deleting the heartbeat of an in-flight work run is denied', async ($, on) => {
  world(on, { '/w/.work/run-a/args.json': '{"heartbeatCrons":["541afe58"]}\n' })
  const r = await $.tool.call({ tool: 'CronDelete', id: '541afe58' })
  expect(r.deny).toContain('.work/run-a/args.json records this cron in heartbeatCrons')
})

test('a gate that throws denies, naming itself', async ($, on) => {
  world(on, {})
  const r = await $.tool.call({ tool: 'Read', file_path: 7 as unknown as string })
  expect(r.deny).toContain('IMAGE READ GUARD: this gate crashed (throw: TypeError')
})

test('a guard answers deny or passes the result through, never anything that approves', async ($, on) => {
  world(on, {})
  for (const call of [
    { tool: 'Bash', command: 'ls' },
    { tool: 'Read', file_path: '/w/a.txt' },
    { tool: 'Write', file_path: '/w/a.txt', content: 'x' },
    { tool: 'CronCreate', cron: '* * * * *', prompt: 'p' },
  ] as const) {
    const r = await $.tool.call(call as never)
    expect(Object.keys(r).sort()).toEqual(['result'])
  }
})
