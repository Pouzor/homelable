import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Doc, DocBacklink, DocCoverage, DocRevision, DocSearchResult, DocumentSummary } from '@/documentation/types'
import { collectWikiLinks, resolveWikiLink } from '@/documentation/wikilinks'
import { loadCanvas, saveCanvas } from '@/utils/standaloneStorage'
import { demoDevices, handleDocs } from '../docs/localApi'
import { SEED_DOCS } from '../docs/content'
import { DEMO_DEVICES, isDemoDevice } from '../inventory'
import { DEMO_DESIGN_IDS, seedDemo } from '../seed'

const list = () => handleDocs('GET', '/documents') as DocumentSummary[]
const get = (id: string) => handleDocs('GET', `/documents/${id}`) as Doc
const patch = (id: string, data: Record<string, unknown>) => handleDocs('PATCH', `/documents/${id}`, {}, data) as Doc
const create = (data: Record<string, unknown>) => handleDocs('POST', '/documents', {}, data) as Doc
const revisions = (id: string) => handleDocs('GET', `/documents/${id}/revisions`) as DocRevision[]

beforeEach(() => seedDemo())

describe('seeded documents', () => {
  it('has one homepage, and every device document names a demo device', () => {
    expect(list().filter((d) => d.is_homepage).map((d) => d.title)).toEqual(['Home'])
    const devices = list().filter((d) => d.kind === 'device')
    expect(devices.length).toBeGreaterThan(2)
    expect(devices.every((d) => isDemoDevice(d.device_id!))).toBe(true)
  })

  it('has no broken link, to a page or to a canvas', () => {
    for (const { id } of SEED_DOCS) {
      const { body } = get(id)
      for (const link of collectWikiLinks(body.replace(/`[^`]*`/g, ''))) expect(resolveWikiLink(link, list()), `${id}: ${link.raw}`).not.toBeNull()
      for (const [, design] of body.matchAll(/\?design=([\w-]+)/g)) expect(Object.values(DEMO_DESIGN_IDS)).toContain(design)
    }
  })

  it('quotes only addresses of the inventory', () => {
    const known = new Set(DEMO_DEVICES.map((d) => d.ip))
    for (const { id, body } of SEED_DOCS) {
      for (const [ip] of (body ?? '').matchAll(/192\.168\.\d+\.\d+(?!\/)\b/g)) {
        if (!ip.endsWith('.0')) expect(known.has(ip), `${id}: ${ip}`).toBe(true)
      }
    }
  })
})

it('lists metadata without bodies', () => {
  expect(list().every((d) => !('body' in d))).toBe(true)
  expect(list().find((d) => d.id === 'demo-doc-network')).toMatchObject({ tags: ['network', 'vlan'], frontmatter: { review_every: '6m' } })
})

it('saves an edit, keeps the previous version, and restores it', () => {
  const before = get('demo-doc-vpn')
  const saved = patch(before.id, { body: '---\ntitle: VPN only\ntags: [vpn]\n---\nNew text' })
  expect(saved).toMatchObject({ title: 'VPN only', tags: ['vpn'] })
  expect(get(before.id).body).toContain('New text')
  const [revision] = revisions(before.id)
  expect((handleDocs('GET', `/documents/revisions/${revision.id}`) as { body: string }).body).toBe(before.body)
  const restored = handleDocs('POST', `/documents/${before.id}/revisions/${revision.id}/restore`) as Doc
  expect(restored).toMatchObject({ title: before.title, body: before.body })
  expect(revisions(before.id)[0].reason).toBe('restore')
})

it('keeps at most twenty versions', () => {
  for (let i = 0; i < 25; i++) patch('demo-doc-vpn', { body: `v${i}` })
  expect(revisions('demo-doc-vpn')).toHaveLength(20)
})

it('writes a device page from its facts, once', () => {
  const doc = create({ title: 'jellyfin', kind: 'device', device_id: 'demo-jellyfin' })
  for (const text of ['| IP | 192.168.1.64 |', '### Jellyfin — `8096/tcp`', '<http://192.168.1.64:8096>', '`pve-02`']) expect(doc.body).toContain(text)
  expect(doc.edited_at).toBeFalsy()
  expect(() => create({ title: 'x', kind: 'device', device_id: 'demo-jellyfin' })).toThrow('already has a document')
})

it('regenerates a device page, keeping the written one in the history', () => {
  const before = get('demo-doc-nas').body
  const doc = handleDocs('POST', '/documents/demo-doc-nas/regenerate') as Doc
  expect(doc.body).toContain('Rack **Main rack**, U8–U9')
  expect(doc.edited_at).toBeNull()
  expect((handleDocs('GET', `/documents/revisions/${revisions(doc.id)[0].id}`) as Doc).body).toBe(before)
})

it.each(['runbook', 'service', 'network', 'incident', 'procedure', 'decision', 'zone'])('scaffolds the %s template', (template_id) => {
  expect(create({ title: 'T', template_id }).body).toMatch(/## .+/)
})

it('scaffolds a blank page and a homepage', () => {
  expect(create({ title: 'T', template_id: 'blank' }).body).not.toContain('## ')
  expect(create({ title: 'Home 2', template_id: 'homepage' }).body).toContain('[[doc:demo-doc-nas|nas-truenas]]')
})

it('moves the homepage, and refuses to file a folder inside itself', () => {
  patch('demo-doc-network', { is_homepage: true })
  expect(list().filter((d) => d.is_homepage).map((d) => d.id)).toEqual(['demo-doc-network'])
  const sub = create({ title: 'Sub', kind: 'folder', parent_id: 'demo-doc-runbooks' })
  expect(() => patch('demo-doc-runbooks', { parent_id: sub.id })).toThrow('inside itself')
})

it('deletes a folder with what it holds', () => {
  handleDocs('DELETE', '/documents/demo-doc-runbooks')
  expect(list().filter((d) => ['demo-doc-runbooks', 'demo-doc-internet', 'demo-doc-restore'].includes(d.id))).toEqual([])
})

it('finds text, backlinks, coverage and blocks', () => {
  const { hits } = handleDocs('GET', '/documents/search', { q: 'wireguard' }) as DocSearchResult
  expect(hits.map((h) => h.doc_id)).toContain('demo-doc-vpn')
  expect(hits[0].snippet.toLowerCase()).toContain('wireguard')
  const links = handleDocs('GET', '/documents/demo-doc-nas/backlinks') as DocBacklink[]
  expect(links.map((l) => l.doc_id)).toEqual(expect.arrayContaining(['demo-doc-home', 'demo-doc-nasfull']))
  expect(handleDocs('GET', '/documents/coverage')).toMatchObject({ devices: DEMO_DEVICES.length, documented: 4 } satisfies Partial<DocCoverage>)
  expect(handleDocs('GET', '/documents/blocks', { block: 'hardware', device_id: 'demo-pve1' })).toMatchObject({ markdown: expect.stringContaining('64 GB') })
})

it('knows the devices and changes the visitor saved on a canvas', () => {
  const canvas = loadCanvas(DEMO_DESIGN_IDS.network)!
  const nas = canvas.nodes.find((n) => n.data.device_id === 'demo-nas')!
  nas.data.label = 'my-nas'
  canvas.nodes.push({ id: 'mine', type: 'server', position: { x: 0, y: 0 }, data: { label: 'mine', type: 'server', device_id: 'mine', status: 'unknown', services: [] } })
  saveCanvas(DEMO_DESIGN_IDS.network, canvas)
  saveCanvas(DEMO_DESIGN_IDS.radial, { nodes: [], edges: [] })
  const byId = new Map(demoDevices().map((d) => [d.id, d]))
  expect(byId.get('demo-nas')).toMatchObject({ label: 'my-nas', vendor: 'Supermicro', discovered_at: '2026-03-14T09:00:00Z' })
  expect(byId.get('mine')?.label).toBe('mine')
})

it('still works when the browser refuses to store', () => {
  const spy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('blocked') })
  patch('demo-doc-vpn', { body: 'kept in memory' })
  expect(get('demo-doc-vpn').body).toBe('kept in memory')
  spy.mockRestore()
})

it('leaves unknown routes to the caller', () => {
  expect(handleDocs('GET', '/scan/runs')).toBeUndefined()
  expect(handleDocs('POST', '/documents/demo-doc-nas/update-preview')).toBeUndefined()
})
