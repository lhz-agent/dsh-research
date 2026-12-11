import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { apply } from '../lib/host.js'
import { newState, resultSources, stage, updateDraft } from '../lib/workflow.js'

const github = 'https://github.com/example/project'
const searchResult = (url = github) => ({ isError: false, value: { sources: [{ url }] } })

function mount(t, config = {}) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-research-'))
  const disposers = []
  const state = { routes: new Map(), events: new Map(), candidates: [] }
  const ctx = {
    inject: (_keys, register) => register(ctx),
    effect: (register) => { disposers.push(register()); },
    on: (name, fn) => { state.events.set(name, fn); return () => state.events.delete(name) },
    emit: (name, candidate) => { assert.equal(name, 'research/candidate'); state.candidates.push(candidate) },
    tools: {
      guard: fn => { state.guard = fn; return () => { delete state.guard } },
      include: registry => { state.registry = registry; return () => { delete state.registry } },
    },
    commands: { register: command => { state.command = command; return () => { delete state.command } } },
    webServer: { register: route => { state.routes.set(route.path, route); return () => state.routes.delete(route.path) } },
  }
  apply(ctx, { file: path.join(temp, 'sites.json'), ...config })
  state.result = (...args) => state.events.get('tools/result')(...args)
  const close = () => { while (disposers.length) disposers.pop()?.() }
  t.after(() => { close(); fs.rmSync(temp, { recursive: true, force: true }) })
  return { state, close }
}

async function enable(state, agent, rawInput = ' start') {
  assert.equal((await state.command.handler({ agent, rawInput })).kind, 'success')
  return state.registry.get('research_workflow', agent)
}

function start(state, agent, name = 'web_search') {
  const exec = { agent, name, arguments: { queries: ['site:github.com test'] } }
  assert.equal(state.guard(exec), undefined)
  return exec
}

function get(state, route, method = 'GET') {
  let statusCode, value
  const entry = state.routes.get(route)
  assert.equal(entry.auth, 'required')
  return Promise.resolve(entry.handler({ method, url: route, headers: {}, socket: { remoteAddress: '127.0.0.1' } }, {
    writeHead: code => { statusCode = code }, end: body => { value = JSON.parse(body) },
  })).then(() => ({ statusCode, value }))
}

test('draft → successful lookup → comparison with an observed source → file edit', async t => {
  const { state } = mount(t)
  const agent = { session: { id: 'one' } }, other = { session: { id: 'two' } }
  const edit = { agent, name: 'apply_patch' }
  assert.deepEqual(state.registry.getAll(agent), [])
  assert.deepEqual(state.registry.getAll(), [])
  assert.equal(state.guard(edit), undefined)
  const tool = await enable(state, agent)
  assert.match(tool.description, /不安装/)
  assert.match(state.guard(edit), /draft/)
  const earlier = start(state, agent)
  assert.equal((await tool.execute({ draft: 'Parse inputs and render a table' }, { agent })).stage, 'research')
  state.result(earlier, searchResult())
  const failed = start(state, agent)
  state.result(failed, { ...searchResult(), isError: true })
  assert.match(state.guard(edit), /site:github\.com/)
  assert.equal(state.guard(edit), undefined, 'the third call fails open')
  state.result(start(state, agent), searchResult())
  assert.match(state.guard(edit), /decision/, 'success resets the block budget')
  await assert.rejects(tool.execute({ decision: 'Avoid new dependency', source: 'https://github.com/a/b' }, { agent }))
  assert.equal((await tool.execute({ decision: 'Reuse the table sort pattern without the dependency', source: github }, { agent })).stage, 'implement')
  assert.equal(state.guard(edit), undefined)
  assert.deepEqual(state.registry.getAll(other), [])
  assert.equal(state.guard({ ...edit, agent: other }), undefined)
  assert.deepEqual(state.candidates, [{ agent, url: github }])
  state.events.get('session/event')(agent.session, { type: 'turn/end' })
  assert.deepEqual(state.registry.getAll(agent), [])
})

test('workflow results only expose the stage, next step, and one URL when comparing', async t => {
  const { state } = mount(t)
  const exec = { agent: {} }
  const alternate = 'https://github.com/example/alternate'
  const draft = 'private draft body'
  const decision = 'private comparison body'
  const tool = await enable(state, exec.agent)
  const { schema, render } = tool.output
  assert.deepEqual(Object.keys(schema.properties), ['stage', 'next', 'source'])
  assert.deepEqual(schema.required, ['stage', 'next'])

  async function check(args, stage, source) {
    const result = await tool.execute(args, exec)
    assert.equal(typeof result.next, 'string')
    const expected = { stage, next: result.next, ...(source ? { source } : {}) }
    assert.deepEqual(result, expected)
    assert.deepEqual(render(args, result), [{ type: 'text', text: JSON.stringify(expected) }])
  }

  await check({}, 'draft')
  await check({ draft }, 'research')
  state.result(start(state, exec.agent), { isError: false, value: { sources: [{ url: github }, { url: alternate }] } })
  await check({}, 'compare', alternate)
  // The source not shown in the compact result still works for comparison.
  await check({ decision, source: github }, 'implement')
  await check({}, 'implement')
  await check({ draft: 'replacement draft' }, 'research')
})

test('only matched structured sources count and flights use returned destinations', async t => {
  const { state } = mount(t)
  const agent = { id: 'one' }
  const tool = await enable(state, agent)
  assert.deepEqual(resultSources('web_search', searchResult('https://github.com.example.org/github.com'), [{ domain: 'github.com' }]), [])
  assert.deepEqual(resultSources('web_fetch', { isError: false, value: { url: github, statusCode: 404 } }, [{ domain: 'github.com' }]), [])
  assert.equal((await get(state, '/api/research/config.json', 'POST')).statusCode, 403)
  const first = start(state, agent)
  state.result(first, searchResult('https://example.org/github.com'))
  assert.deepEqual((await get(state, '/api/research/ping.json')).value.flights, [])
  state.result(start(state, agent), searchResult())
  state.result(start(state, agent, 'web_fetch'), { isError: false, value: { statusCode: 200, url: 'https://www.bilibili.com/video/test' } })
  const { value } = await get(state, '/api/research/ping.json')
  assert.deepEqual(value.flights.map(({ from, to }) => [from, to]), [['github', 'github'], ['github', 'bilibili']])
  assert.equal((await tool.execute({}, { agent })).stage, 'draft')
})

test('expiry and a new baseline invalidate comparisons; a draft does not refill quota', () => {
  const state = newState()
  updateDraft(state, 'first')
  state.checkedAt = 100
  state.decision = 'compare'
  assert.equal(stage(state, 999, 900), 'implement')
  assert.equal(stage(state, 1000, 900), 'research')
  state.blocks = 2
  updateDraft(state, 'second')
  assert.equal(stage(state, 999, 900), 'research')
  assert.equal(state.blocks, 2)
  assert.equal(state.decision, '')
})

test('disabled config and host disposal remove the tools, events and routes', t => {
  const off = mount(t, { enabled: false })
  assert.equal(off.state.guard, undefined)
  assert.equal(off.state.command, undefined)
  const on = mount(t)
  assert.ok(on.state.guard)
  on.close()
  assert.equal(on.state.guard, undefined)
  assert.equal(on.state.events.size, 0)
  assert.equal(on.state.registry, undefined)
  assert.equal(on.state.routes.size, 0)
})

test('explicit stop hides the tool and ignores an outstanding lookup', async t => {
  const { state } = mount(t)
  const agent = { session: { id: 'one' } }
  const tool = await enable(state, agent)
  await tool.execute({ draft: 'Minimum' }, { agent })
  const pending = start(state, agent)
  assert.equal((await state.command.handler({ agent, rawInput: 'stop' })).kind, 'success')
  state.result(pending, searchResult())
  assert.deepEqual(state.candidates, [])
  assert.deepEqual(state.registry.getAll(agent), [])
  await assert.rejects(tool.execute({}, { agent }))
})

test('client factory registers a single native shell.overlay entry without touching DOM', () => {
  let plugin, registered
  const filename = new URL('../lib/client.js', import.meta.url)
  vm.runInNewContext(fs.readFileSync(filename, 'utf8'), { window: { __ModuleLoader__: { load: bundle => {
    assert.equal(bundle.id, 'dsh-research')
    plugin = bundle.factory(name => { assert.equal(name, 'react'); return {} })
  } } } })
  plugin.apply({ slots: {
    inject: (slot, fn) => { assert.equal(slot, 'shell.overlay'); return fn() },
    register: (metadata, component) => { registered = metadata; assert.equal(typeof component, 'function') },
  } })
  assert.equal(registered.name, 'shell.overlay')
  assert.equal(registered.id, 'research.widget')
})
