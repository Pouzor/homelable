/**
 * Generated documents of the live demo. A trimmed port of
 * `backend/app/services/doc_template.py`: what a visitor sees being generated
 * must look like what a real installation writes.
 */
import type { Design, InventoryEntry } from '@/types'
import { getServiceUrl } from '@/utils/serviceUrl'
import type { DocumentSummary } from '@/documentation/types'

const EMPTY = '—'
const PROMPT = '_…_'

export interface DeviceContext {
  zone?: string
  /** "Rack **Main rack**, U8–U9" */
  rack?: string
  connections: string[]
}

export const nameOf = (d: InventoryEntry): string => d.label || d.friendly_name || d.hostname || d.ip || 'device'
const typeOf = (d: InventoryEntry): string | null => d.type ?? d.suggested_type

function cell(value: unknown): string {
  if (value === null || value === undefined || value === '') return EMPTY
  return String(value).replace(/\\/g, '\\\\').replace(/\|/g, '\\|').split(/\s+/).join(' ')
}

function frontmatter(values: Record<string, string | number | null>): string {
  const lines = Object.entries(values).filter(([, v]) => v !== null && v !== '').map(([k, v]) => `${k}: ${v}`)
  return ['---', ...lines, '---'].join('\n')
}

const BLOCKS: Record<string, (d: InventoryEntry, context: DeviceContext) => string> = {
  'device-info': (d) => [
    '| | |', '|---|---|',
    ...([
      ['Type', typeOf(d)],
      ['Vendor / Model', [d.vendor, d.model].filter(Boolean).join(' / ')],
      ['Hostname', d.hostname],
      ['IP', d.ip],
      ['MAC', d.mac],
      ['OS', d.os],
      ['First discovered', `${d.discovered_at.slice(0, 10)} (${d.discovery_source ?? EMPTY})`],
      ['Status check', d.check_method ? `\`${d.check_method}\`` : null],
    ] as const).map(([label, value]) => `| ${label} | ${cell(value)} |`),
  ].join('\n'),

  hardware: (d) => {
    const property = (...keys: string[]) => d.properties?.find((p) => keys.includes(p.key.toLowerCase()))?.value
    return [
      '| CPU | RAM | Disk |', '|---|---|---|',
      `| ${cell(property('cpu', 'cpu cores') ?? d.cpu_model)} | ${cell(property('ram', 'memory'))} | ${cell(property('disk', 'storage'))} |`,
    ].join('\n')
  },

  services: (d) => {
    if (!d.services.length) return '_No service has been fingerprinted on this device yet._'
    return d.services.map((service) => {
      const url = getServiceUrl(service, d.ip ?? d.hostname ?? undefined)
      return [
        `### ${service.service_name}${service.port ? ` — \`${service.port}/${service.protocol}\`` : ''}`, '',
        ...(url ? [`- **URL** — <${url}>`] : []),
        ...(service.category ? [`- **Category** — ${service.category}`] : []),
        `- **Purpose** — ${PROMPT}`,
        `- **Credentials** — ${PROMPT} _(where they are kept — never the secret itself)_`,
        `- **Depends on** — ${PROMPT}`,
      ].join('\n')
    }).join('\n\n')
  },

  properties: (d) => d.properties?.length
    ? ['| Key | Value |', '|---|---|', ...d.properties.map((p) => `| ${cell(p.key)} | ${cell(p.value)} |`)].join('\n')
    : '',

  rack: (_d, { rack, zone }) => [rack && `${rack}.`, zone && `Zone **${zone}**.`].filter(Boolean).join(' '),

  network: (d, { connections }) => [
    `- **Subnet / VLAN** — ${d.ip ? `${d.ip.split('.').slice(0, 3).join('.')}.0/24` : PROMPT}`,
    `- **Connected to** — ${connections.length ? connections.map((c) => `\`${c}\``).join(', ') : PROMPT}`,
    `- **DNS names** — ${PROMPT}`,
    `- **Firewall / exposure** — ${PROMPT}`,
    `- **Reverse proxy** — ${PROMPT}`,
  ].join('\n'),
}

export function renderBlock(name: string, device: InventoryEntry, context: DeviceContext): string | null {
  return BLOCKS[name]?.(device, context) ?? null
}

export function renderDeviceDocument(d: InventoryEntry, context: DeviceContext, today: string): string {
  const block = (name: string) => renderBlock(name, d, context) ?? ''
  const optional = (heading: string, content: string) => (content ? [`### ${heading}`, '', content, ''] : [])
  return [
    frontmatter({ homelable: 1, title: nameOf(d), device: d.id, type: typeOf(d), tags: '[]', criticality: 'medium', review_every: '6m', created: today }),
    '', `# ${nameOf(d)}`, '',
    '> _One line: what this device is for. Replace this quote._', '',
    '## Device Information', '', block('device-info'), '',
    '### Hardware', '', block('hardware'), '',
    ...optional('Physical location', block('rack')),
    ...optional('Properties', block('properties')),
    '## Services', '', block('services'), '',
    '## Network', '', block('network'), '',
    '## Configuration', '',
    '_How it is set up, where the config lives, what is not default, and what', 'would be needed to rebuild it from scratch._', '',
    '## Operations', '',
    ...['Start / stop', 'Backup', 'Update procedure', 'Monitoring and alerts'].flatMap((h) => [`### ${h}`, '', PROMPT, '']),
    '## Troubleshooting', '',
    '| Symptom | Likely cause | Fix |', '|---|---|---|', `| ${PROMPT} | ${PROMPT} | ${PROMPT} |`, '',
    '## Dependencies', '', `- **Depends on** — ${PROMPT}`, `- **Used by** — ${PROMPT}`, '',
    '## Changelog', '', '| Date | Change |', '|---|---|', `| ${today} | Document created |`, '',
    '## Notes', '', d.notes?.trim() || '_Anything worth remembering about this device._', '',
  ].join('\n')
}

const HEADINGS: Record<string, string[]> = {
  runbook: ['Trigger', 'Preconditions', 'Steps', 'Verification', 'Rollback', 'Escalation'],
  service: ['What it does', 'Endpoints', 'Components', 'Configuration', 'Backup', 'Failure modes'],
  network: ['Topology', 'Subnets and VLANs', 'DHCP and DNS', 'Routing', 'Firewall zones', 'Remote access'],
  incident: ['Timeline', 'Impact', 'Root cause', 'Fix', 'What to change'],
  procedure: ['Goal', 'Prerequisites', 'Steps', 'Verification'],
  decision: ['Status', 'Context', 'Decision', 'Consequences'],
  zone: ['Purpose', 'Members', 'Addressing', 'Access', 'Notes'],
}

export function renderLibraryDocument(template: string, title: string, today: string): string {
  const headings = HEADINGS[template] ?? []
  return [
    frontmatter({ homelable: 1, title, template: headings.length ? template : null, tags: '[]', created: today }),
    '', `# ${title}`, '',
    ...headings.flatMap((h) => [`## ${h}`, '', PROMPT, '']),
  ].join('\n')
}

export function renderHomepage(title: string, designs: Design[], docs: DocumentSummary[], today: string): string {
  const top = docs.filter((d) => (d.kind === 'page' || d.kind === 'folder') && !d.parent_id)
  const devices = docs.filter((d) => d.kind === 'device')
  const list = (items: string[], empty: string) => (items.length ? items : [empty])
  return [
    frontmatter({ homelable: 1, title, template: 'homepage', tags: '[]', created: today }),
    '', `# ${title}`, '', '_Where everything in this homelab is written down._', '',
    '## Canvases', '', ...list(designs.map((d) => `- [${d.name}](?design=${d.id}) — ${d.design_type}`), '_No canvas yet._'), '',
    '## Library', '', ...list(top.map((d) => `- [[doc:${d.id}|${d.title}]]${d.kind === 'folder' ? ' (folder)' : ''}`), '_Nothing filed yet — runbooks and overviews land here._'), '',
    '## Key devices', '', ...list(devices.map((d) => `- [[doc:${d.id}|${d.title}]]`), '_No device documented yet._'), '',
  ].join('\n')
}
