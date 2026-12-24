import fs from 'node:fs'
import path from 'node:path'
import type { Plugin } from 'vite'

const URL = 'https://homelable.net/demo/'
const TITLE = 'Homelable live demo: map your homelab in the browser'
const DESCRIPTION = 'Try Homelable without installing it: a network diagram, a radial view and a server rack, filled with a fictional homelab.'

/** Page metadata of the live demo, and the static page behind its `/view` route. */
export function demoPage(): Plugin {
  return {
    name: 'homelable-demo-page',
    apply: 'build',
    transformIndexHtml: (html) => ({
      html: html
        .replace(/<title>.*<\/title>/, `<title>${TITLE}</title>`)
        .replace(/(<meta name="description" content=")[^"]*/, `$1${DESCRIPTION}`),
      tags: [
        { tag: 'link', attrs: { rel: 'canonical', href: URL }, injectTo: 'head' },
        ...Object.entries({
          'og:type': 'website',
          'og:url': URL,
          'og:title': TITLE,
          'og:description': DESCRIPTION,
          'og:image': 'https://homelable.net/media/og-cover.png',
        }).map(([property, content]) => ({ tag: 'meta', attrs: { property, content }, injectTo: 'head' as const })),
      ],
    }),
    // A static host has no SPA fallback: /demo/view needs a file of its own.
    writeBundle: ({ dir }) => {
      if (dir) fs.copyFileSync(path.join(dir, 'index.html'), path.join(dir, 'view.html'))
    },
  }
}
