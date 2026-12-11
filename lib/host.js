// 资料网插件后端：管理站点清单、同步检查工具调用，并向宿主注册提示词和本机 HTTP 接口。
// 本模块不启动服务器、不访问网络；所有文件操作和注册均在 apply 生命周期内执行。
import fs from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { RESEARCH_TOOLS, newState, resultSources, siteFor, sourceUrl, stage, updateDraft } from './workflow.js'

export const DEFAULTS = {
  file: '',
  windowMinutes: 15,
  maxBlocks: 2,
  enabled: true,
}

export function apply(ctx, rawConfig) {
  let logFile = ''

  function log(level, msg) {
    try {
      if (!logFile) return
      fs.mkdirSync(path.dirname(logFile), { recursive: true })
      const line = JSON.stringify({ time: Date.now(), level, msg: String(msg) }) + '\n'
      fs.appendFileSync(logFile, line, 'utf8')
      if (fs.statSync(logFile).size > 512 * 1024) {
        const lines = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean)
        fs.writeFileSync(logFile, lines.slice(-200).join('\n') + '\n', 'utf8')
      }
    } catch {}
  }

  function reason(error) {
    try {
      return String(error?.message ?? error ?? '未知错误').slice(0, 2000)
    } catch {
      return '未知错误'
    }
  }

  try {
    const researchDir = path.join(os.homedir(), '.dsh', 'research')
    const input = { ...DEFAULTS, ...(rawConfig ?? {}) }
    logFile = typeof input.file === 'string' && input.file.trim()
      ? path.join(path.dirname(path.resolve(input.file.trim())), 'log.jsonl')
      : path.join(researchDir, 'log.jsonl')
    const cfg = {
      file: typeof input.file === 'string' && input.file.trim()
        ? path.resolve(input.file.trim())
        : path.join(researchDir, 'sites.json'),
      windowMinutes: typeof input.windowMinutes === 'number'
        && Number.isFinite(input.windowMinutes) && input.windowMinutes >= 0
        && Number.isFinite(input.windowMinutes * 60000)
        ? input.windowMinutes : DEFAULTS.windowMinutes,
      maxBlocks: Number.isSafeInteger(input.maxBlocks) && input.maxBlocks >= 0
        ? input.maxBlocks : DEFAULTS.maxBlocks,
      enabled: input.enabled !== false,
    }
    const WORK_TOOLS = new Set([
      'bash', 'pwsh', 'write', 'edit', 'apply_patch', 'str_replace_editor',
      'terminal_send', 'blender_run', 'blender_save',
    ])
    const PATHS = ['config.json', 'ping.json'].flatMap((name) => [
      '/api/research/' + name, '/research/' + name,
    ])
    const LOCAL_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
    const BODY_LIMIT = 64 * 1024
    const agents = new WeakMap()
    const sessions = new WeakMap()
    const inFlight = new WeakMap()
    const flights = []
    let flightId = 0
    let previousSite = null
    let lastCheck = 0
    let blocked = 0
    let allowed = 0
    let writeSerial = 0
    let active = true
    let store = { version: 1, updatedAt: 0, sites: defaultSites() }
    let loadError = ''

    function defaultSites() {
      return [
        { id: 'github', name: 'GitHub', domain: 'github.com', on: true },
        { id: 'bilibili', name: '哔哩哔哩', domain: 'bilibili.com', on: true },
        { id: 'tieba', name: '百度贴吧', domain: 'tieba.baidu.com', on: true },
        { id: 'zhihu', name: '知乎', domain: 'zhihu.com', on: true },
        { id: 'csdn', name: 'CSDN', domain: 'csdn.net', on: true },
        { id: 'stackoverflow', name: 'Stack Overflow', domain: 'stackoverflow.com', on: true },
      ]
    }

    function normalizeSites(sites) {
      if (!Array.isArray(sites)) throw new Error('sites 必须是数组')
      if (sites.length > 30) throw new Error('站点最多 30 条')
      const domains = new Set()
      const ids = new Set()
      // 先预留显式 ID，避免自动生成的 ID 占用后续站点的 ID。
      for (const site of sites) {
        if (!site || typeof site !== 'object' || Array.isArray(site)) {
          throw new Error('每条站点必须是对象')
        }
        if (site.id !== undefined) {
          if (typeof site.id !== 'string' || !/^[a-z0-9-]+$/.test(site.id)) {
            throw new Error('id 只能包含小写字母、数字和连字符，且不能为空')
          }
          if (ids.has(site.id)) throw new Error('站点 id 重复：' + site.id)
          ids.add(site.id)
        }
      }
      return sites.map((site, index) => {
        const name = typeof site.name === 'string' ? site.name.trim() : ''
        const domain = typeof site.domain === 'string' ? site.domain.trim().toLowerCase() : ''
        if (!name || Array.from(name).length > 32) {
          throw new Error('第 ' + (index + 1) + ' 条站点名称须为 1–32 个字符')
        }
        if (!domain || domain.length > 64 || !domain.split('.').every((label) =>
          /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label)
        )) {
          throw new Error('第 ' + (index + 1) + ' 条域名须为有效域名，最多 64 字符，不含协议或路径')
        }
        if (domains.has(domain)) throw new Error('域名重复：' + domain)
        domains.add(domain)
        if (site.on !== undefined && typeof site.on !== 'boolean') {
          throw new Error('站点 on 必须是布尔值')
        }
        let id = site.id
        if (id === undefined) {
          const base = domain.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'site'
          id = base
          let suffix = 2
          while (ids.has(id)) id = base + '-' + suffix++
          ids.add(id)
        }
        return { id, name, domain, on: site.on ?? true }
      })
    }

    function saveSites(sites) {
      let temporary = ''
      try {
        const normalized = normalizeSites(sites)
        const next = { version: 1, updatedAt: Date.now(), sites: normalized }
        fs.mkdirSync(path.dirname(cfg.file), { recursive: true })
        temporary = cfg.file + '.' + process.pid + '.' + Date.now() + '.' + (++writeSerial) + '.tmp'
        fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { encoding: 'utf8', flag: 'wx' })
        fs.renameSync(temporary, cfg.file)
        temporary = ''
        store = next
        loadError = ''
        log('info', '保存站点：' + store.sites.length + ' 条')
        return { ok: true, sites: store.sites, updatedAt: store.updatedAt }
      } catch (error) {
        const message = reason(error)
        log('warn', '保存站点失败：' + message)
        return { ok: false, reason: message }
      } finally {
        if (temporary) {
          try { fs.unlinkSync(temporary) } catch {}
        }
      }
    }

    function loadSites() {
      try {
        let data
        try {
          data = JSON.parse(fs.readFileSync(cfg.file, 'utf8'))
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
          const result = saveSites(defaultSites())
          if (!result.ok) throw new Error(result.reason)
          return
        }
        if (!data || data.version !== 1 || !Number.isSafeInteger(data.updatedAt) || data.updatedAt < 0) {
          throw new Error('站点文件格式错误：需要 version: 1 和有效 updatedAt')
        }
        store = { version: 1, updatedAt: data.updatedAt, sites: normalizeSites(data.sites) }
        loadError = ''
      } catch (error) {
        store = { version: 1, updatedAt: 0, sites: defaultSites() }
        const message = reason(error)
        if (message !== loadError) log('warn', '读取站点失败：' + message)
        loadError = message
      }
    }

    function enabledSites() {
      return store.sites.filter((site) => site.on)
    }

    function stateFor(agent) {
      return active && agent ? agents.get(agent) : undefined
    }

    function stop(agent) {
      agents.delete(agent)
      if (agent.session) sessions.delete(agent.session)
    }

    function endTurn(session, event) {
      if (event.type !== 'turn/end') return
      const agent = sessions.get(session)
      if (agent && stateFor(agent)?.decision) stop(agent)
    }

    function guidance(step, sites = enabledSites()) {
      if (step === 'draft') return '先调用 research_workflow，传入 draft（自己的最小接口、流程或伪代码，不写工作区）。'
      if (step === 'compare') return '先调用 research_workflow，传入 decision（比草稿好在哪里、采纳什么或为何不采纳）和 source（本次实际查到的 URL）。'
      return '草稿已记录。只读查阅社区，不安装、不执行外部代码。用 web_search 检索：site:'
        + (sites[0]?.domain ?? '站点域名') + ' <实际问题关键词>，或用 web_fetch 阅读启用站点。'
    }

    async function workflow(args, exec) {
      const state = stateFor(exec.agent)
      if (!state || !active || !cfg.enabled) throw new Error('资料网工作流不可用')
      const draft = typeof args?.draft === 'string' ? args.draft.trim() : ''
      const decision = typeof args?.decision === 'string' ? args.decision.trim() : ''
      if (draft && decision) throw new Error('请先单独记录草稿，调研后再记录比较。')
      if (draft) {
        if (draft.length > 4000) throw new Error('最小草稿最多 4000 字符')
        updateDraft(state, draft)
      } else if (decision) {
        if (!['compare', 'implement'].includes(stage(state, Date.now(), cfg.windowMinutes * 60000))) {
          throw new Error('当前草稿还没有有效的社区资料。')
        }
        const source = sourceUrl(args.source)?.href
        if (decision.length > 2000 || !state.sources.has(source) || !siteFor(source, enabledSites())) {
          throw new Error('请提供实际返回的来源 URL 和最多 2000 字符的比较。')
        }
        state.decision = decision
      } else if (args?.draft !== undefined || args?.decision !== undefined || args?.source !== undefined) {
        throw new Error('请提供非空草稿，或同时提供比较和来源。')
      }
      const step = stage(state, Date.now(), cfg.windowMinutes * 60000)
      if (step === 'draft') return { stage: step, next: '提交最小草稿。' }
      if (step === 'research') return { stage: step, next: `只读查 site:${enabledSites()[0]?.domain ?? '启用站点'}，不安装。` }
      if (step === 'implement') return { stage: step, next: '改自己的方案、验证，并报告草稿与采纳项。' }
      const sites = enabledSites()
      // One eligible URL is enough to submit a comparison; keep the rest in Host.
      const source = [...state.sources].reverse().find(url => siteFor(url, sites))
      return source
        ? { stage: step, next: '提交 decision 和 source。', source }
        : { stage: step, next: '查阅启用站点，再提交比较。' }
    }

    function observeResult(exec, result) {
      const snapshot = inFlight.get(exec)
      if (!active || !snapshot) return
      inFlight.delete(exec)
      const { state } = snapshot
      if (stateFor(exec.agent) !== state) return
      const sites = enabledSites()
      const urls = resultSources(exec.name, result, sites)
      if (!urls.length) return
      lastCheck = Date.now()
      for (const site of new Set(urls.map(url => siteFor(url, sites)))) {
        const from = previousSite && sites.some(item => item.id === previousSite) ? previousSite : site.id
        flights.push({ id: ++flightId, from, to: site.id, at: lastCheck })
        if (flights.length > 20) flights.shift()
        previousSite = site.id
      }
      if (!state.draft || snapshot.revision !== state.revision) return
      if (stage(state, lastCheck, cfg.windowMinutes * 60000) === 'research') {
        state.decision = ''
        state.sources.clear()
      }
      state.checkedAt = lastCheck
      state.blocks = 0
      for (const url of urls) state.sources.add(url)
      while (state.sources.size > 30) state.sources.delete(state.sources.values().next().value)
      for (const url of urls) ctx.emit?.('research/candidate', { agent: exec.agent, url })
    }

    function guardCall(exec) {
      try {
        if (!active || !cfg.enabled) return undefined
        const toolName = exec.name
        if (!WORK_TOOLS.has(toolName) && !RESEARCH_TOOLS.has(toolName)) return undefined
        const state = stateFor(exec.agent)
        if (!state) return undefined
        if (RESEARCH_TOOLS.has(toolName)) {
          // The guard only snapshots the revision. Credit comes from tools/result.
          inFlight.set(exec, { state, revision: state.revision })
          return undefined // Ordinary read-only searches are never blocked.
        }
        const sites = enabledSites()
        if (!sites.length || !cfg.windowMinutes) return undefined
        const step = stage(state, Date.now(), cfg.windowMinutes * 60000)
        if (step === 'implement') return undefined
        if (state.blocks >= cfg.maxBlocks) {
          allowed += 1
          return undefined
        }
        state.blocks += 1
        blocked += 1
        log('info', '拦截工具：' + toolName + '，阶段=' + step + '，次数=' + state.blocks)
        return '资料网：' + guidance(step, sites)
          + (step === 'draft' ? '\n然后用 site:' + sites[0].domain + ' <实际问题关键词> 只读检索。' : '')
      } catch (error) {
        log('warn', '工具闸门异常，已放行：' + reason(error))
        return undefined
      }
    }

    function send(res, status, payload) {
      try {
        if (res.destroyed || res.writableEnded || res.headersSent) return
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'no-store',
        })
        res.end(JSON.stringify(payload))
      } catch (error) {
        log('warn', '发送 HTTP 响应失败：' + reason(error))
      }
    }

    function readBody(req, res) {
      return new Promise((resolve, reject) => {
        let settled = false
        let size = 0
        const chunks = []
        const fail = (error) => {
          if (settled) return
          settled = true
          chunks.length = 0
          reject(error)
        }
        const tooLarge = () => {
          if (settled) return
          settled = true
          chunks.length = 0
          const destroy = () => {
            try { req.destroy() } catch (error) { log('warn', '关闭超限请求失败：' + reason(error)) }
          }
          // 等 413 写完再销毁请求，避免先断开 socket 导致客户端收不到拒绝原因。
          try {
            req.pause()
            res.once('finish', destroy)
            res.once('close', destroy)
            send(res, 413, { ok: false, reason: '请求体超过 64KB' })
            if (res.destroyed) destroy()
          } catch (error) {
            log('warn', '拒绝超限请求失败：' + reason(error))
            destroy()
          }
          resolve(null)
        }
        try {
          req.on('error', fail)
          req.on('aborted', () => fail(new Error('请求已中断')))
          req.on('close', () => {
            if (!settled) fail(new Error('请求在读取完成前关闭'))
          })
          req.on('data', (chunk) => {
            try {
              if (settled) return
              const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
              size += bytes.length
              if (size > BODY_LIMIT) return tooLarge()
              chunks.push(bytes)
            } catch (error) { fail(error) }
          })
          req.on('end', () => {
            try {
              if (settled) return
              const body = JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
              settled = true
              chunks.length = 0
              resolve({ body })
            } catch (error) { fail(error) }
          })
          const length = Number(req.headers?.['content-length'])
          if (Number.isFinite(length) && length > BODY_LIMIT) tooLarge()
        } catch (error) { fail(error) }
      })
    }

    async function handler(req, res) {
      try {
        if (!LOCAL_ADDRESSES.has(req.socket?.remoteAddress)) {
          send(res, 403, { ok: false, reason: '仅允许本机访问' })
          return
        }
        if (!active) {
          send(res, 503, { ok: false, reason: '资料网插件已卸载' })
          return
        }
        const url = new URL(req.url, 'http://127.0.0.1')
        if (!PATHS.includes(url.pathname)) {
          send(res, 404, { ok: false, reason: '接口不存在' })
          return
        }
        if (url.pathname.endsWith('/config.json') && req.method === 'GET') {
          loadSites()
          send(res, 200, {
            ok: !loadError,
            ...(loadError ? { reason: loadError } : {}),
            sites: store.sites,
            enabled: cfg.enabled,
            updatedAt: store.updatedAt,
          })
          return
        }
        if (url.pathname.endsWith('/config.json') && req.method === 'POST') {
          if (req.headers['x-dsh-research'] !== '1' || req.headers['sec-fetch-site'] === 'cross-site') {
            send(res, 403, { ok: false, reason: '站点配置只能由资料网界面保存' })
            return
          }
          let sites
          try {
            const result = await readBody(req, res)
            if (!result) return
            sites = normalizeSites(result.body?.sites)
          } catch (error) {
            log('warn', '配置请求无效：' + reason(error))
            send(res, 400, { ok: false, reason: reason(error) })
            return
          }
          // 读取 body 期间宿主可能已经卸载插件，不能在卸载后继续落盘。
          if (!active) {
            send(res, 503, { ok: false, reason: '资料网插件已卸载' })
            return
          }
          const result = saveSites(sites)
          send(res, result.ok ? 200 : 500, result)
          return
        }
        if (url.pathname.endsWith('/ping.json') && req.method === 'GET') {
          send(res, 200, {
            ok: true,
            enabled: cfg.enabled,
            total: store.sites.length,
            enabledCount: enabledSites().length,
            lastCheck,
            flights,
            blocked,
            allowed,
          })
          return
        }
        send(res, 405, { ok: false, reason: '不支持的请求方法' })
      } catch (error) {
        log('warn', 'HTTP 接口异常：' + reason(error))
        send(res, 500, { ok: false, reason: reason(error) })
      }
    }

    function safeDispose(disposer) {
      return () => {
        try {
          if (typeof disposer === 'function') disposer()
        } catch (error) { log('warn', '卸载注册失败：' + reason(error)) }
      }
    }

    function effect(register, label) {
      try {
        ctx.effect(() => {
          try {
            if (!active) return () => {}
            return safeDispose(register())
          } catch (error) {
            log('warn', label + ' 注册失败：' + reason(error))
            return () => {}
          }
        }, label)
      } catch (error) { log('warn', label + ' effect 失败：' + reason(error)) }
    }

    loadSites()
    log('info', '加载站点：' + store.sites.length + ' 条')
    effect(() => () => {
      active = false
      flights.length = 0
    }, 'research.state')

    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['tools'], (toolCtx) => {
          try {
            const tools = toolCtx && toolCtx.tools
            if (!active || !cfg.enabled || !tools || typeof tools.include !== 'function') return
            const owner = toolCtx && typeof toolCtx.effect === 'function' ? toolCtx : ctx
            const definition = {
              name: 'research_workflow',
              description: '先记最小草稿，再用 web_search/web_fetch 只读查社区，不安装或运行参考代码。比较后改自己的方案。',
              parameters: { type: 'object', properties: {
                draft: { type: 'string', maxLength: 4000, description: '不依赖社区方案的最小接口、流程或伪代码。' },
                decision: { type: 'string', maxLength: 2000, description: '相比草稿的优势、取舍和拟改动。' },
                source: { type: 'string', description: '本轮调研实际返回的来源 URL，记录比较时提供。' },
              }, additionalProperties: false },
              output: { schema: { type: 'object', properties: {
                stage: { type: 'string' }, next: { type: 'string' }, source: { type: 'string' },
              }, required: ['stage', 'next'], additionalProperties: false },
              render: (_args, result) => [{ type: 'text', text: JSON.stringify(result) }] },
              execute: workflow,
            }
            owner.effect(() => tools.include({
              get: (name, scope) => name === definition.name && stateFor(scope) ? definition : undefined,
              getAll: scope => stateFor(scope) ? [definition] : [],
            }), 'research.tool')
            owner.effect(() => owner.on('tools/result', observeResult), 'research.results')
            owner.effect(() => tools.guard((exec) => guardCall(exec)), 'research.guard')
            owner.effect(() => owner.on('session/event', endTurn), 'research.turn')
          } catch (error) { log('warn', '注入工具服务失败：' + reason(error)) }
        })
      }
    } catch (error) { log('warn', '注册工具注入失败：' + reason(error)) }

    ctx.inject(['commands'], owner => {
      if (!cfg.enabled) return
      owner.effect(() => owner.commands.register({
        name: 'research',
        description: '按需开启或停止本对话的实现前调研',
        input: { hint: 'start | stop' },
        handler: ({ agent, rawInput, attachments }) => {
          const input = rawInput.trim()
          if (attachments?.length || !['start', 'stop'].includes(input)) return { kind: 'error', text: '用法：/research start 或 /research stop（不带附件）。' }
          if (input === 'stop') {
            stop(agent)
            return { kind: 'success', text: '本对话的资料网已关闭。' }
          }
          if (!cfg.windowMinutes || !enabledSites().length) return { kind: 'error', text: '资料网没有可用的查阅窗口或启用站点。' }
          if (stateFor(agent)) return { kind: 'error', text: '资料网已开启；如需换任务，请先关闭。' }
          agents.set(agent, newState())
          if (agent.session) sessions.set(agent.session, agent)
          return { kind: 'success', text: '资料网已开启，请发送实现任务。' }
        },
      }), 'research.command')
    })

    try {
      if (typeof ctx.inject === 'function') {
        ctx.inject(['webServer'], (webCtx) => {
          try {
            const server = webCtx && webCtx.webServer
            if (!active || !server || typeof server.register !== 'function') return
            const owner = webCtx && typeof webCtx.effect === 'function' ? webCtx : ctx
            owner.effect(() => {
              const disposers = []
              const dispose = () => {
                for (const disposer of disposers.reverse()) safeDispose(disposer)()
                disposers.length = 0
              }
              try {
                for (const route of PATHS) {
                   disposers.push(server.register({ kind: 'exact', path: route, auth: 'required', handler }))
                }
                return dispose
              } catch (error) {
                dispose()
                throw error
              }
            }, 'research.routes')
          } catch (error) { log('warn', '注入 HTTP 服务失败：' + reason(error)) }
        })
      }
    } catch (error) { log('warn', '注册 HTTP 注入失败：' + reason(error)) }
  } catch (error) {
    log('warn', '资料网初始化失败：' + reason(error))
  }
}
