import { IMPORTER, type ImporterKey } from '@/utils/importers'

const REPO = 'https://github.com/Pouzor/homelable/blob/main'

export const DEMO_LINKS = {
  install: 'https://homelable.net/#deploy',
  homeAssistant: 'https://homelable.net/#hacs',
  features: `${REPO}/FEATURES.md`,
} as const

export interface DemoFeature {
  title: string
  /** What the feature does on a real installation. */
  description: string
  docsHref: string
}

const FEATURES = {
  scan: {
    title: 'Network scan',
    description: 'Scans the IP ranges you choose, finds the devices on your network and recognises the services they run. What it finds lands in the Device Inventory for you to review.',
    docsHref: DEMO_LINKS.features,
  },
  'scan-history': {
    title: 'Scan History',
    description: 'Lists every scan and import, with live progress, duration, devices found and errors. A running scan can be stopped from here.',
    docsHref: DEMO_LINKS.features,
  },
  inventory: {
    title: 'Device Inventory',
    description: 'Holds every device found by a scan or an import. Search and filter them, merge duplicates, then approve the ones you want on a canvas or hide the rest.',
    docsHref: DEMO_LINKS.features,
  },
  'docs-export': {
    title: 'Export all',
    description: 'Downloads the whole documentation as a zip of Markdown files, folders included. In this demo, each page can still be downloaded on its own.',
    docsHref: `${REPO}/docs/documentation.md`,
  },
  'docs-upload': {
    title: 'Images and PDFs',
    description: 'Drop, paste or pick a file while editing, and it is stored on your server and inserted in the page.',
    docsHref: `${REPO}/docs/documentation.md`,
  },
  'link-review': {
    title: 'Link review',
    description: 'Compares the links your switches report over SNMP / LLDP with the ones on the canvas, and offers to draw, update or remove those that differ.',
    docsHref: `${REPO}/docs/snmp-import.md`,
  },
  'git-sync': {
    title: 'Git sync',
    description: 'Pushes your documentation and diagrams to a git repository you own, and restores them from it.',
    docsHref: `${REPO}/docs/git-sync.md`,
  },
  'rack-import-links': {
    title: 'Import links',
    description: 'Creates the patch cables of a rack from the links already drawn between the same devices on your network canvases.',
    docsHref: `${REPO}/docs/rack-canvas.md`,
  },
  'status-checks': {
    title: 'Status checks',
    description: 'Polls each device and service (ping, HTTP, TCP, SSH…) at the interval you set and updates the canvas live. The status changes you see in this demo are simulated.',
    docsHref: DEMO_LINKS.features,
  },
  'auto-sync': {
    title: 'Automatic imports',
    description: 'Re-imports Proxmox, UniFi, Zigbee2MQTT and your other sources on a schedule, so new devices show up on their own.',
    docsHref: DEMO_LINKS.features,
  },
  'floor-plan': {
    title: 'Floor plan',
    description: 'Upload an image of your home or office and place your devices on top of it.',
    docsHref: DEMO_LINKS.features,
  },
  'open-device': {
    title: 'Open a device',
    description: 'Opens the web interface of the device or service in a new tab. The devices in this demo are fictional, so there is nothing to open.',
    docsHref: DEMO_LINKS.features,
  },
} satisfies Record<string, DemoFeature>

export type DemoFeatureKey = keyof typeof FEATURES | `import-${ImporterKey}`

/** Importers without a page of their own under docs/. */
const NO_DOCS_PAGE: ReadonlySet<ImporterKey> = new Set(['unifi'])

export function getDemoFeature(key: DemoFeatureKey): DemoFeature {
  if (key in FEATURES) return FEATURES[key as keyof typeof FEATURES]
  const importer = IMPORTER[key.slice('import-'.length) as ImporterKey]
  return {
    title: `Import from ${importer.product}`,
    description: importer.tile.description,
    docsHref: NO_DOCS_PAGE.has(importer.key) ? DEMO_LINKS.features : `${REPO}/docs/${importer.key}-import.md`,
  }
}
