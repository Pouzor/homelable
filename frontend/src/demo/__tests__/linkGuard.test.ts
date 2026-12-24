import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { installLinkGuard, isLanUrl } from '../linkGuard'
import { useDemoNoticeStore } from '../store'

const ORIGIN = 'https://homelable.net'

describe('isLanUrl', () => {
  it.each([
    'http://192.168.1.10:8006', 'http://10.0.0.1', 'http://172.16.0.1', 'http://172.31.9.9', 'http://127.0.0.1',
    'http://169.254.1.1', 'https://nas.lan', 'http://ha.local', 'http://nas.home.arpa', 'http://nas', 'http://[fd00::1]/', 'http://[fe80::1]/',
  ])('%s is on the visitor network', (url) => expect(isLanUrl(url, ORIGIN)).toBe(true))

  it.each([
    'https://github.com/Pouzor/homelable', 'https://homelable.net/changelog/', '/demo/view', '#top',
    'http://172.32.0.1', 'http://8.8.8.8', 'mailto:a@b.lan', 'http://',
  ])('%s is not', (url) => expect(isLanUrl(url, ORIGIN)).toBe(false))
})

describe('installLinkGuard', () => {
  let uninstall: () => void
  /** Fire `type` inside a link; its own handler reports what reached it. */
  const press = (href: string, type = 'click') => {
    const a = document.createElement('a')
    a.href = href
    const child = a.appendChild(document.createElement('span'))
    document.body.append(a)
    const own = vi.fn((e: Event) => {
      const blocked = e.defaultPrevented
      e.preventDefault() // jsdom cannot navigate
      return blocked
    })
    a.addEventListener(type, own)
    child.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }))
    return own
  }

  beforeEach(() => { uninstall = installLinkGuard() })
  afterEach(() => {
    uninstall()
    document.body.innerHTML = ''
    useDemoNoticeStore.getState().close()
  })

  it.each(['click', 'auxclick'])('blocks a %s on a device link and explains it', (type) => {
    expect(press('http://192.168.1.20', type)).not.toHaveBeenCalled()
    expect(useDemoNoticeStore.getState().feature).toBe('open-device')
  })

  it('leaves public links alone', () => {
    expect(press('https://github.com/Pouzor/homelable')).toHaveReturnedWith(false)
    expect(useDemoNoticeStore.getState().feature).toBeNull()
  })

  it('stops once uninstalled', () => {
    uninstall()
    expect(press('http://192.168.1.20')).toHaveReturnedWith(false)
    expect(useDemoNoticeStore.getState().feature).toBeNull()
  })
})
