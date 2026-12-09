import { describe, it, expect } from 'vitest'
import { isCloudControllerUrl } from '../omada'

describe('isCloudControllerUrl', () => {
  it.each([
    'https://euw1-omada-northbound.tplinkcloud.com',
    'https://aps1-omada-controller.TPLINKCLOUD.com/path',
    'use1-omada-northbound.tplinkcloud.com',
    ' https://tplinkcloud.com ',
  ])('recognises %s as a cloud controller', (url) => {
    expect(isCloudControllerUrl(url)).toBe(true)
  })

  it.each([
    '',
    'https://192.168.0.2:8043',
    'https://omada.lan',
    'https://tplinkcloud.com.attacker.example',
    'https://nottplinkcloud.com',
    'https://',
  ])('does not treat %j as a cloud controller', (url) => {
    expect(isCloudControllerUrl(url)).toBe(false)
  })
})
