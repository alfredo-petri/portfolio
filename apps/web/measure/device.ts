import type { CDPSession } from "@playwright/test"
import { defaultSettings } from "lighthouse/core/config/constants.js"
import { emulate } from "lighthouse/core/lib/emulation.js"

import type { Profile } from "./plan.ts"

/** What the browser says of its device to the page, whatever the layout of the page is. */
export interface Device {
  readonly width: number
  readonly height: number
  readonly scale: number
  readonly touch: boolean
  readonly coarse: boolean
  readonly agent: string
  /** From the client hints, which only a secure address has, as the ones of this machine. */
  readonly mobile: boolean | undefined
  readonly platform: string | undefined
}

const { screenEmulation: SCREEN, emulatedUserAgent: AGENT } = defaultSettings

/** The desktop is the browser as it comes, as in RF2. The phone has a screen that only `toBePhone` sets. */
export const screenOf = (profile: Profile): { readonly viewport?: null } =>
  profile === "mobile" ? { viewport: null } : {}

/** By the steps and the settings that Lighthouse has for RF1. The network and the processor stay as they are. */
export const toBePhone = (session: CDPSession): Promise<void> =>
  emulate(
    {
      sendCommand: (method: Parameters<CDPSession["send"]>[0], values: never) =>
        session.send(method, values),
    } as never,
    defaultSettings
  )

/** The profile of a device, only if every part of it is of the same one. */
export const profileOf = (device: Device): Profile | undefined => {
  const { width, height, scale, touch, coarse, agent, mobile, platform } = device
  const isPhone =
    width === SCREEN.width &&
    height === SCREEN.height &&
    scale === SCREEN.deviceScaleFactor &&
    touch &&
    coarse &&
    agent === AGENT &&
    mobile === true &&
    platform === "Android"
  if (isPhone) return "mobile"
  const isDesktop =
    width === 1280 &&
    height === 720 &&
    scale === 1 &&
    touch === false &&
    coarse === false &&
    typeof agent === "string" &&
    !/\bMobile\b/.test(agent) &&
    mobile === false &&
    typeof platform === "string" &&
    platform !== "Android"
  return isDesktop ? "desktop" : undefined
}
