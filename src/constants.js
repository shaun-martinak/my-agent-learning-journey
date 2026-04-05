/**
 * Platform constants — color palettes, spinners, and utilities.
 * Course-specific data lives in course.yaml manifests.
 */

import chalk from 'chalk'

// ---------------------------------------------------------------------------
// Color palettes
// ---------------------------------------------------------------------------

export const SCHOLAR = {
  accent:       chalk.rgb(225,105,120),
  heading:      chalk.rgb(225,105,120),
  subheading:   chalk.rgb(100,130,235),
  progress:     chalk.rgb(44,122,57),
  dim:          chalk.rgb(102,102,102),
  border:       chalk.rgb(153,153,153),
  highlight:    chalk.rgb(225,105,120),
  check:        chalk.rgb(44,122,57),
  insightLabel: 'Key Insight',
}

export const SIDEQUEST = {
  accent:       chalk.rgb(255,210,0),
  heading:      chalk.rgb(100,160,255),
  subheading:   chalk.rgb(220,40,55),
  progress:     chalk.rgb(60,130,246),
  dim:          chalk.rgb(120,140,180),
  border:       chalk.rgb(80,140,255),
  highlight:    chalk.rgb(220,40,55),
  check:        chalk.rgb(40,100,235),
  insightLabel: 'Discovery Zone',
}

// ---------------------------------------------------------------------------
// Brand
// ---------------------------------------------------------------------------

export const BRAND_NAME = 'My Agent Learning Journey'

export const LOGO_LINES = [
  '  ███╗   ███╗██╗   ██╗     █████╗  ██████╗ ███████╗███╗  ██╗████████╗',
  '  ████╗ ████║╚██╗ ██╔╝    ██╔══██╗██╔════╝ ██╔════╝████╗ ██║╚══██╔══╝',
  '  ██╔████╔██║ ╚████╔╝     ███████║██║  ███╗█████╗  ██╔██╗██║   ██║   ',
  '  ██║╚██╔╝██║  ╚██╔╝      ██╔══██║██║   ██║██╔══╝  ██║╚████║   ██║   ',
  '  ██║ ╚═╝ ██║   ██║       ██║  ██║╚██████╔╝███████╗██║ ╚███║   ██║   ',
  '  ╚═╝     ╚═╝   ╚═╝       ╚═╝  ╚═╝ ╚═════╝╚══════╝╚═╝  ╚══╝   ╚═╝   ',
  '              L E A R N I N G   J O U R N E Y',
]

export const BRAND_TAGLINE = 'Learn better with an agent on your side.'

// Spinner frames for loading animation
export const PINWHEEL_SCHOLAR = ['◐', '◓', '◑', '◒']
export const PINWHEEL_SIDEQUEST = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']
export const SPARKLE_FRAMES = ['✦', '✧', '✦', '⊹', '✦', '✧', '⊹', '✧']

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

export function splitSections(content) {
  const sections = []
  const lines = content.split('\n')
  let title = ''
  let body = []
  let foundFirstH2 = false

  for (const line of lines) {
    if (line.startsWith('## ')) {
      if (foundFirstH2 && (title || body.length)) {
        sections.push({ title, body: body.join('\n').trim() })
      }
      foundFirstH2 = true
      title = line.replace(/^## /, '').trim()
      body = []
    } else if (foundFirstH2) {
      const cleaned = line
        .replace(/^# .+$/, '')
        .replace(/^\*\*Module .+\*\*$/, '')
        .replace(/^\*\*Core Question:.+\*\*$/, '')
      body.push(cleaned)
    }
  }
  if (foundFirstH2 && (title || body.length)) {
    sections.push({ title, body: body.join('\n').trim() })
  }
  return sections
}

export function toKebab(name) {
  return name.toLowerCase().trim().replace(/[^a-z0-9\s-]/g, '').replace(/\s+/g, '-').replace(/-+/g, '-')
}
