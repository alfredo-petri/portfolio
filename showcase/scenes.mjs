import { readFileSync } from "node:fs"

const read = (page) =>
  readFileSync(new URL(`./scenes/${page}.svg`, import.meta.url), "utf8")
    .replace(' xmlns="http://www.w3.org/2000/svg"', "")
    .trim()

const SCENES = new Map([
  ["home", read("home")],
  ["about", read("about")],
  ["experience", read("experience")],
  ["projects", read("projects")],
  ["contact", read("contact")],
])

/** Decorative inline SVG, meant to be the last child of `.hero`. Colors come from `style.css`. */
export const renderScene = (page) => {
  const scene = SCENES.get(page)
  if (scene === undefined) throw new Error("Unknown page")
  return scene
}
