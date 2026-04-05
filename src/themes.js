/**
 * Theme system — 10 curated color palettes for the learning harness.
 * Users pick one for regular mode and one for sidequest mode.
 */

import chalk from 'chalk'

function pal(accent, heading, subheading, progress, dim, border, highlight, check, insightLabel) {
  return {
    accent:     chalk.rgb(...accent),
    heading:    chalk.rgb(...heading),
    subheading: chalk.rgb(...subheading),
    progress:   chalk.rgb(...progress),
    dim:        chalk.rgb(...dim),
    border:     chalk.rgb(...border),
    highlight:  chalk.rgb(...highlight),
    check:      chalk.rgb(...check),
    insightLabel,
  }
}

/**
 * All available palettes. Each has a name, description, and the palette object.
 */
export const PALETTES = [
  {
    name: 'Scholar',
    description: 'Warm coral and soft blue — the classic',
    palette: pal(
      [225,105,120], [225,105,120], [100,130,235], [44,122,57],
      [102,102,102], [153,153,153], [225,105,120], [44,122,57],
      'Key Insight'
    ),
  },
  {
    name: 'Midnight',
    description: 'Deep purple and electric blue — night owl energy',
    palette: pal(
      [180,130,255], [180,130,255], [80,180,255], [120,220,180],
      [100,100,130], [130,120,160], [180,130,255], [120,220,180],
      'Midnight Thought'
    ),
  },
  {
    name: 'Ember',
    description: 'Warm amber and deep red — fireside learning',
    palette: pal(
      [255,160,50], [255,160,50], [220,80,60], [255,200,80],
      [140,110,90], [180,140,100], [255,160,50], [255,200,80],
      'Burning Question'
    ),
  },
  {
    name: 'Forest',
    description: 'Emerald green and warm earth — grounded',
    palette: pal(
      [60,180,100], [60,180,100], [160,130,80], [40,160,80],
      [100,110,90], [130,140,120], [60,180,100], [40,160,80],
      'Root Insight'
    ),
  },
  {
    name: 'Ocean',
    description: 'Teal and cyan — deep and calm',
    palette: pal(
      [50,200,200], [50,200,200], [80,140,220], [60,190,160],
      [100,120,130], [120,150,160], [50,200,200], [60,190,160],
      'Deep Current'
    ),
  },
  {
    name: 'Neon',
    description: 'Hot pink and electric green — cyberpunk terminal',
    palette: pal(
      [255,60,150], [255,60,150], [60,255,160], [255,255,80],
      [120,120,140], [160,140,180], [255,60,150], [60,255,160],
      'Signal Boost'
    ),
  },
  {
    name: 'Sunset',
    description: 'Peach and warm purple — golden hour vibes',
    palette: pal(
      [255,150,120], [255,150,120], [180,120,220], [255,180,80],
      [130,110,110], [170,140,140], [255,150,120], [255,180,80],
      'Horizon Line'
    ),
  },
  {
    name: 'Arctic',
    description: 'Ice blue and silver — clean and sharp',
    palette: pal(
      [140,200,255], [140,200,255], [200,210,230], [100,220,200],
      [140,150,160], [170,180,190], [140,200,255], [100,220,200],
      'Crystal Clear'
    ),
  },
  {
    name: 'Sakura',
    description: 'Soft pink and lavender — cherry blossom calm',
    palette: pal(
      [240,140,170], [240,140,170], [170,140,220], [140,200,160],
      [140,120,130], [180,160,170], [240,140,170], [140,200,160],
      'Petal Drop'
    ),
  },
  {
    name: 'Sidequest',
    description: 'Golden yellow, crimson, electric blue — adventure mode',
    palette: pal(
      [255,210,0], [100,160,255], [220,40,55], [60,130,246],
      [120,140,180], [80,140,255], [220,40,55], [40,100,235],
      'Discovery Zone'
    ),
  },
]

/**
 * Look up a palette by name (case-insensitive).
 */
export function getPalette(name) {
  if (!name) return PALETTES[0].palette
  const entry = PALETTES.find(p => p.name.toLowerCase() === name.toLowerCase())
  return entry ? entry.palette : PALETTES[0].palette
}

/**
 * Build a custom palette from course.yaml theme config RGB arrays.
 * Falls back to Scholar defaults.
 */
export function buildThemeFromConfig(themeConfig) {
  if (!themeConfig) return null
  const p = themeConfig.primary || [225, 105, 120]
  const s = themeConfig.secondary || [100, 130, 235]
  const g = themeConfig.progress || [44, 122, 57]
  return pal(p, p, s, g, [102,102,102], [153,153,153], p, g, 'Key Insight')
}
