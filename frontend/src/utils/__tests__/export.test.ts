import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { exportToPng, exportToSvg, EXPORT_QUALITY_OPTIONS, EXPORT_BACKGROUND_OPTIONS, type ExportOptions } from '../export'

const mockToPng = vi.fn()
const mockToSvg = vi.fn()
vi.mock('html-to-image', () => ({
  toPng: (...args: unknown[]) => mockToPng(...args),
  toSvg: (...args: unknown[]) => mockToSvg(...args),
}))

describe('exportToPng', () => {
  let el: HTMLElement
  let clickSpy: ReturnType<typeof vi.fn>
  let appendSpy: ReturnType<typeof vi.spyOn>
  let removeSpy: ReturnType<typeof vi.spyOn>
  let createSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    el = document.createElement('div')
    clickSpy = vi.fn()
    createSpy = vi.spyOn(document, 'createElement').mockReturnValue(
      Object.assign(document.createElement('a'), { click: clickSpy }) as HTMLAnchorElement
    )
    appendSpy = vi.spyOn(document.body, 'appendChild').mockImplementation((n) => n)
    removeSpy = vi.spyOn(document.body, 'removeChild').mockImplementation((n) => n)
    mockToPng.mockResolvedValue('data:image/png;base64,abc')
    mockToSvg.mockResolvedValue('data:image/svg+xml;base64,abc')
  })

  afterEach(() => {
    createSpy.mockRestore()
    appendSpy.mockRestore()
    removeSpy.mockRestore()
  })

  it('calls toPng with pixelRatio 1 for standard quality', async () => {
    await exportToPng(el, 'standard')
    expect(mockToPng).toHaveBeenCalledWith(el, expect.objectContaining({ pixelRatio: 1 }))
  })

  it('calls toPng with pixelRatio 2 for high quality', async () => {
    await exportToPng(el, 'high')
    expect(mockToPng).toHaveBeenCalledWith(el, expect.objectContaining({ pixelRatio: 2 }))
  })

  it('calls toPng with pixelRatio 4 for ultra quality', async () => {
    await exportToPng(el, 'ultra')
    expect(mockToPng).toHaveBeenCalledWith(el, expect.objectContaining({ pixelRatio: 4 }))
  })

  it('defaults to high quality when no quality arg given', async () => {
    await exportToPng(el)
    expect(mockToPng).toHaveBeenCalledWith(el, expect.objectContaining({ pixelRatio: 2 }))
  })

  it('triggers a download with the correct filename', async () => {
    await exportToPng(el, 'high')
    expect(clickSpy).toHaveBeenCalled()
  })

  it('defaults to dark background color', async () => {
    await exportToPng(el, 'standard')
    expect(mockToPng).toHaveBeenCalledWith(el, expect.objectContaining({ backgroundColor: '#0d1117' }))
  })

  it('uses white background color when white is requested (printing)', async () => {
    await exportToPng(el, 'standard', 'white')
    expect(mockToPng).toHaveBeenCalledWith(el, expect.objectContaining({ backgroundColor: '#ffffff' }))
  })

  it('forces the element background to white during capture, then restores it', async () => {
    el.style.backgroundColor = 'rgb(13, 17, 23)'
    let bgDuringCapture = ''
    mockToPng.mockImplementation(() => {
      bgDuringCapture = el.style.backgroundColor
      return Promise.resolve('data:image/png;base64,abc')
    })
    await exportToPng(el, 'standard', 'white')
    // the live element is painted white only for the duration of the capture
    expect(bgDuringCapture).toBe('rgb(255, 255, 255)')
    // and is restored afterwards so the on-screen canvas is untouched
    expect(el.style.backgroundColor).toBe('rgb(13, 17, 23)')
  })

  it('attaches the download anchor to the DOM so Firefox triggers the download', async () => {
    await exportToPng(el, 'high')
    expect(appendSpy).toHaveBeenCalled()
    expect(removeSpy).toHaveBeenCalled()
  })
})

describe('exportToSvg', () => {
  let el: HTMLElement
  let clickSpy: ReturnType<typeof vi.fn>
  let appendSpy: ReturnType<typeof vi.spyOn>
  let removeSpy: ReturnType<typeof vi.spyOn>
  let createSpy: ReturnType<typeof vi.spyOn>

  beforeEach(() => {
    el = document.createElement('div')
    clickSpy = vi.fn()
    createSpy = vi.spyOn(document, 'createElement').mockReturnValue(
      Object.assign(document.createElement('a'), { click: clickSpy }) as HTMLAnchorElement
    )
    appendSpy = vi.spyOn(document.body, 'appendChild').mockImplementation((n) => n)
    removeSpy = vi.spyOn(document.body, 'removeChild').mockImplementation((n) => n)
    mockToSvg.mockResolvedValue('data:image/svg+xml;base64,abc')
  })

  afterEach(() => {
    createSpy.mockRestore()
    appendSpy.mockRestore()
    removeSpy.mockRestore()
  })

  it('defaults to dark background color', async () => {
    await exportToSvg(el)
    expect(mockToSvg).toHaveBeenCalledWith(el, expect.objectContaining({ backgroundColor: '#0d1117' }))
  })

  it('uses white background color when white is requested (printing)', async () => {
    await exportToSvg(el, 'white')
    expect(mockToSvg).toHaveBeenCalledWith(el, expect.objectContaining({ backgroundColor: '#ffffff' }))
  })

  it('forces the element background to white during capture, then restores it', async () => {
    el.style.backgroundColor = 'rgb(13, 17, 23)'
    let bgDuringCapture = ''
    mockToSvg.mockImplementation(() => {
      bgDuringCapture = el.style.backgroundColor
      return Promise.resolve('data:image/svg+xml;base64,abc')
    })
    await exportToSvg(el, 'white')
    expect(bgDuringCapture).toBe('rgb(255, 255, 255)')
    expect(el.style.backgroundColor).toBe('rgb(13, 17, 23)')
  })

  it('triggers a download', async () => {
    await exportToSvg(el)
    expect(clickSpy).toHaveBeenCalled()
  })
})

describe.each([
  { name: 'exportToPng', mock: mockToPng, run: (el: HTMLElement, o?: ExportOptions) => exportToPng(el, 'high', 'white', o) },
  { name: 'exportToSvg', mock: mockToSvg, run: (el: HTMLElement, o?: ExportOptions) => exportToSvg(el, 'white', o) },
])('$name canvas layers', ({ mock, run }) => {
  let root: HTMLElement
  let clickSpy: ReturnType<typeof vi.spyOn>
  const find = (selector: string) => root.querySelector<HTMLElement>(selector)!

  beforeEach(() => {
    root = document.createElement('div')
    root.className = 'react-flow'
    root.innerHTML = `
      <svg class="react-flow__background" style="background-color: rgb(20, 20, 20)"></svg>
      <div class="react-flow__viewport">node</div>
      <div class="react-flow__panel react-flow__controls"></div>
      <div class="react-flow__panel top left"></div>
      <div class="react-flow__panel react-flow__attribution"></div>`
    clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    mock.mockReset()
    mock.mockResolvedValue('data:image/png;base64,abc')
  })

  afterEach(() => clickSpy.mockRestore())

  const filterFor = async (options?: ExportOptions) => {
    await run(root, options)
    return mock.mock.calls[0][1].filter as (node: Node) => boolean
  }

  it('paints the grid layer in the export colour during capture, then restores it (#716)', async () => {
    let during = ''
    mock.mockImplementation(() => {
      during = find('.react-flow__background').style.backgroundColor
      return Promise.resolve('data:image/png;base64,abc')
    })
    await run(root)
    expect(during).toBe('rgb(255, 255, 255)')
    expect(find('.react-flow__background').style.backgroundColor).toBe('rgb(20, 20, 20)')
  })

  it('restores the grid layer when the capture fails', async () => {
    mock.mockRejectedValue(new Error('boom'))
    await expect(run(root)).rejects.toThrow('boom')
    expect(find('.react-flow__background').style.backgroundColor).toBe('rgb(20, 20, 20)')
  })

  it('leaves the grid out only when showGrid is false (#718)', async () => {
    expect((await filterFor({ showGrid: false }))(find('.react-flow__background'))).toBe(false)
    mock.mockClear()
    expect((await filterFor())(find('.react-flow__background'))).toBe(true)
  })

  it('always leaves the on-screen controls out, but keeps nodes, text and attribution', async () => {
    const filter = await filterFor({ showGrid: true })
    expect(filter(find('.react-flow__controls'))).toBe(false)
    expect(filter(find('.react-flow__panel.top'))).toBe(false)
    expect(filter(find('.react-flow__attribution'))).toBe(true)
    expect(filter(find('.react-flow__viewport'))).toBe(true)
    expect(filter(find('.react-flow__viewport').firstChild!)).toBe(true)
  })
})

describe('EXPORT_QUALITY_OPTIONS', () => {
  it('has exactly three options', () => {
    expect(EXPORT_QUALITY_OPTIONS).toHaveLength(3)
  })

  it('options are standard, high, ultra in order', () => {
    expect(EXPORT_QUALITY_OPTIONS.map((o) => o.value)).toEqual(['standard', 'high', 'ultra'])
  })

  it('pixel ratios are 1, 2, 4', () => {
    expect(EXPORT_QUALITY_OPTIONS.map((o) => o.pixelRatio)).toEqual([1, 2, 4])
  })
})

describe('EXPORT_BACKGROUND_OPTIONS', () => {
  it('offers dark and white', () => {
    expect(EXPORT_BACKGROUND_OPTIONS.map((o) => o.value)).toEqual(['dark', 'white'])
  })

  it('maps to the expected colors', () => {
    expect(EXPORT_BACKGROUND_OPTIONS.map((o) => o.color)).toEqual(['#0d1117', '#ffffff'])
  })
})
