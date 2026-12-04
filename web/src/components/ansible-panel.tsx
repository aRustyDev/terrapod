'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiFetch, fetchAllPages, parseApiError } from '@/lib/api'

const base = '/api/v1/ansible'
type Permissions = { actor: string; capabilities: string[]; 'container-dispatch': boolean }
type Question = { name: string; type: 'string' | 'integer' | 'number' | 'boolean' | 'choice'; required?: boolean; default?: string | number | boolean; choices?: string[] }
type Node = { id: string; kind: string; status: string; result?: { targets: string[]; hosts: unknown[]; 'has-artifact': boolean } }
type Item = { id: string; type: string; attributes: { name?: string; status?: string; actor?: string; nodes?: Node[]; edges?: unknown[]; survey?: Question[]; permissions?: { 'can-cancel'?: boolean; 'can-approve'?: boolean }; [key: string]: unknown } }
type Lists = Record<string, Item[]>
const collections = ['job-templates', 'workflow-templates', 'schedules', 'launches'] as const
const button = 'rounded-md bg-slate-700 px-3 py-1.5 text-sm text-slate-100 hover:bg-slate-600 disabled:opacity-50'
const input = 'rounded-md border border-slate-600 bg-slate-900 px-2 py-1 text-slate-100'
const pathId = (value: string) => encodeURIComponent(value)

export function useAnsiblePermissions(workspaceId: string): Permissions | null {
  const [permissions, setPermissions] = useState<Permissions | null>(null)
  useEffect(() => {
    let live = true
    setPermissions(null)
    apiFetch(`${base}/workspaces/${pathId(workspaceId)}/permissions`).then(async response => {
      if (!response.ok) return null
      const attrs = (await response.json()).data?.attributes as Permissions | undefined
      return attrs && Array.isArray(attrs.capabilities) && attrs.capabilities.includes('run:read') ? attrs : null
    }).then(value => { if (live) setPermissions(value) }).catch(() => { if (live) setPermissions(null) })
    return () => { live = false }
  }, [workspaceId])
  return permissions
}

export function AnsiblePanel({ workspaceId, permissions }: { workspaceId: string; permissions: Permissions }) {
  const [lists, setLists] = useState<Lists>({})
  const [selected, setSelected] = useState<Item | null>(null)
  const [template, setTemplate] = useState<Item | null>(null)
  const [answers, setAnswers] = useState<Record<string, string | number | boolean>>({})
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const pending = useRef<{ key: string; body: string; path: string } | null>(null)
  const can = (cap: string) => permissions.capabilities.includes(cap)
  const load = useCallback(async () => {
    try {
      const rows = await Promise.all(collections.map(kind => fetchAllPages<Item>(`${base}/${kind}?workspace-id=${pathId(workspaceId)}`)))
      setLists(Object.fromEntries(collections.map((kind, index) => [kind, rows[index]])))
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not load Ansible resources') }
  }, [workspaceId])
  const detail = useCallback(async (id: string) => {
    const response = await apiFetch(`${base}/launches/${pathId(id)}`)
    if (!response.ok) throw new Error(await parseApiError(response))
    setSelected((await response.json()).data)
  }, [])
  useEffect(() => { void load() }, [load])
  useEffect(() => {
    if (!selected || ['succeeded', 'failed', 'cancelled'].includes(String(selected.attributes.status))) return
    const timer = setInterval(() => { void detail(selected.id).catch(e => setError(String(e))) }, 5000)
    return () => clearInterval(timer)
  }, [selected, detail])
  async function action(path: string) {
    setBusy(true); setError('')
    try {
      const response = await apiFetch(`${base}${path}`, { method: 'POST' })
      if (!response.ok) throw new Error(await parseApiError(response))
      if (selected) await detail(selected.id)
      await load()
    } catch (e) { setError(e instanceof Error ? e.message : 'Request failed') } finally { setBusy(false) }
  }
  async function choose(item: Item) {
    setError(''); setTemplate(null); pending.current = null
    try {
      const response = await apiFetch(`${base}/${item.type}/${pathId(item.id)}/survey`)
      if (!response.ok) throw new Error(await parseApiError(response))
      const questions = (await response.json()).data.attributes.questions as Question[]
      setTemplate({ ...item, attributes: { ...item.attributes, survey: questions } })
      setAnswers(Object.fromEntries(questions.filter(q => q.default !== undefined).map(q => [q.name, q.default as string | number | boolean])))
    } catch (e) { setError(e instanceof Error ? e.message : 'Could not load survey') }
  }
  async function launch() {
    if (!template) return
    const path = `${base}/${template.type}/${pathId(template.id)}/launch`
    const body = JSON.stringify({ data: { type: 'launches', attributes: { answers } } })
    if (pending.current && (pending.current.path !== path || pending.current.body !== body)) {
      setError('The previous launch may have succeeded. Restore its answers and retry, or close this form to start a new intent.')
      return
    }
    const attempt = pending.current ?? { key: crypto.randomUUID(), path, body }
    pending.current = attempt; setBusy(true); setError('')
    try {
      const response = await apiFetch(path, { method: 'POST', headers: { 'Content-Type': 'application/vnd.api+json', 'Idempotency-Key': attempt.key }, body })
      if (!response.ok) {
        if (response.status < 500) pending.current = null
        throw new Error(await parseApiError(response))
      }
      const launched = (await response.json()).data as Item
      pending.current = null; setTemplate(null); await detail(launched.id); await load()
    } catch (e) { setError((e instanceof Error ? e.message : 'Launch failed') + (pending.current ? ' Retry with the same answers to recover the result.' : '')) } finally { setBusy(false) }
  }
  async function artifact(node: string, kind: string) {
    if (!selected) return
    try {
      const response = await apiFetch(`${base}/launches/${pathId(selected.id)}/artifacts/${pathId(node)}/${kind}`)
      if (!response.ok) throw new Error(await parseApiError(response))
      const url = URL.createObjectURL(await response.blob())
      const a = document.createElement('a'); a.href = url; a.download = `${node}-${kind}`; a.click(); URL.revokeObjectURL(url)
    } catch (e) { setError(e instanceof Error ? e.message : 'Artifact download failed') }
  }
  return <div className="space-y-5 text-sm text-slate-200">
    <div className="flex justify-between"><h2 className="text-lg font-semibold">Ansible orchestration</h2><button className={button} onClick={() => void load()}>Refresh</button></div>
    {error && <p role="alert" className="rounded border border-red-800 bg-red-950 p-3 text-red-200">{error}</p>}
    {collections.map(kind => <section key={kind} className="rounded-lg border border-slate-700 p-4"><h3 className="mb-2 font-semibold">{{ 'job-templates': 'Job templates', 'workflow-templates': 'Workflow templates', schedules: 'Schedules', launches: 'Launches' }[kind]}</h3>
      {!lists[kind]?.length ? <p className="text-slate-400">No {kind}.</p> : <ul className="space-y-2">{lists[kind].map(item => <li key={item.id} className="flex flex-wrap items-center gap-3"><span>{item.attributes.name || item.id} {item.attributes.status ? `— ${item.attributes.status}` : ''}</span>
        {(kind === 'job-templates' || kind === 'workflow-templates') && can('run:apply') && <button className={button} disabled={busy || Boolean(pending.current)} onClick={() => void choose(item)}>Launch</button>}
        {kind === 'launches' && <button className={button} onClick={() => void detail(item.id).catch(e => setError(String(e)))}>View</button>}
        {kind === 'schedules' && <span className="text-slate-400">{String(item.attributes.cron ?? '')} {String(item.attributes.timezone ?? '')} {item.attributes.enabled ? 'enabled' : 'disabled'}</span>}
      </li>)}</ul>}</section>)}
    {template && <section className="space-y-3 rounded-lg border border-slate-700 p-4"><h3 className="font-semibold">Launch {template.attributes.name || template.id}</h3><p className="text-slate-400">Survey answers are not secret.</p>
      {template.attributes.survey?.map(q => <label key={q.name} className="flex flex-wrap items-center gap-2">{q.name}{q.required ? ' (required)' : ''}
        {q.type === 'boolean' ? <select className={input} value={answers[q.name] === undefined ? '' : String(answers[q.name])} onChange={e => setAnswers(v => { const next = { ...v }; if (e.target.value === '') delete next[q.name]; else next[q.name] = e.target.value === 'true'; return next })}><option value="">Select</option><option value="true">True</option><option value="false">False</option></select> : q.type === 'choice' ? <select className={input} value={String(answers[q.name] ?? '')} onChange={e => setAnswers(v => ({ ...v, [q.name]: e.target.value }))}><option value="">Select</option>{q.choices?.map(c => <option key={c}>{c}</option>)}</select> : <input className={input} type={q.type === 'integer' || q.type === 'number' ? 'number' : 'text'} step={q.type === 'integer' ? '1' : 'any'} value={String(answers[q.name] ?? '')} onChange={e => setAnswers(v => { const next = { ...v }; if (e.target.value === '') delete next[q.name]; else next[q.name] = q.type === 'integer' || q.type === 'number' ? Number(e.target.value) : e.target.value; return next })} />}</label>)}
      <div className="flex gap-2"><button className={button} disabled={busy} onClick={() => void launch()}>Submit launch</button><button className={button} disabled={Boolean(pending.current)} onClick={() => setTemplate(null)}>Close</button></div></section>}
    {selected && <section className="space-y-3 rounded-lg border border-slate-700 p-4"><h3 className="font-semibold">Launch {selected.id} — {selected.attributes.status}</h3><p>Launched by {selected.attributes.actor}</p>
      {can('run:cancel') && selected.attributes.permissions?.['can-cancel'] && <button className={button} disabled={busy} onClick={() => void action(`/launches/${pathId(selected.id)}/actions/cancel`)}>Cancel launch</button>}
      {permissions['container-dispatch'] && can('run:apply') && selected.attributes.nodes?.some(n => n.kind === 'job' && n.status === 'queued') && <button className={button} disabled={busy} onClick={() => void action(`/launches/${pathId(selected.id)}/actions/dispatch-container`)}>Dispatch container</button>}
      <ul className="space-y-3">{selected.attributes.nodes?.map(node => <li key={node.id} className="rounded border border-slate-700 p-3"><p>{node.id} — {node.kind}: {node.status}</p>
        {node.kind === 'approval' && node.status === 'awaiting-approval' && can('ansible:approve') && selected.attributes.actor !== permissions.actor && <div className="mt-2 flex gap-2">{['approve', 'deny'].map(decision => <button key={decision} className={button} disabled={busy} onClick={() => void action(`/launches/${pathId(selected.id)}/nodes/${pathId(node.id)}/actions/${decision}`)}>{decision === 'approve' ? 'Approve' : 'Deny'}</button>)}</div>}
        {node.result && <><pre className="mt-2 overflow-auto whitespace-pre-wrap text-xs">{JSON.stringify(node.result.hosts, null, 2)}</pre>{node.result['has-artifact'] && <div className="mt-2 flex gap-2">{['log', 'events', 'payloads'].map(kind => <button key={kind} className={button} onClick={() => void artifact(node.id, kind)}>Download {kind}</button>)}</div>}</>}
      </li>)}</ul><details><summary>Workflow edges</summary><pre className="overflow-auto text-xs">{JSON.stringify(selected.attributes.edges, null, 2)}</pre></details></section>}
  </div>
}
