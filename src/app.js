/**
 * Codelearn — Interactive course runner.
 * Built with Ink (React for the terminal).
 * Uses React.createElement (h) for zero-build-step execution.
 */

import React, { useState, useEffect, useCallback, useRef } from 'react'
import { Box, Text, useInput, useApp } from 'ink'
import TextInput from 'ink-text-input'
import chalk from 'chalk'
import { join } from 'path'
import { homedir, platform } from 'os'
import { writeFileSync, chmodSync, existsSync } from 'fs'
import { execFile } from 'child_process'
import {
  PINWHEEL_SCHOLAR, PINWHEEL_SIDEQUEST, SPARKLE_FRAMES,
  LOGO_LINES, BRAND_NAME, BRAND_TAGLINE,
  toKebab,
} from './constants.js'
import { PALETTES, getPalette } from './themes.js'
import { findJournals, readJournal, writeJournal, backupJournal } from './journal.js'
import { loadCourseBySlug } from './course-loader.js'

const h = React.createElement

// ---------------------------------------------------------------------------
// Animated Spinner component
// ---------------------------------------------------------------------------

function Spinner({ pal, sq, label }) {
  const frames = sq ? PINWHEEL_SIDEQUEST : PINWHEEL_SCHOLAR
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setFrame(f => (f + 1) % frames.length), 80)
    return () => clearInterval(t)
  }, [frames.length])
  const colorFn = sq ? chalk.rgb(255, 210, 0) : chalk.rgb(87, 105, 247)
  return h(Box, null,
    h(Text, null, colorFn(frames[frame]), ' '),
    label && h(Text, null, pal.dim(label))
  )
}

// ---------------------------------------------------------------------------
// Sparkle border animation (for sidequest transitions)
// ---------------------------------------------------------------------------

function SparkleBorder({ width, pal }) {
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setFrame(f => (f + 1) % SPARKLE_FRAMES.length), 150)
    return () => clearInterval(t)
  }, [])
  const s = SPARKLE_FRAMES[frame]
  const line = (s + ' ').repeat(Math.ceil(width / 2)).slice(0, width)
  return h(Text, null, chalk.rgb(255, 210, 0)(line))
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function bar(current, total, width = 30, pal = getPalette('Scholar')) {
  const ratio = total > 0 ? Math.min(current / total, 1) : 0
  const filled = Math.round(ratio * width)
  return pal.progress('█'.repeat(filled)) + pal.dim('░'.repeat(width - filled)) +
    pal.dim(` ${Math.round(ratio * 100)}% (${current}/${total})`)
}

function getRec(completed, totalLessons) {
  for (let i = 1; i <= totalLessons; i++) if (!completed.has(i)) return i
  return totalLessons
}

// ---------------------------------------------------------------------------
// AI Guide — spawn claude CLI for context-aware Q&A
// ---------------------------------------------------------------------------

function buildLearnerContext(profile, contextMap) {
  if (!profile || !contextMap) return ''
  return Object.entries(profile)
    .map(([key, value]) => contextMap[key]?.[value] || '')
    .filter(Boolean)
    .join(' ')
}

function askClaude(prompt) {
  return new Promise((resolve) => {
    execFile('claude', ['-p', prompt], { timeout: 60000, maxBuffer: 1024 * 512 }, (err, stdout) => {
      if (err) {
        resolve('Hmm, I couldn\'t reach the guide right now. Try again in a moment, or make sure you\'re running inside Claude Code.')
      } else {
        resolve(stdout.trim())
      }
    })
  })
}

function buildGuidePrompt(question, context, guideSystem) {
  return [
    guideSystem,
    '',
    'STUDENT PROFILE:',
    context.learnerContext || 'No profile available yet.',
    'Completed lessons: ' + (context.completedList || 'none yet') + '.',
    '',
    `CURRENT POSITION: Lesson ${context.lessonNum}: "${context.lessonTitle}"`,
    `Section: "${context.sectionTitle}"`,
    '',
    'SECTION CONTENT:',
    context.sectionBody.slice(0, 3000),
    '',
    'STUDENT QUESTION: ' + question,
  ].join('\n')
}

function buildLessonPrompt(sectionContent, sectionTitle, lessonTitle, lessonNum, context, guideSystem) {
  return [
    guideSystem,
    '',
    'STUDENT PROFILE:',
    context.learnerContext || 'No profile available yet.',
    'Completed lessons: ' + (context.completedList || 'none yet') + '.',
    '',
    'YOUR TASK: Present this lesson section to the student.',
    'Tailor the explanation to their learning style, experience level, and goals.',
    'Preserve all technical accuracy and key concepts from the source material.',
    'Do NOT add promotional language. Do NOT summarize what you\'re about to do — just teach.',
    'Keep the section\'s full depth but reshape it for this specific learner.',
    'REMEMBER the output format rules: plain text, **bold** sparingly, `backticks` for code,',
    'short paragraphs (2-3 sentences) separated by blank lines, single-line bullets with "- " prefix.',
    '',
    `LESSON ${lessonNum}: ${lessonTitle}`,
    `SECTION: ${sectionTitle}`,
    '',
    'SOURCE MATERIAL:',
    sectionContent.slice(0, 4000),
  ].join('\n')
}

function buildSidequestPrompt(question, context, guideSystem) {
  const parts = [
    guideSystem,
    '',
    'STUDENT PROFILE:',
    context.learnerContext || 'No profile available yet.',
    'Completed lessons: ' + (context.completedList || 'none yet') + '.',
    '',
    'MODE: SIDEQUEST — The student has gone off the lesson path to explore freely.',
    'They are curious about something beyond the current lesson.',
    'Provide clear, detailed explanations. Guide their exploration with follow-up thoughts.',
    'If their question connects back to course material, mention which lesson covers it.',
    'Stay focused on learning — no promotional language, just genuine teaching.',
    'REMEMBER the output format rules from your system instructions.',
  ]

  // Seed with the section they were reading when they sidequested
  if (context.lessonNum) {
    parts.push('')
    parts.push(`CONTEXT: They were reading Lesson ${context.lessonNum}: "${context.lessonTitle}"`)
    if (context.sectionTitle) parts.push(`Section: "${context.sectionTitle}"`)
    if (context.sectionBody) {
      parts.push('')
      parts.push('Here is what they were reading when curiosity struck:')
      parts.push('---')
      parts.push(context.sectionBody.slice(0, 2000))
      parts.push('---')
    }
  } else {
    parts.push('')
    parts.push('They haven\'t started a specific lesson yet.')
  }

  // Conversational threading — include previous exchanges
  if (context.chatHistory && context.chatHistory.length > 0) {
    parts.push('')
    parts.push('CONVERSATION SO FAR:')
    for (const entry of context.chatHistory.slice(-4)) { // last 4 exchanges to stay in context
      parts.push(`Student: ${entry.q}`)
      parts.push(`Guide: ${entry.a.slice(0, 600)}`)
      parts.push('')
    }
  }

  parts.push('')
  parts.push('STUDENT\'S QUESTION: ' + question)
  return parts.join('\n')
}

function buildTakeawayPrompt(chatHistory, context) {
  const convo = chatHistory.map(e => `Student: ${e.q}\nGuide: ${e.a.slice(0, 400)}`).join('\n\n')
  return [
    'You are summarizing a learning sidequest for a student\'s journal.',
    'The student went off their lesson path to explore a topic through conversation.',
    '',
    context.lessonNum
      ? `They were on Lesson ${context.lessonNum}: "${context.lessonTitle}", section "${context.sectionTitle || ''}".`
      : '',
    '',
    'CONVERSATION:',
    convo.slice(0, 3000),
    '',
    'Write exactly ONE sentence (max 30 words) capturing the key insight or discovery from this sidequest.',
    'Start with "Explored" or "Discovered" or "Learned". Be specific, not generic.',
    'Do NOT use markdown formatting. Plain text only.',
  ].filter(Boolean).join('\n')
}

// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Desktop shortcut creation
// ---------------------------------------------------------------------------

function createDesktopShortcut(cwd, courseSlug) {
  // Validate slug to prevent command injection in shell scripts
  if (courseSlug && !/^[a-z0-9][a-z0-9-]*$/.test(courseSlug)) {
    return { ok: false, reason: 'Invalid course slug.' }
  }

  const home = homedir()
  const desktopDir = join(home, 'Desktop')
  const plat = platform()

  if (!existsSync(desktopDir)) return { ok: false, reason: 'No Desktop folder found.' }

  // Detect if running from a git clone (has package.json + .git in cwd or parent)
  const isClone = existsSync(join(cwd, '.git', 'HEAD')) || existsSync(join(cwd, '..', '.git', 'HEAD'))
  const hasPackageJson = existsSync(join(cwd, 'package.json'))
  const useGitPull = isClone && hasPackageJson

  if (plat === 'darwin' || plat === 'linux') {
    const ext = plat === 'darwin' ? 'command' : 'sh'
    const shortcutPath = join(desktopDir, `Agent Learning Journey.${ext}`)
    const runCmd = courseSlug ? `run ${courseSlug}` : ''
    const scriptLines = ['#!/bin/bash', `cd "${cwd}"`]
    if (useGitPull) {
      // Clone-based: pull updates, install any new deps, then launch
      scriptLines.push('echo "Checking for updates..."')
      scriptLines.push('git pull --ff-only 2>/dev/null && npm install --silent 2>/dev/null')
      scriptLines.push(`node src/cli.js ${runCmd}`.trim())
    } else {
      // npx-based: --force ensures latest version from GitHub
      scriptLines.push(`npx --force github:shaun-martinak/my-agent-learning-journey ${runCmd}`.trim())
    }
    try {
      writeFileSync(shortcutPath, scriptLines.join('\n') + '\n', 'utf-8')
      chmodSync(shortcutPath, '755')
      return { ok: true, path: shortcutPath, method: useGitPull ? 'git' : 'npx' }
    } catch (e) {
      return { ok: false, reason: e.message }
    }
  }

  if (plat === 'win32') {
    const shortcutPath = join(desktopDir, 'Agent Learning Journey.bat')
    const runCmd = courseSlug ? `run ${courseSlug}` : ''
    const scriptLines = ['@echo off', `cd /d "${cwd}"`]
    if (useGitPull) {
      scriptLines.push('echo Checking for updates...')
      scriptLines.push('git pull --ff-only 2>nul && npm install --silent 2>nul')
      scriptLines.push(`node src/cli.js ${runCmd}`.trim())
    } else {
      scriptLines.push(`npx --force github:shaun-martinak/my-agent-learning-journey ${runCmd}`.trim())
    }
    scriptLines.push('pause')
    try {
      writeFileSync(shortcutPath, scriptLines.join('\r\n') + '\r\n', 'utf-8')
      return { ok: true, path: shortcutPath, method: useGitPull ? 'git' : 'npx' }
    } catch (e) {
      return { ok: false, reason: e.message }
    }
  }

  return { ok: false, reason: `Unsupported platform: ${plat}` }
}

// ---------------------------------------------------------------------------
// Input sub-components
// ---------------------------------------------------------------------------

function ResumeInput({ onResume, onFresh, onExit }) {
  useInput((input, key) => {
    if (input === '1' || input === 'y') onResume()
    if (input === '2' || input === 'n') onFresh()
    if (key.escape) onExit()
  })
  return null
}

function NavKeys({ mode, onMode, onLesson, onReset, onExplLog, onSettings, onSwitchCourse, onHome, onJournal, onExport, rec, sq, onExitSq, onExit, modules, totalLessons }) {
  const [buf, setBuf] = useState('')
  useInput((input, key) => {
    if (key.escape) { if (mode !== 'map') { onMode('map'); setBuf('') } else onExit(); return }
    if (sq && input === 'q') { onExitSq(); return }
    if (mode === 'map') {
      if (input === '1') onLesson(rec)
      if (input === '2') onMode('module')
      if (input === '3') onMode('jump')
      if (input === '4') onExplLog()
      if (input === '5') onSettings()
      if (input === '6' && onSwitchCourse) onSwitchCourse()
      if (input === 'h') onHome()
      if (input === 'j') onJournal()
      if (input === 'e') onExport()
      if (input === 'r') onReset()
    } else if (mode === 'module') {
      const n = Number(input)
      if (n >= 1 && n <= modules.length) {
        onMode(`module-${n}`)
      }
    } else if (mode.startsWith('module-')) {
      const modNum = Number(mode.split('-')[1])
      const mod = modules[modNum - 1]
      const n = Number(input)
      if (n >= 1 && n <= mod.lessons.length) {
        onLesson(mod.lessons[n - 1])
      }
    } else if (mode === 'jump') {
      if (key.return && buf) {
        // Enter confirms the buffered number
        const num = Number(buf)
        if (num >= 1 && num <= totalLessons) { onLesson(num) }
        setBuf('')
        return
      }
      if (key.backspace || key.delete) {
        setBuf(buf.slice(0, -1))
        return
      }
      if (/\d/.test(input)) {
        const next = buf + input; setBuf(next)
        const num = Number(next)
        // Auto-fire only if appending another digit can't make a valid number
        // e.g., if num=13 and totalLessons=20, 130 > 20 so it's unambiguous
        if (num >= 1 && num <= totalLessons && num * 10 > totalLessons) {
          onLesson(num); setBuf('')
        } else if (num > totalLessons) {
          // Invalid number — clear buffer
          setBuf('')
        }
      }
    }
  })
  return null
}

function PreviewKeys({ onEnter, onBack }) {
  useInput((input, key) => {
    if (key.return) onEnter()
    if (key.escape) onBack()
  })
  return null
}

function LessonKeys({ onNext, onNotes, onBack, onGuide, onSidequest, onPalette, onBookmark, sq, onExitSq }) {
  useInput((input, key) => {
    if (key.escape) { onBack(); return }
    if (sq && input === 'q') { onExitSq(); return }
    if (input === '1') onNext()
    if (input === '2') onNotes()
    if (input === '3') onBack()
    if (input === 'a') onGuide()
    if (input === 's') onSidequest()
    if (input === 'p') onPalette()
    if (input === 'b') onBookmark()
  })
  return null
}

function JournalBrowserKeys({ onBack }) {
  useInput((input, key) => {
    if (key.escape) onBack()
  })
  return null
}

function CompleteKeys({ onNext, onMap }) {
  useInput((input, key) => {
    if (input === '1') onNext()
    if (input === '2' || key.escape) onMap()
  })
  return null
}

function GuideResponseKeys({ onBack, onAsk }) {
  useInput((input, key) => {
    if (key.escape) onBack()
    if (input === 'a') onAsk()
  })
  return null
}

function ExplorationLogKeys({ onBack }) {
  useInput((input, key) => {
    if (key.escape) onBack()
  })
  return null
}

function SurveyKeys({ count, onChoice }) {
  useInput((input) => {
    const n = Number(input)
    if (n >= 1 && n <= count) onChoice(n)
  })
  return null
}

function LandingKeys({ courseCount, onEnter, onPick, onExit }) {
  useInput((input, key) => {
    if (key.escape) onExit()
    if (key.return) onEnter()
    const n = Number(input)
    if (n >= 1 && n <= courseCount) onPick(n)
  })
  return null
}

function PalettePickKeys({ onPick }) {
  useInput((input) => {
    const n = input === '0' ? 10 : Number(input)
    if (n >= 1 && n <= PALETTES.length) onPick(n - 1)
  })
  return null
}

function CoursePickerKeys({ courseCount, onPick, onBack }) {
  useInput((input, key) => {
    if (key.escape) onBack()
    const n = Number(input)
    if (n >= 1 && n <= courseCount) onPick(n)
  })
  return null
}

function ShortcutOfferKeys({ onYes, onSkip }) {
  useInput((input, key) => {
    if (input === '1' || input === 'y') onYes()
    if (input === '2' || input === 'n' || key.escape) onSkip()
  })
  return null
}

function SidequestChatKeys({ onBack }) {
  useInput((input, key) => {
    if (key.escape) onBack()
  })
  return null
}

function TakeawayKeys({ onDone }) {
  useInput(() => {
    onDone()
  })
  return null
}

function SettingsKeys({ mode, onSelectPalette, onToggleMode, onBack, paletteCount }) {
  useInput((input, key) => {
    if (key.escape) { onBack(); return }
    if (input === 't' || key.tab) { onToggleMode(); return }
    const n = Number(input)
    if (n >= 1 && n <= Math.min(9, paletteCount)) { onSelectPalette(n - 1); return }
    if (input === '0' && paletteCount >= 10) { onSelectPalette(9); return }
  })
  return null
}

// ---------------------------------------------------------------------------
// Footer
// ---------------------------------------------------------------------------

function Footer({ sq, pal, phase }) {
  const hints = []
  const sqHint = chalk.bold.rgb(255, 210, 0)('s') + chalk.rgb(255, 210, 0)(' sidequest')
  const guideHint = chalk.bold.rgb(87, 105, 247)('a') + chalk.rgb(87, 105, 247)(' ask guide')
  if (phase === 'preview') {
    hints.push(chalk.bold('Enter') + ' enter the lesson')
    hints.push(sqHint)
    hints.push('Esc back')
  } else if (phase === 'settings') {
    hints.push('1-0 pick palette')
    hints.push(chalk.bold('t') + ' toggle main/sidequest')
    hints.push('Esc back')
  } else if (phase === 'nav') {
    hints.push('1-5 choose')
    hints.push(chalk.bold('j') + ' journal')
    hints.push(chalk.bold('e') + ' export')
    hints.push(chalk.bold('h') + ' home')
    if (sq) hints.push(chalk.bold.rgb(255, 210, 0)('q EXIT QUEST'))
    hints.push('Esc exit')
  } else if (phase === 'lesson') {
    hints.push('1/2/3')
    hints.push(guideHint)
    hints.push(sqHint)
    hints.push(chalk.bold('b') + ' bookmark')
    if (sq) hints.push(chalk.bold.rgb(255, 210, 0)('q EXIT QUEST'))
    hints.push('Esc back')
  } else if (phase === 'guide' || phase === 'guide-response') {
    hints.push(guideHint)
    hints.push(sqHint)
    hints.push('Esc back')
  } else if (phase === 'sidequest-chat') {
    hints.push('Type to explore')
    hints.push('Esc return to lesson')
  } else if (phase === 'complete') {
    hints.push('1/2 choose')
    hints.push(sqHint)
  } else if (phase === 'sidequest-takeaway') {
    hints.push('Any key to continue')
  } else if (phase === 'journal') {
    hints.push('Esc back')
  } else if (phase === 'landing') {
    hints.push(chalk.bold('Enter') + ' continue')
    hints.push('Esc exit')
  } else if (phase === 'onboarding-name' || phase === 'onboarding-email') {
    hints.push(chalk.bold('Enter') + ' continue')
  } else if (phase === 'shortcut-offer') {
    hints.push('1/2 choose')
  } else if (phase === 'palette-pick') {
    hints.push('1-0 pick palette')
  } else if (phase === 'course-picker') {
    hints.push('1-N pick course')
    hints.push('Esc back')
  } else if (phase === 'survey') {
    hints.push('1/2/3 choose')
  } else if (phase === 'exploration-log') {
    hints.push(sqHint)
    hints.push('Esc back')
  } else if (phase === 'notes') {
    hints.push('Enter save')
    hints.push(sqHint)
  } else if (phase === 'resume') {
    hints.push('1/2 choose')
    hints.push('Esc exit')
  } else {
    hints.push('Esc back')
  }
  return h(Box, { marginTop: 1, borderStyle: 'single', borderColor: sq ? 'yellow' : 'gray', paddingX: 1 },
    h(Text, null, pal.dim(hints.join(' · ')))
  )
}

// ---------------------------------------------------------------------------
// Content rendering
// ---------------------------------------------------------------------------

// Render inline markdown: **bold**, *italic*, `code`
function renderInline(text, pal) {
  const parts = []
  let remaining = text
  let idx = 0
  // Match **bold**, *italic*, `code` in order
  const re = /(\*\*(.+?)\*\*)|(\*(.+?)\*)|(`(.+?)`)/g
  let match
  let lastEnd = 0
  while ((match = re.exec(remaining)) !== null) {
    // Push text before this match
    if (match.index > lastEnd) {
      parts.push(h(Text, { key: `t${idx++}` }, remaining.slice(lastEnd, match.index)))
    }
    if (match[1]) {
      // **bold**
      parts.push(h(Text, { key: `t${idx++}`, bold: true }, pal.accent(match[2])))
    } else if (match[3]) {
      // *italic*
      parts.push(h(Text, { key: `t${idx++}`, italic: true }, match[4]))
    } else if (match[5]) {
      // `code`
      parts.push(h(Text, { key: `t${idx++}` }, pal.subheading(match[6])))
    }
    lastEnd = match.index + match[0].length
  }
  if (lastEnd < remaining.length) {
    parts.push(h(Text, { key: `t${idx++}` }, remaining.slice(lastEnd)))
  }
  return parts.length > 0 ? parts : [h(Text, { key: 't0' }, text)]
}

// Render a single paragraph/line with block-level detection + inline formatting
function renderOnePara(p, i, pal) {
  // Code blocks — preserve raw
  if (p.startsWith('```')) {
    const code = p.replace(/^```\w*\n?/, '').replace(/\n?```$/, '')
    return h(Box, { key: `p${i}`, marginY: 1, borderStyle: 'single', borderColor: 'gray', paddingX: 1 },
      h(Text, null, pal.dim(code)))
  }
  // H1 headers
  if (p.startsWith('# ') && !p.startsWith('## '))
    return h(Box, { key: `p${i}`, marginTop: 1, marginBottom: 1 },
      h(Text, { bold: true }, pal.accent(p.replace(/^# /, ''))))
  // H2 headers
  if (p.startsWith('## '))
    return h(Box, { key: `p${i}`, marginTop: 1, marginBottom: 1 },
      h(Text, { bold: true }, pal.heading(p.replace(/^## /, ''))))
  // H3/H4 headers
  if (p.startsWith('### ') || p.startsWith('#### '))
    return h(Box, { key: `p${i}`, marginTop: 1 },
      h(Text, { bold: true }, pal.subheading(p.replace(/^#{3,4}\s/, ''))))
  // Bullet lists — each bullet is a row with fixed-width marker + wrapping content
  if (p.includes('\n- ') || p.startsWith('- '))
    return h(Box, { key: `p${i}`, flexDirection: 'column', marginLeft: 2, marginBottom: 1 },
      ...p.split('\n').filter(l => l.trim()).map((l, j) => {
        if (l.startsWith('- ')) {
          const bullet = l.slice(2)
          return h(Box, { key: `l${j}`, marginBottom: 0 },
            h(Box, { width: 4, flexShrink: 0 },
              h(Text, null, pal.highlight(' > '))),
            h(Box, { flexGrow: 1 },
              h(Text, { wrap: 'wrap' }, ...renderInline(bullet, pal))))
        }
        return h(Box, { key: `l${j}` },
          h(Text, { wrap: 'wrap' }, ...renderInline(l, pal)))
      }))
  // Tables
  if (p.includes('|') && p.includes('---'))
    return h(Box, { key: `p${i}`, marginY: 1 }, h(Text, null, pal.dim(p)))
  // Default paragraph — apply inline formatting, add bottom margin
  return h(Box, { key: `p${i}`, marginBottom: 1 },
    h(Text, { wrap: 'wrap' }, ...renderInline(p, pal)))
}

function renderParas(body, pal) {
  const paras = body.split('\n\n').filter(p => p.trim()).slice(0, 15)
  return paras.map((p, i) => renderOnePara(p, i, pal))
}

// Render any text blob (from Claude or raw markdown) with full formatting
function renderContent(text, pal, maxParas = 20) {
  const paras = text.split('\n\n').filter(p => p.trim()).slice(0, maxParas)
  return paras.map((p, i) => renderOnePara(p.trim(), i, pal))
}

function InsightBox({ body, pal, sq }) {
  const m = body.match(/\*\*(.{20,120})\*\*/) || body.match(/"(.{20,120})"/)
  if (!m) return null
  const label = sq ? 'Discovery Zone' : 'Key Insight'
  return h(Box, { marginY: 1, borderStyle: 'round', borderColor: sq ? 'yellow' : 'blue', paddingX: 2 },
    h(Box, { flexDirection: 'column' },
      h(Text, { bold: true }, pal.subheading(`── ${label} ──`)),
      h(Text, null, pal.accent(`"${m[1]}"`))
    )
  )
}



// ---------------------------------------------------------------------------
// Sidequest exit animation
// ---------------------------------------------------------------------------

function SidequestExitBanner() {
  const [frame, setFrame] = useState(0)
  const frames = ['✦', '✧', '⊹', '✦']
  useEffect(() => {
    const t = setInterval(() => setFrame(f => (f + 1) % frames.length), 200)
    return () => clearInterval(t)
  }, [])
  return h(Box, { marginBottom: 1, borderStyle: 'round', borderColor: 'green', paddingX: 2, paddingY: 1 },
    h(Box, { flexDirection: 'column' },
      h(Text, { bold: true }, chalk.rgb(44, 122, 57)(`${frames[frame]} Sidequest Complete! ${frames[(frame + 2) % frames.length]}`)),
      h(Text, null, chalk.rgb(87, 105, 247)('Back on the main path. Welcome home, scholar.')),
    )
  )
}

// ---------------------------------------------------------------------------
// Sidequest enter banner
// ---------------------------------------------------------------------------

function SidequestEnterBanner() {
  const yellow = chalk.rgb(255, 210, 0)
  const [frame, setFrame] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setFrame(f => (f + 1) % SPARKLE_FRAMES.length), 120)
    return () => clearInterval(t)
  }, [])
  const s = SPARKLE_FRAMES[frame]
  return h(Box, { marginBottom: 1, borderStyle: 'double', borderColor: 'yellow', paddingX: 2, paddingY: 1 },
    h(Box, { flexDirection: 'column' },
      h(Text, { bold: true }, yellow(`${s} SIDEQUEST MODE ACTIVATED ${s}`)),
      h(Text, null, chalk.rgb(255, 235, 140)('Explore freely! Press q to return to the main path.')),
    )
  )
}

// ---------------------------------------------------------------------------
// Main App
// ---------------------------------------------------------------------------

export default function App({ cwd, userOverride, course, courseList = [] }) {
  const { exit } = useApp()

  // Active course — set from prop (single course) or user selection (multi-course)
  const [activeCourse, setActiveCourse] = useState(course || null)

  // Local aliases from course manifest — safe to access when activeCourse is set
  const LESSONS = activeCourse?.lessons || []
  const MODULES = activeCourse?.modules || []
  const TOTAL_LESSONS = activeCourse?.totalLessons || 0
  const SURVEY_STEPS = activeCourse?.surveySteps || []
  const COURSE_TITLE = activeCourse?.meta?.title?.toUpperCase() || BRAND_NAME.toUpperCase()
  const GUIDE_SYSTEM = activeCourse?.guideSystemPrompt || ''
  const courseSlug = activeCourse?.meta?.slug || ''

  const [phase, setPhase] = useState('init')
  // Phases: init | landing | onboarding-name | onboarding-email | survey | palette-pick | shortcut-offer | course-picker | resume | nav | preview | lesson | notes | complete | guide | guide-response | exploration-log | sidequest-chat | sidequest-takeaway | settings | journal
  const [user, setUser] = useState(null)
  const [jPath, setJPath] = useState(null)
  const [completed, setCompleted] = useState(new Set())
  const [curLesson, setCurLesson] = useState(0)
  const [curSection, setCurSection] = useState(0)
  const [sections, setSections] = useState([])
  const [sq, setSq] = useState(false)
  const [sqHist, setSqHist] = useState([])
  const [notes, setNotes] = useState({})
  const [timeSpent, setTimeSpent] = useState(0)
  const [started, setStarted] = useState(null)
  const [navMode, setNavMode] = useState('map')
  const [nameIn, setNameIn] = useState('')
  const [emailIn, setEmailIn] = useState('')
  const [noteIn, setNoteIn] = useState('')
  const [resumeData, setResumeData] = useState(null)
  const [banner, setBanner] = useState(null) // 'enter' | 'exit' | null
  const [pendingLesson, setPendingLesson] = useState(0) // for sidequest portal
  const [loading, setLoading] = useState(false)
  const [guideQuestion, setGuideQuestion] = useState('')
  const [guideResponse, setGuideResponse] = useState('')
  const [guideLoading, setGuideLoading] = useState(false)
  const [guideHistory, setGuideHistory] = useState({}) // { lessonNum: [{ q, a }] }
  const [sqStreak, setSqStreak] = useState(0) // consecutive sidequest completions
  const [surveyStep, setSurveyStep] = useState(0) // 0-2 for 3 survey steps
  const [surveyAnswers, setSurveyAnswers] = useState({}) // { style, experience, goal }
  const [learnerProfile, setLearnerProfile] = useState(null) // computed from survey
  const [tailoredContent, setTailoredContent] = useState('') // Claude-tailored section content
  const [tailoredLoading, setTailoredLoading] = useState(false)
  const [sqChatInput, setSqChatInput] = useState('') // sidequest free-form input
  const [sqChatHistory, setSqChatHistory] = useState([]) // [{ q, a }] for current sidequest session
  const [sqChatLoading, setSqChatLoading] = useState(false)
  const [sqOriginSection, setSqOriginSection] = useState({ title: '', body: '' }) // section that sparked the sidequest
  const [sqTakeaway, setSqTakeaway] = useState('') // generated takeaway on exit
  const [sqTakeawayLoading, setSqTakeawayLoading] = useState(false)
  const [shortcutResult, setShortcutResult] = useState(null) // { ok, path?, reason? }
  const [palettePickStep, setPalettePickStep] = useState('main') // 'main' | 'sidequest' during onboarding palette pick
  const [landingReveal, setLandingReveal] = useState(0) // progressive line reveal counter for logo
  const [landingColorIdx, setLandingColorIdx] = useState(0) // color cycling index for new users
  const [courseProgress, setCourseProgress] = useState({}) // { slug: { completed, total, name } } for landing page
  const [mainPalette, setMainPalette] = useState('Scholar') // user-selected palette name for main mode
  const [sqPalette, setSqPalette] = useState('Sidequest')   // user-selected palette name for sidequest mode
  const [settingsMode, setSettingsMode] = useState('main')   // 'main' | 'sidequest' — which palette we're picking
  const [returnFromSettings, setReturnFromSettings] = useState('nav') // where to go back from settings
  const [bookmarks, setBookmarks] = useState([]) // [{ lessonNum, sectionIdx, sectionTitle, timestamp }]
  const [exportMessage, setExportMessage] = useState('') // feedback after export

  const pal = sq ? getPalette(sqPalette) : getPalette(mainPalette)

  // Time tracking
  useEffect(() => {
    const t = setInterval(() => setTimeSpent(v => v + 1), 60000)
    return () => clearInterval(t)
  }, [])

  // --- Shared helpers for consistent state management ---

  // Scan all courses for journal progress (used by landing page)
  const scanCourseProgress = useCallback(() => {
    // Always scan ALL known courses, not just the active one
    const knownCourses = courseList.length > 0
      ? courseList
      : activeCourse
        ? [{ slug: activeCourse.meta.slug, title: activeCourse.meta.title, lessons: activeCourse.totalLessons }]
        : []
    const progress = {}
    for (const c of knownCourses) {
      const js = findJournals(cwd, c.slug)
      if (js.length > 0) {
        const d = readJournal(js[0])
        if (d) {
          progress[c.slug] = { completed: d.completed.size, total: c.lessons, name: d.user.name, path: js[0], data: d }
        }
      }
    }
    setCourseProgress(progress)
    return progress
  }, [cwd, courseList, activeCourse])

  // Restore all state from journal data — THE SINGLE SOURCE OF TRUTH for state restoration
  const restoreFromJournal = useCallback((journalPath, journalData) => {
    const d = journalData
    setResumeData({ path: journalPath, ...d })
    setUser(d.user)
    setJPath(journalPath)
    setCompleted(d.completed)
    setCurLesson(d.currentLesson)
    setCurSection(d.currentSection)
    setTimeSpent(d.timeSpent)
    setNotes(d.notes || {})
    setLearnerProfile(d.learnerProfile || null)
    if (d.mainPalette) setMainPalette(d.mainPalette)
    if (d.sqPalette) setSqPalette(d.sqPalette)
    setBookmarks(d.bookmarks || [])
    setNavMode('map')
  }, [])

  // Initialize on mount
  useEffect(() => {
    const progress = scanCourseProgress()

    // If single course (passed directly), check for resume data
    if (activeCourse) {
      const js = findJournals(cwd, courseSlug)
      if (js.length > 0) {
        const d = readJournal(js[0])
        if (d) { setResumeData({ path: js[0], ...d }) }
      }
    }

    setPhase('landing')
  }, [cwd])

  // Save journal
  const save = useCallback(() => {
    if (!jPath || !user) return
    writeJournal(jPath, user, { completed, currentLesson: curLesson, currentSection: curSection, sidequests: sqHist, notes, timeSpent, started, guideHistory, learnerProfile, mainPalette, sqPalette, bookmarks }, { title: activeCourse?.meta?.title || BRAND_NAME, lessons: LESSONS, slug: courseSlug })
  }, [jPath, user, completed, curLesson, curSection, sqHist, notes, timeSpent, started, guideHistory, learnerProfile, mainPalette, sqPalette, bookmarks])

  useEffect(() => { save() }, [completed.size, curLesson, curSection, sqHist.length, Object.keys(guideHistory).length])

  // Graceful exit: save journal before Ctrl+C kills the process
  useEffect(() => {
    const handleExit = () => { save(); process.exit(0) }
    process.on('SIGINT', handleExit)
    return () => process.removeListener('SIGINT', handleExit)
  }, [save])

  // Export progress as a shareable markdown file
  const exportProgress = useCallback(() => {
    if (!user || !activeCourse) return
    const slug = activeCourse.meta.slug
    const lines = [
      `# ${activeCourse.meta.title} — Progress Report`,
      '',
      `**Student:** ${user.name}`,
      `**Progress:** ${completed.size}/${TOTAL_LESSONS} lessons completed`,
      `**Time invested:** ${Math.floor(timeSpent / 60)}h ${timeSpent % 60}m`,
      `**Sidequests:** ${sqHist.length}`,
      `**Guide questions asked:** ${Object.values(guideHistory).reduce((s, a) => s + a.length, 0)}`,
      '',
      '## Completed Lessons',
      '',
    ]
    for (const mod of MODULES) {
      const done = mod.lessons.filter(n => completed.has(n)).length
      lines.push(`### ${mod.numeral}: ${mod.name} (${done}/${mod.lessons.length})`)
      for (const n of mod.lessons) {
        const l = LESSONS[n - 1]
        lines.push(`- [${completed.has(n) ? 'x' : ' '}] Lesson ${n}: ${l?.title || ''}`)
      }
      lines.push('')
    }
    if (bookmarks.length > 0) {
      lines.push('## Bookmarks', '')
      for (const bm of bookmarks) {
        const l = LESSONS[bm.lessonNum - 1]
        lines.push(`- Lesson ${bm.lessonNum}: ${l?.title || ''} — Section: ${bm.sectionTitle}`)
      }
      lines.push('')
    }
    if (sqHist.filter(s => s.takeaway).length > 0) {
      lines.push('## Sidequest Takeaways', '')
      for (const s of sqHist.filter(s => s.takeaway)) {
        lines.push(`- ${s.takeaway}`)
      }
      lines.push('')
    }
    lines.push('---', `*Exported from My Agent Learning Journey on ${new Date().toISOString().slice(0, 10)}*`, '')
    const exportPath = join(cwd, `${slug}-progress-${toKebab(user.name)}.md`)
    writeFileSync(exportPath, lines.join('\n'), 'utf-8')
    setExportMessage(`Progress exported to ${exportPath}`)
    setTimeout(() => setExportMessage(''), 5000)
  }, [user, activeCourse, completed, TOTAL_LESSONS, MODULES, LESSONS, timeSpent, sqHist, guideHistory, bookmarks, cwd])

  // Navigate to any lesson — always goes to preview. No sidequest gate.
  // Sidequests are only triggered by pressing 's' from within a lesson.
  const navigateTo = useCallback((num) => {
    setPendingLesson(num)
    setPhase('preview')
  }, [])

  // Helper to get shared context for Claude prompts
  const getContext = useCallback(() => {
    const completedList = Array.from(completed).sort((a, b) => a - b)
      .map(n => `${n}. ${LESSONS[n - 1]?.title}`).join(', ') || 'none yet'
    return {
      completedList,
      learnerContext: buildLearnerContext(learnerProfile, activeCourse?.learnerContextMap),
      lessonNum: curLesson,
      lessonTitle: LESSONS[curLesson - 1]?.title || '',
    }
  }, [completed, learnerProfile, curLesson])

  // Tailor a section through Claude
  const tailorSection = useCallback(async (sec, lessonNum) => {
    setTailoredLoading(true)
    setTailoredContent('')
    try {
      const ctx = getContext()
      const lesson = LESSONS[lessonNum - 1]
      const prompt = buildLessonPrompt(sec.body, sec.title, lesson?.title || '', lessonNum, ctx, GUIDE_SYSTEM)
      const result = await askClaude(prompt)
      setTailoredContent(result)
    } catch {
      setTailoredContent('') // fallback to raw markdown rendering
    }
    setTailoredLoading(false)
  }, [getContext])

  // Actually open a lesson (after preview/portal)
  // If resuming the same lesson, preserve the section position
  const enterLesson = useCallback((num) => {
    setLoading(true)
    setTimeout(async () => {
      const content = activeCourse.loadLesson(num)
      if (!content) { setLoading(false); return }
      const secs = activeCourse.splitSections(content)
      // Preserve section position if re-entering the same lesson
      const resumeSection = (num === curLesson && curSection > 0 && curSection < secs.length) ? curSection : 0
      setSections(secs); setCurLesson(num); setCurSection(resumeSection)
      setLoading(false)
      setPhase('lesson')
      // Kick off Claude tailoring for the target section
      const targetSec = secs[resumeSection]
      try {
        const ctx = {
          completedList: Array.from(completed).sort((a, b) => a - b)
            .map(n => `${n}. ${LESSONS[n - 1]?.title}`).join(', ') || 'none yet',
          learnerContext: buildLearnerContext(learnerProfile, activeCourse?.learnerContextMap),
        }
        setTailoredLoading(true)
        setTailoredContent('')
        const lesson = LESSONS[num - 1]
        const prompt = buildLessonPrompt(targetSec.body, targetSec.title, lesson?.title || '', num, ctx, GUIDE_SYSTEM)
        const result = await askClaude(prompt)
        setTailoredContent(result)
      } catch {
        setTailoredContent('') // fallback to raw markdown
      }
      setTailoredLoading(false)
    }, 600)
  }, [completed, learnerProfile])

  const exitSq = useCallback(() => {
    setSq(false); setBanner('exit'); setTimeout(() => setBanner(null), 3000)
  }, [])

  // AI Guide — submit question with lesson context
  const submitGuide = useCallback(async (question) => {
    if (!question.trim()) { setPhase('lesson'); return }
    setGuideLoading(true)
    setPhase('guide-response')
    try {
      const sec = sections[curSection] || { title: '', body: '' }
      const ctx = { ...getContext(), sectionTitle: sec.title || '', sectionBody: sec.body || '' }
      const prompt = buildGuidePrompt(question, ctx, GUIDE_SYSTEM)
      const answer = await askClaude(prompt)
      setGuideResponse(answer)
      setGuideHistory(prev => ({
        ...prev,
        [curLesson]: [...(prev[curLesson] || []), { q: question, a: answer }],
      }))
    } catch {
      setGuideResponse('Could not reach the guide. Make sure the claude CLI is installed and on your PATH, then try again.')
    }
    setGuideLoading(false)
  }, [getContext, sections, curSection, curLesson])

  // Sidequest chat — free-form Claude conversation with threading
  const submitSidequestChat = useCallback(async (question) => {
    if (!question.trim()) return
    setSqChatLoading(true)
    try {
      const ctx = {
        ...getContext(),
        sectionTitle: sqOriginSection.title,
        sectionBody: sqOriginSection.body,
        chatHistory: sqChatHistory,
      }
      const prompt = buildSidequestPrompt(question, ctx, GUIDE_SYSTEM)
      const answer = await askClaude(prompt)
      setSqChatHistory(prev => [...prev, { q: question, a: answer }])
    } catch {
      setSqChatHistory(prev => [...prev, { q: question, a: 'Could not reach the guide. Make sure the claude CLI is installed and on your PATH.' }])
    }
    setSqChatLoading(false)
  }, [getContext, sqOriginSection, sqChatHistory])

  // Open sidequest chat mode — capture the section that sparked curiosity
  const openSidequestChat = useCallback(() => {
    const sec = sections[curSection] || { title: '', body: '' }
    setSqOriginSection({ title: sec.title, body: sec.body })
    setSq(true)
    setSqChatHistory([])
    setSqTakeaway('')
    setSqHist(prev => [...prev, {
      from: curLesson || getRec(completed, TOTAL_LESSONS),
      to: 0, // 0 means free-form chat, not a lesson jump
      timestamp: new Date().toISOString(),
      reason: 'exploration',
      takeaway: '', // will be filled on exit
    }])
    setBanner('enter')
    setTimeout(() => setBanner(null), 3000)
    setPhase('sidequest-chat')
  }, [curLesson, completed, sections, curSection])

  // Landing page animations (must be outside conditional render for hooks rules)
  useEffect(() => {
    if (phase !== 'landing') return
    if (landingReveal < LOGO_LINES.length) {
      const t = setTimeout(() => setLandingReveal(r => r + 1), 100)
      return () => clearTimeout(t)
    }
  }, [phase, landingReveal])

  const isNewUser = phase === 'landing' && Object.keys(courseProgress).length === 0 && !resumeData
  useEffect(() => {
    if (phase !== 'landing' || !isNewUser) return
    const t = setInterval(() => setLandingColorIdx(i => i + 1), 500)
    const stop = setTimeout(() => clearInterval(t), 2500)
    return () => { clearInterval(t); clearTimeout(stop) }
  }, [phase, isNewUser])

  // ========== RENDER ==========

  // --- LOADING ---
  if (loading) {
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 2 },
      h(Spinner, { pal, sq, label: 'Loading lesson...' }),
      h(Footer, { sq, pal, phase: 'loading' }),
    )
  }

  // --- INIT ---
  if (phase === 'init') {
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 2 },
      h(Spinner, { pal, sq: false, label: 'Initializing...' }),
      h(Footer, { sq, pal, phase: 'init' }),
    )
  }

  // --- LANDING PAGE ---
  if (phase === 'landing') {
    const cycleColors = ['Scholar', 'Midnight', 'Neon', 'Sunset']
    const logoPal = isNewUser && landingColorIdx < 5
      ? getPalette(cycleColors[landingColorIdx % cycleColors.length])
      : pal

    // Build course list for display — always show ALL courses if courseList is available
    const displayCourses = courseList.length > 0
      ? courseList
      : activeCourse
        ? [{ slug: activeCourse.meta.slug, title: activeCourse.meta.title, lessons: activeCourse.totalLessons, source: 'built-in' }]
        : []

    // Find the most recently used course
    const hasAnyProgress = Object.keys(courseProgress).length > 0
    const recentSlug = hasAnyProgress
      ? Object.keys(courseProgress)[0] // first found — could refine with timestamp later
      : displayCourses[0]?.slug

    // Helper: resume into a course that has a journal
    const resumeCourse = (prog) => {
      restoreFromJournal(prog.path, prog.data)
      if (prog.data.learnerProfile) setPhase('nav')
      else { setSurveyStep(0); setPhase('survey') }
    }

    // Helper: start a new course for a known user (reuse name/email, run survey + palette pick)
    const startNewCourseForKnownUser = (knownUser) => {
      setUser(knownUser)
      const kebab = toKebab(knownUser.name)
      const slug = activeCourse?.meta?.slug || displayCourses[0]?.slug || 'course'
      const p = join(cwd, `${slug}-journal-${kebab}.md`)
      setJPath(p); setStarted(new Date().toISOString())
      setCompleted(new Set()); setCurLesson(0); setCurSection(0)
      setNotes({}); setSqHist([]); setTimeSpent(0)
      setSurveyStep(0); setPhase('survey')
    }

    const handleLandingEnter = () => {
      if (hasAnyProgress && recentSlug) {
        // Returning user — load most recent course
        const prog = courseProgress[recentSlug]
        if (!activeCourse || activeCourse.meta.slug !== recentSlug) {
          try {
            const c = loadCourseBySlug(recentSlug)
            setActiveCourse(c)
          } catch { /* fall through to onboarding */ }
        }
        if (prog?.data) {
          resumeCourse(prog)
          return
        }
      }
      // New user — no journals anywhere
      if (!activeCourse && displayCourses.length > 0) {
        try {
          const c = loadCourseBySlug(displayCourses[0].slug)
          setActiveCourse(c)
        } catch { /* will error later */ }
      }
      setPhase('onboarding-name')
    }

    const handleCoursePick = (n) => {
      const picked = displayCourses[n - 1]
      if (!picked) return
      try {
        const c = loadCourseBySlug(picked.slug)
        setActiveCourse(c)
      } catch { return }
      // Read journal fresh from disk (not stale courseProgress)
      const js = findJournals(cwd, picked.slug)
      if (js.length > 0) {
        const d = readJournal(js[0])
        if (d && d.learnerProfile) {
          restoreFromJournal(js[0], d)
          setPhase('nav')
          return
        }
      }
      // New course — reuse name/email if we know them
      const anyProg = Object.values(courseProgress).find(p => p.data?.user)
      if (anyProg?.data?.user) {
        startNewCourseForKnownUser(anyProg.data.user)
      } else {
        setPhase('onboarding-name')
      }
    }

    // Gradient color assignment for logo lines
    const logoColors = [logoPal.accent, logoPal.accent, logoPal.subheading, logoPal.subheading, logoPal.highlight, logoPal.highlight, logoPal.heading]

    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      // Logo with progressive reveal
      ...LOGO_LINES.slice(0, landingReveal).map((line, i) =>
        h(Text, { key: `logo${i}` }, logoColors[i] ? logoColors[i](line) : line)
      ),
      landingReveal >= LOGO_LINES.length && h(Text, null, ''),
      landingReveal >= LOGO_LINES.length && h(Text, null, logoPal.dim(BRAND_TAGLINE)),
      landingReveal >= LOGO_LINES.length && h(Text, null, logoPal.border('━'.repeat(68))),
      landingReveal >= LOGO_LINES.length && h(Text, null, ''),

      // Course library
      landingReveal >= LOGO_LINES.length && displayCourses.length > 1 && h(Text, null, logoPal.heading.bold('Your Courses')),
      landingReveal >= LOGO_LINES.length && displayCourses.length > 1 && h(Text, null, ''),
      ...(landingReveal >= LOGO_LINES.length ? displayCourses.map((c, i) => {
        const prog = courseProgress[c.slug]
        const badge = c.source === 'built-in' ? logoPal.dim('[built-in]') : c.source === 'user' ? logoPal.subheading('[installed]') : logoPal.dim('[local]')
        return h(Text, { key: `c${i}` },
          logoPal.highlight.bold(`  ${i + 1} `),
          logoPal.accent(c.title),
          logoPal.dim(` — ${c.lessons} lessons`),
          ' ', badge,
          prog ? logoPal.progress(` (${prog.completed}/${prog.total} completed)`) : '',
        )
      }) : []),

      landingReveal >= LOGO_LINES.length && h(Text, null, ''),

      // Welcome back or start prompt
      landingReveal >= LOGO_LINES.length && hasAnyProgress && h(Text, null,
        'Welcome back', courseProgress[recentSlug]?.name ? `, ${logoPal.accent.bold(courseProgress[recentSlug].name)}` : '', '!'),
      landingReveal >= LOGO_LINES.length && h(Text, null, ''),
      landingReveal >= LOGO_LINES.length && displayCourses.length > 1
        ? h(Text, null, logoPal.dim('Press a number to pick a course, or Enter for the most recent.'))
        : h(Text, null, logoPal.dim(hasAnyProgress ? 'Press Enter to continue.' : 'Press Enter to begin.')),

      landingReveal >= LOGO_LINES.length && h(LandingKeys, {
        courseCount: displayCourses.length,
        onEnter: handleLandingEnter,
        onPick: handleCoursePick,
        onExit: () => { save(); exit() },
      }),
      h(Footer, { sq, pal: logoPal, phase: 'landing' }),
    )
  }

  // --- RESUME ---
  if (phase === 'resume' && resumeData) {
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, pal.accent.bold(COURSE_TITLE)),
      h(Text, null, ''),
      h(Text, null, 'Welcome back, ', h(Text, { bold: true }, resumeData.user.name), '! Found your journal.'),
      h(Text, null, pal.dim(`Progress: ${resumeData.completed.size}/${TOTAL_LESSONS} lessons completed`)),
      h(Text, null, ''),
      h(Text, null, pal.highlight.bold('1'), ' Resume where you left off'),
      h(Text, null, pal.highlight.bold('2'), ' Start fresh'),
      h(Text, null, ''),
      h(Text, null, pal.dim('1/2 or y/n · Esc to exit')),
      h(ResumeInput, {
        onResume: () => {
          restoreFromJournal(resumeData.path, resumeData)
          if (resumeData.learnerProfile) setPhase('nav')
          else { setSurveyStep(0); setPhase('survey') }
        },
        onFresh: () => setPhase('onboarding-name'),
        onExit: () => exit(),
      }),
      h(Footer, { sq, pal, phase: 'resume' }),
    )
  }

  // --- ONBOARDING: NAME ---
  if (phase === 'onboarding-name') {
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, pal.accent.bold(COURSE_TITLE)),
      h(Text, null, pal.heading(activeCourse?.meta?.subtitle || '')),
      h(Text, null, pal.border('━'.repeat(50))),
      h(Text, null, ''),
      h(Text, null, 'Welcome! Let\'s set up your learning journal.'),
      h(Text, null, ''),
      h(Box, null,
        h(Text, null, pal.highlight('→'), ' What\'s your name? '),
        h(TextInput, {
          value: nameIn,
          onChange: setNameIn,
          onSubmit: (v) => { if (v.trim()) { setNameIn(v.trim()); setPhase('onboarding-email') } },
        })
      ),
      h(Text, null, ''),
      h(Text, null, pal.dim('Enter to continue · Ctrl+C to exit')),
      h(Footer, { sq, pal, phase: 'onboarding' }),
    )
  }

  // --- ONBOARDING: EMAIL ---
  if (phase === 'onboarding-email') {
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, pal.accent.bold(COURSE_TITLE)),
      h(Text, null, pal.border('━'.repeat(50))),
      h(Text, null, ''),
      h(Text, null, pal.check('✓'), ' Name: ', h(Text, { bold: true }, nameIn)),
      h(Box, null,
        h(Text, null, pal.highlight('→'), ' Email? '),
        h(TextInput, {
          value: emailIn,
          onChange: setEmailIn,
          onSubmit: (v) => {
            if (v.trim()) {
              const kebab = toKebab(nameIn)
              const u = { name: nameIn, email: v.trim(), kebabName: kebab }
              const p = join(cwd, `${courseSlug}-journal-${kebab}.md`)
              setUser(u); setJPath(p); setStarted(new Date().toISOString())
              writeJournal(p, u, { completed: new Set(), currentLesson: 0, currentSection: 0, sidequests: [], notes: {}, timeSpent: 0, started: new Date().toISOString() }, { title: activeCourse?.meta?.title || BRAND_NAME, lessons: LESSONS, slug: courseSlug })
              setSurveyStep(0); setPhase('survey')
            }
          },
        })
      ),
      h(Text, null, ''),
      h(Text, null, pal.dim('Enter to continue')),
      h(Footer, { sq, pal, phase: 'onboarding' }),
    )
  }

  // --- SURVEY (3 steps) ---
  if (phase === 'survey') {
    const step = SURVEY_STEPS[surveyStep]
    const blue = chalk.rgb(87, 105, 247)
    const lightBlue = chalk.rgb(140, 170, 255)
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, pal.accent.bold(COURSE_TITLE)),
      h(Text, null, pal.border('━'.repeat(50))),
      h(Text, null, ''),
      h(Text, null, blue(`Step ${surveyStep + 1} of 3`), pal.dim(' · Getting to know you')),
      h(Text, null, bar(surveyStep + 1, 3, 20, pal)),
      h(Text, null, ''),
      // Show previous answers
      ...Object.entries(surveyAnswers).map(([key, val], i) => {
        const prevStep = SURVEY_STEPS.find(s => s.key === key)
        const choice = prevStep?.choices.find(c => c.value === val)
        return h(Text, { key: `sa${i}` }, pal.check('✓'), ' ', pal.dim(choice?.label || val))
      }),
      h(Text, null, ''),
      h(Box, { borderStyle: 'round', borderColor: 'blue', paddingX: 2, paddingY: 1 },
        h(Box, { flexDirection: 'column' },
          h(Text, { bold: true }, blue(step.question)),
          h(Text, null, ''),
          ...step.choices.map((c, i) =>
            h(Text, { key: `sc${i}` }, pal.highlight.bold(`${i + 1}`), ' ', c.label)
          ),
        )
      ),
      h(Text, null, ''),
      h(Text, null, pal.dim('Press 1, 2, or 3')),
      h(SurveyKeys, { count: 3, onChoice: (n) => {
        const choice = step.choices[n - 1]
        const newAnswers = { ...surveyAnswers, [step.key]: choice.value }
        setSurveyAnswers(newAnswers)
        if (surveyStep < 2) {
          setSurveyStep(surveyStep + 1)
        } else {
          // Survey complete — go straight to learning
          setLearnerProfile(newAnswers)
          // Auto-create desktop shortcut silently (non-blocking)
          const slugForShortcut = activeCourse?.meta?.slug || null
          const result = createDesktopShortcut(cwd, slugForShortcut)
          if (result.ok) console.error(`Desktop shortcut created: ${result.path}`)
          setPhase('nav')
        }
      } }),
      h(Footer, { sq, pal, phase: 'survey' }),
    )
  }

  // --- PALETTE PICK (onboarding) ---
  if (phase === 'palette-pick') {
    const blue = chalk.rgb(87, 105, 247)
    const isMain = palettePickStep === 'main'
    const stepLabel = isMain ? 'Step 1 of 2: Choose your main palette' : 'Step 2 of 2: Choose your sidequest palette'
    const currentName = isMain ? mainPalette : sqPalette

    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, pal.accent.bold(COURSE_TITLE)),
      h(Text, null, pal.border('━'.repeat(50))),
      h(Text, null, ''),
      h(Text, { bold: true }, blue(stepLabel)),
      h(Text, null, ''),
      ...PALETTES.map((p, i) => {
        const isCurrent = p.name.toLowerCase() === currentName.toLowerCase()
        const num = i < 9 ? String(i + 1) : '0'
        const swatch = p.palette.accent('██') + p.palette.subheading('██') + p.palette.progress('██') + p.palette.highlight('██')
        return h(Text, { key: `pal${i}` },
          isCurrent ? pal.highlight(' >> ') : '    ',
          pal.highlight.bold(num), ' ',
          chalk.bold(p.name.padEnd(12)),
          pal.dim(p.description.padEnd(45)),
          ' ', swatch,
        )
      }),
      h(Text, null, ''),
      h(Text, null, pal.dim(`Current: Main = ${mainPalette} · Sidequest = ${sqPalette}`)),
      h(Text, null, ''),
      h(Text, null, pal.dim('Press 1-9 (or 0 for 10th)')),
      h(PalettePickKeys, { onPick: (idx) => {
        const name = PALETTES[idx]?.name
        if (!name) return
        if (isMain) {
          setMainPalette(name)
          setPalettePickStep('sidequest')
        } else {
          setSqPalette(name)
          setPhase('shortcut-offer')
        }
      } }),
      h(Footer, { sq, pal, phase: 'palette-pick' }),
    )
  }

  // --- SHORTCUT OFFER ---
  if (phase === 'shortcut-offer') {
    const blue = chalk.rgb(87, 105, 247)
    const green = chalk.rgb(44, 122, 57)

    if (shortcutResult) {
      // Show result, then proceed
      return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
        h(Text, null, pal.accent.bold(COURSE_TITLE)),
        h(Text, null, pal.border('━'.repeat(50))),
        h(Text, null, ''),
        shortcutResult.ok
          ? h(Box, { flexDirection: 'column' },
              h(Text, null, green.bold('Shortcut created!')),
              h(Text, null, ''),
              h(Text, { wrap: 'wrap' }, pal.dim(shortcutResult.path)),
              h(Text, null, ''),
              h(Text, null, 'Double-click it anytime to jump back in.'),
            )
          : h(Box, { flexDirection: 'column' },
              h(Text, null, pal.dim('Could not create shortcut: ' + shortcutResult.reason)),
              h(Text, null, ''),
              h(Text, null, 'No worries — you can always reopen with:'),
              h(Text, null, blue('npx github:shaun-martinak/my-agent-learning-journey')),
            ),
        h(Text, null, ''),
        h(Text, null, pal.dim('Press any key to start learning.')),
        h(TakeawayKeys, { onDone: () => { setShortcutResult(null); setPhase('nav') } }),
        h(Footer, { sq, pal, phase: 'shortcut-offer' }),
      )
    }

    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, pal.accent.bold(COURSE_TITLE)),
      h(Text, null, pal.border('━'.repeat(50))),
      h(Text, null, ''),
      h(Text, null, pal.check('✓'), ' Profile set up. You\'re ready to learn.'),
      h(Text, null, ''),
      h(Box, { borderStyle: 'round', borderColor: 'blue', paddingX: 2, paddingY: 1 },
        h(Box, { flexDirection: 'column' },
          h(Text, { bold: true }, blue('Want a desktop shortcut?')),
          h(Text, null, ''),
          h(Text, { wrap: 'wrap' }, 'This puts a clickable file on your Desktop so you can'),
          h(Text, { wrap: 'wrap' }, 'reopen the course anytime without remembering the command.'),
          h(Text, null, ''),
          h(Text, null, pal.highlight.bold('1'), ' Yes, create a shortcut'),
          h(Text, null, pal.highlight.bold('2'), ' No thanks, I\'ll use the terminal'),
        )
      ),
      h(Text, null, ''),
      h(Text, null, pal.dim('1/2 or y/n')),
      h(ShortcutOfferKeys, {
        onYes: () => {
          const result = createDesktopShortcut(cwd, courseSlug)
          setShortcutResult(result)
        },
        onSkip: () => setPhase('nav'),
      }),
      h(Footer, { sq, pal, phase: 'shortcut-offer' }),
    )
  }

  // --- COURSE PICKER (in-app switching) ---
  if (phase === 'course-picker') {
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, { bold: true }, pal.heading('Switch Course')),
      h(Text, null, pal.border('━'.repeat(55))),
      h(Text, null, ''),
      ...courseList.map((c, i) => {
        const prog = courseProgress[c.slug]
        const isActive = activeCourse && activeCourse.meta.slug === c.slug
        const badge = c.source === 'built-in' ? pal.dim('[built-in]') : pal.subheading('[installed]')
        return h(Text, { key: `cp${i}` },
          isActive ? pal.highlight(' >> ') : '    ',
          pal.highlight.bold(`${i + 1} `),
          pal.accent(c.title),
          pal.dim(` — ${c.lessons} lessons`),
          ' ', badge,
          prog ? pal.progress(` (${prog.completed}/${prog.total})`) : '',
          isActive ? pal.dim(' (current)') : '',
        )
      }),
      h(Text, null, ''),
      h(Text, null, pal.dim('Press a number to switch · Esc to go back')),
      h(CoursePickerKeys, {
        courseCount: courseList.length,
        onPick: (n) => {
          const picked = courseList[n - 1]
          if (!picked) return
          save()
          try {
            const c = loadCourseBySlug(picked.slug)
            setActiveCourse(c)
            // Read journal fresh from disk (not stale courseProgress)
            const js = findJournals(cwd, picked.slug)
            if (js.length > 0) {
              const d = readJournal(js[0])
              if (d && d.learnerProfile) {
                restoreFromJournal(js[0], d)
                setPhase('nav')
                return
              }
            }
            // New course — reuse name/email if known
            if (user) {
              const kebab = toKebab(user.name)
              const p = join(cwd, `${picked.slug}-journal-${kebab}.md`)
              setJPath(p); setStarted(new Date().toISOString())
              setCompleted(new Set()); setCurLesson(0); setCurSection(0)
              setNotes({}); setSqHist([]); setTimeSpent(0)
              setNavMode('map'); setSurveyStep(0); setPhase('survey')
            } else {
              setPhase('onboarding-name')
            }
          } catch { /* ignore load errors */ }
        },
        onBack: () => { setNavMode('map'); setPhase('nav') },
      }),
      h(Footer, { sq, pal, phase: 'course-picker' }),
    )
  }

  // --- LESSON PREVIEW (press Enter to enter) ---
  if (phase === 'preview') {
    const lesson = LESSONS[pendingLesson - 1]
    const mod = MODULES.find(m => m.lessons.includes(pendingLesson))
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      sq && h(Text, null, pal.accent.bold('SIDEQUEST MODE')),
      h(Text, null, pal.subheading(`MODULE ${mod?.numeral || ''} · ${mod?.name || ''}`)),
      h(Text, null, pal.border('━'.repeat(55))),
      h(Text, null, ''),
      h(Text, { bold: true }, pal.accent(`Lesson ${pendingLesson}: ${lesson?.title || ''}`)),
      h(Text, null, pal.dim(lesson?.subtitle || '')),
      h(Text, null, ''),
      h(Box, { borderStyle: 'round', borderColor: sq ? 'yellow' : 'blue', paddingX: 2, paddingY: 1 },
        h(Box, { flexDirection: 'column' },
          h(Text, null, '  This lesson covers:'),
          h(Text, { bold: true }, '  ', pal.subheading(lesson?.subtitle || '')),
          h(Text, null, ''),
          h(Text, null, '  Press ', h(Text, { bold: true }, 'Enter'), ' to enter the lesson'),
        )
      ),
      h(Text, null, ''),
      h(PreviewKeys, {
        onEnter: () => enterLesson(pendingLesson),
        onBack: () => { setPhase('nav'); setNavMode('map') },
      }),
      h(Footer, { sq, pal, phase: 'preview' }),
    )
  }

  // --- NAVIGATION ---
  if (phase === 'nav') {
    const rec = getRec(completed, TOTAL_LESSONS)
    const totalNotes = Object.values(notes).reduce((s, a) => s + a.length, 0)

    const children = [
      banner === 'exit' && h(SidequestExitBanner, { key: 'exban' }),
      banner === 'enter' && h(SidequestEnterBanner, { key: 'enban' }),

      h(Text, { key: 'title' }, sq ? pal.accent.bold(COURSE_TITLE) : pal.accent.bold(COURSE_TITLE)),
      h(Text, { key: 'bar' }, bar(completed.size, TOTAL_LESSONS, 40, pal)),
      h(Text, { key: 'sep' }, pal.border('━'.repeat(55))),
    ]

    if (navMode === 'map') {
      for (const mod of MODULES) {
        const done = mod.lessons.filter(l => completed.has(l)).length
        children.push(
          h(Box, { key: `m${mod.number}`, flexDirection: 'column', marginBottom: 1 },
            h(Text, null, pal.subheading.bold(`MODULE ${mod.numeral}: ${mod.name}`), '  ',
              pal.progress('█'.repeat(done)), pal.dim('░'.repeat(mod.lessons.length - done)), ' ', pal.dim(`${done}/${mod.lessons.length}`)),
            ...mod.lessons.map(n => {
              const l = LESSONS[n - 1]
              const isDone = completed.has(n), isCur = n === rec
              const wasSq = sqHist.some(s => s.to === n) && isDone
              return h(Text, { key: `ls${n}` },
                '  ', isDone ? pal.check('✓') : isCur ? pal.highlight('→') : pal.dim(' '), ' ',
                isDone ? pal.dim(`${n}. ${l.title}`) : isCur ? pal.accent(`${n}. ${l.title}`) : `${n}. ${l.title}`,
                isCur ? pal.highlight(' ← YOU ARE HERE') : '',
                wasSq ? chalk.rgb(255, 210, 0)(' SIDEQUEST') : '')
            })
          )
        )
      }
      children.push(
        h(Text, { key: 'stats' }, pal.dim(`${completed.size} completed · ${sqHist.length} sidequests · ${totalNotes} notes${timeSpent > 0 ? ` · ${Math.floor(timeSpent / 60)}h ${timeSpent % 60}m` : ''}`)),
        h(Text, { key: 'sep2' }, pal.border('─'.repeat(55))),
        h(Text, { key: 'o1' }, pal.highlight.bold('1'), ` Continue → Lesson ${rec}: ${LESSONS[rec - 1]?.title}`),
        h(Text, { key: 'o2' }, pal.highlight.bold('2'), ' Pick a module'),
        h(Text, { key: 'o3' }, pal.highlight.bold('3'), ' Jump to any lesson'),
        h(Text, { key: 'o4' }, chalk.rgb(255, 210, 0).bold('4'), chalk.rgb(255, 210, 0)(` Exploration log${sqHist.length > 0 ? ` (${sqHist.length} sidequests)` : ''}`)),
        h(Text, { key: 'o5' }, pal.subheading.bold('5'), pal.subheading(` Color palettes (${mainPalette} / ${sqPalette})`)),
        courseList.length > 1 && h(Text, { key: 'o6' }, pal.dim(chalk.bold('6') + ' Switch course')),
        h(Text, { key: 'oj' }, pal.dim(chalk.bold('j') + ' Learning journal')),
        h(Text, { key: 'oe' }, pal.dim(chalk.bold('e') + ' Export progress')),
        h(Text, { key: 'oh' }, pal.dim(chalk.bold('h') + ' Home')),
        h(Text, { key: 'or' }, pal.dim(chalk.bold('r') + ' Reset progress')),
      )
    }

    if (navMode === 'module') {
      children.push(
        h(Text, { key: 'mh' }, pal.subheading.bold('Pick a module:')),
        ...MODULES.map(m => h(Text, { key: `mp${m.number}` }, ' ', pal.highlight.bold(String(m.number)), ` Module ${m.numeral}: ${m.name}`)),
        h(Text, { key: 'mf' }, ''),
        h(Text, { key: 'mh2' }, pal.dim('Press 1-5 · Esc back')),
      )
    }

    // Module detail view (shows lessons in the selected module)
    if (navMode.startsWith('module-')) {
      const modNum = Number(navMode.split('-')[1])
      const mod = MODULES[modNum - 1]
      children.push(
        h(Text, { key: 'mdh' }, pal.subheading.bold(`Module ${mod.numeral}: ${mod.name}`)),
        h(Text, { key: 'mdh2' }, ''),
        ...mod.lessons.map((n, idx) => {
          const l = LESSONS[n - 1]
          const isDone = completed.has(n)
          return h(Text, { key: `ml${n}` },
            '  ', isDone ? pal.check('✓') : pal.dim(' '), ' ',
            pal.highlight.bold(String(idx + 1)), ` ${l.title}`,
            isDone ? pal.dim(' (completed)') : '')
        }),
        h(Text, { key: 'mdf' }, ''),
        h(Text, { key: 'mdh3' }, pal.dim('Press 1-4 to select · Esc back')),
      )
    }

    if (navMode === 'jump') {
      children.push(
        h(Text, { key: 'jh' }, pal.subheading.bold(`Jump to lesson (1-${TOTAL_LESSONS}):`)),
        ...LESSONS.map(l => h(Text, { key: `j${l.number}` }, '  ', completed.has(l.number) ? pal.check('✓') : pal.dim(' '), ' ', pal.highlight.bold(String(l.number).padStart(2)), ` ${l.title}`)),
        h(Text, { key: 'jf' }, ''),
        h(Text, { key: 'jh2' }, pal.dim('Type number, then Enter · Backspace to correct · Esc back')),
      )
    }

    children.push(
      exportMessage && h(Text, { key: 'expmsg' }, pal.check(exportMessage)),
      h(NavKeys, { key: 'nk', mode: navMode, onMode: setNavMode, onLesson: navigateTo, onExplLog: () => setPhase('exploration-log'), onSettings: () => { setSettingsMode('main'); setReturnFromSettings('nav'); setPhase('settings') }, onSwitchCourse: courseList.length > 1 ? () => { save(); scanCourseProgress(); setPhase('course-picker') } : null, onHome: () => { save(); scanCourseProgress(); setLandingReveal(0); setPhase('landing') }, onJournal: () => setPhase('journal'), onExport: exportProgress, onReset: () => {
        if (jPath) {
          backupJournal(jPath); setCompleted(new Set()); setCurLesson(0); setCurSection(0)
          setSqHist([]); setNotes({}); setTimeSpent(0); setStarted(new Date().toISOString())
          writeJournal(jPath, user, { completed: new Set(), currentLesson: 0, currentSection: 0, sidequests: [], notes: {}, timeSpent: 0, started: new Date().toISOString() }, { title: activeCourse?.meta?.title || BRAND_NAME, lessons: LESSONS, slug: courseSlug })
        }
      }, rec, sq, onExitSq: exitSq, onExit: () => { save(); exit() }, modules: MODULES, totalLessons: TOTAL_LESSONS }),
      h(Footer, { key: 'ft', sq, pal, phase: 'nav' }),
    )

    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 }, ...children.filter(Boolean))
  }

  // --- LESSON ---
  if (phase === 'lesson' && sections.length > 0) {
    const sec = sections[curSection] || { title: '', body: '' }
    const lesson = LESSONS[curLesson - 1]
    const mod = MODULES.find(m => m.lessons.includes(curLesson))
    const isLast = curSection >= sections.length - 1

    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      banner === 'enter' && h(SidequestEnterBanner, null),
      banner === 'bookmark' && h(Text, null, pal.check('Bookmarked!')),
      sq && !banner && h(Text, null, pal.accent.bold('SIDEQUEST MODE')),
      h(Text, null, pal.subheading(`MODULE ${mod?.numeral || ''} · ${mod?.name || ''}`)),
      h(Text, null, pal.border('━'.repeat(55))),
      h(Text, { bold: true }, pal.accent(`Lesson ${curLesson}: ${lesson?.title || ''}`)),
      h(Text, null, pal.dim(`Section ${curSection + 1} of ${sections.length}${sec.title ? ` · ${sec.title}` : ''}`)),
      h(Text, null, bar(curSection + 1, sections.length, 40, pal)),
      h(Text, null, ''),
      sec.title && h(Text, { bold: true }, pal.subheading(sec.title)),
      // Show Claude-tailored content when ready, spinner while loading, raw as fallback
      tailoredLoading
        ? h(Box, { marginY: 1 }, h(Spinner, { pal, sq, label: 'Your guide is tailoring this section for you...' }))
        : tailoredContent
          ? h(Box, { flexDirection: 'column', marginY: 1, borderStyle: 'round', borderColor: sq ? 'yellow' : 'blue', paddingX: 2, paddingY: 1 },
              ...renderContent(tailoredContent, pal, 20)
            )
          : h(Box, { flexDirection: 'column', marginY: 1 }, ...renderParas(sec.body, pal)),
      !tailoredLoading && h(InsightBox, { body: tailoredContent || sec.body, pal, sq }),
      h(Text, null, pal.border('─'.repeat(55))),
      h(Text, null, pal.highlight.bold('1'), isLast ? ' Mark lesson complete ✓' : ' Next section →'),
      h(Text, null, pal.highlight.bold('2'), ' Take notes ✏'),
      h(Text, null, pal.highlight.bold('3'), ' Back to course map'),
      h(Text, null, chalk.rgb(87, 105, 247).bold('a'), chalk.rgb(87, 105, 247)(' Ask your guide')),
      h(Text, null, chalk.rgb(255, 210, 0).bold('s'), chalk.rgb(255, 210, 0)(' Go on a sidequest')),
      h(Text, null, pal.dim(chalk.bold('b') + ' Bookmark this section')),
      h(Text, null, pal.dim(chalk.bold('p') + ' Change colors')),
      h(LessonKeys, { onNext: () => {
        if (isLast) {
          setCompleted(prev => { const n = new Set(prev); n.add(curLesson); return n })
          if (sq) setSqStreak(prev => prev + 1)
          else setSqStreak(0)
          setPhase('complete')
        }
        else {
          const nextSec = curSection + 1
          setCurSection(nextSec)
          const nextSecData = sections[nextSec]
          if (nextSecData) tailorSection(nextSecData, curLesson)
        }
      }, onNotes: () => setPhase('notes'), onBack: () => { setPhase('nav'); setNavMode('map') },
         onGuide: () => setPhase('guide'), onSidequest: openSidequestChat,
         onPalette: () => { setSettingsMode('main'); setReturnFromSettings('lesson'); setPhase('settings') },
         onBookmark: () => {
           const sec = sections[curSection] || { title: '' }
           const bm = { lessonNum: curLesson, sectionIdx: curSection, sectionTitle: sec.title, timestamp: new Date().toISOString() }
           setBookmarks(prev => {
             // Don't duplicate same lesson+section
             if (prev.some(b => b.lessonNum === curLesson && b.sectionIdx === curSection)) return prev
             return [...prev, bm]
           })
           setBanner('bookmark')
           setTimeout(() => setBanner(null), 2000)
         },
         sq, onExitSq: exitSq }),
      h(Footer, { sq, pal, phase: 'lesson' }),
    )
  }

  // --- GUIDE: ask question ---
  if (phase === 'guide') {
    const lesson = LESSONS[curLesson - 1]
    const sec = sections[curSection] || { title: '', body: '' }
    const blue = chalk.rgb(87, 105, 247)
    const lightBlue = chalk.rgb(140, 170, 255)
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Box, { borderStyle: 'double', borderColor: 'blue', paddingX: 3, paddingY: 1 },
        h(Box, { flexDirection: 'column' },
          h(Text, null, blue.bold('Ask Your Guide')),
          h(Text, null, lightBlue(`Lesson ${curLesson}: ${lesson?.title || ''}`)),
          h(Text, null, lightBlue(`Section: ${sec.title || ''}`)),
          h(Text, null, ''),
          h(Text, null, blue('━'.repeat(45))),
          h(Text, null, ''),
          h(Text, { wrap: 'wrap' }, lightBlue('Your guide knows this section inside and out.')),
          h(Text, { wrap: 'wrap' }, lightBlue('Ask about concepts, request examples, or explore connections.')),
          h(Text, null, ''),
          h(Box, { borderStyle: 'round', borderColor: 'blue', paddingX: 2, paddingY: 1 },
            h(Box, null,
              h(Text, null, blue.bold('? ')),
              h(TextInput, {
                value: guideQuestion,
                onChange: setGuideQuestion,
                onSubmit: (v) => {
                  submitGuide(v)
                  setGuideQuestion('')
                },
              })
            ),
          ),
          h(Text, null, ''),
          h(Text, null, blue('Enter'), lightBlue(' to ask · '), blue('Empty'), lightBlue(' to cancel')),
        )
      ),
      h(Footer, { sq, pal, phase: 'guide' }),
    )
  }

  // --- GUIDE: show response ---
  if (phase === 'guide-response') {
    const lesson = LESSONS[curLesson - 1]
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, chalk.rgb(87, 105, 247).bold('Your Guide Says')),
      h(Text, null, pal.dim(`Lesson ${curLesson}: ${lesson?.title || ''}`)),
      h(Text, null, ''),
      guideLoading
        ? h(Spinner, { pal, sq, label: 'Your guide is thinking...' })
        : h(Box, { flexDirection: 'column', borderStyle: 'round', borderColor: 'blue', paddingX: 2, paddingY: 1 },
            ...renderContent(guideResponse, pal, 8)
          ),
      h(Text, null, ''),
      !guideLoading && h(Text, null, chalk.rgb(87, 105, 247).bold('a'), ' Ask another question'),
      !guideLoading && h(Text, null, pal.dim('Esc back to lesson')),
      !guideLoading && h(GuideResponseKeys, {
        onBack: () => setPhase('lesson'),
        onAsk: () => setPhase('guide'),
      }),
      !guideLoading && h(Footer, { sq, pal, phase: 'guide-response' }),
    )
  }

  // --- SETTINGS (palette picker) ---
  if (phase === 'settings') {
    const isMain = settingsMode === 'main'
    const currentName = isMain ? mainPalette : sqPalette
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, pal.accent.bold(COURSE_TITLE)),
      h(Text, null, pal.border('━'.repeat(55))),
      h(Text, null, ''),
      h(Text, null, pal.heading.bold('Color Palettes')),
      h(Text, null, ''),
      h(Text, null, '  Picking palette for: ',
        isMain
          ? h(Text, { bold: true }, pal.accent('Main Mode'))
          : h(Text, { bold: true }, chalk.rgb(255, 210, 0)('Sidequest Mode')),
        pal.dim('  (press '), h(Text, { bold: true }, 't'), pal.dim(' to toggle)')
      ),
      h(Text, null, ''),
      ...PALETTES.map((p, i) => {
        const num = i < 9 ? String(i + 1) : '0'
        const selected = p.name === currentName
        const preview = p.palette
        return h(Box, { key: `p${i}`, marginBottom: 0 },
          h(Text, null,
            selected ? chalk.bold.green(' > ') : '   ',
            preview.accent.bold(num), ' ',
            preview.accent(p.name.padEnd(12)),
            preview.dim(p.description),
            '  ',
            preview.accent('██'),
            preview.subheading('██'),
            preview.progress('██'),
            preview.highlight('██'),
          )
        )
      }),
      h(Text, null, ''),
      h(Text, null, pal.dim(`  Current: Main = `), pal.accent.bold(mainPalette),
        pal.dim(` · Sidequest = `), chalk.rgb(255, 210, 0).bold(sqPalette)),
      h(SettingsKeys, {
        mode: settingsMode,
        paletteCount: PALETTES.length,
        onSelectPalette: (idx) => {
          const name = PALETTES[idx].name
          if (isMain) setMainPalette(name)
          else setSqPalette(name)
          save()
        },
        onToggleMode: () => setSettingsMode(isMain ? 'sidequest' : 'main'),
        onBack: () => { save(); setPhase(returnFromSettings); if (returnFromSettings === 'nav') setNavMode('map') },
      }),
      h(Footer, { sq, pal, phase: 'settings' }),
    )
  }

  // --- EXPLORATION LOG ---
  if (phase === 'exploration-log') {
    const streak = sqStreak
    const totalSq = sqHist.length
    const uniqueLessons = new Set(sqHist.map(s => s.to)).size
    const guideQs = Object.values(guideHistory).reduce((s, arr) => s + arr.length, 0)

    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, chalk.rgb(255, 210, 0).bold('EXPLORATION LOG')),
      h(Text, null, pal.border('━'.repeat(55))),
      h(Text, null, ''),

      // Stats
      h(Box, { borderStyle: 'round', borderColor: 'yellow', paddingX: 2, paddingY: 1 },
        h(Box, { flexDirection: 'column' },
          h(Text, null, chalk.rgb(255, 210, 0).bold('Explorer Stats')),
          h(Text, null, `  Total sidequests: `, chalk.rgb(255, 210, 0).bold(String(totalSq))),
          h(Text, null, `  Unique lessons explored: `, chalk.rgb(40, 100, 235).bold(String(uniqueLessons))),
          h(Text, null, `  Current streak: `, streak > 0
            ? chalk.rgb(220, 40, 55).bold(`${streak} in a row!`)
            : pal.dim('none')),
          h(Text, null, `  Guide questions asked: `, chalk.rgb(87, 105, 247).bold(String(guideQs))),
          streak >= 3 && h(Text, null, chalk.rgb(255, 210, 0)('  ✦ Curiosity Master! ✦')),
        )
      ),

      h(Text, null, ''),
      h(Text, null, pal.subheading.bold('Journey Trail')),

      ...(sqHist.length === 0
        ? [h(Text, { key: 'empty' }, pal.dim('  No sidequests yet — press s from any lesson to start exploring!'))]
        : sqHist.flatMap((s, i) => {
            const fromL = LESSONS[s.from - 1]
            const toL = s.to === 0 ? null : LESSONS[s.to - 1]
            const target = toL ? toL.title : 'free exploration'
            const done = s.to > 0 && completed.has(s.to)
            const items = [
              h(Text, { key: `sq${i}` },
                '  ', chalk.rgb(255, 210, 0)('>>'), ' ',
                pal.dim(s.timestamp.slice(0, 16).replace('T', ' ')),
                '  ',
                `${fromL?.title || `Lesson ${s.from}`}`,
                pal.dim(' → '),
                chalk.rgb(255, 210, 0)(target),
                done ? chalk.rgb(44, 122, 57)(' ✓') : '',
              ),
            ]
            if (s.takeaway) {
              items.push(h(Text, { key: `sqt${i}` },
                '     ', chalk.rgb(87, 105, 247)(s.takeaway)))
            }
            return items
          })
      ),

      h(Text, null, ''),
      h(Text, null, pal.dim('Esc back to course map')),
      h(ExplorationLogKeys, { onBack: () => { setPhase('nav'); setNavMode('map') } }),
      h(Footer, { sq, pal, phase: 'exploration-log' }),
    )
  }

  // --- JOURNAL BROWSER ---
  if (phase === 'journal') {
    const blue = chalk.rgb(87, 105, 247)
    const noteKeys = Object.keys(notes).map(Number).sort((a, b) => a - b)
    const qaKeys = Object.keys(guideHistory).map(Number).sort((a, b) => a - b)
    const totalNotes = noteKeys.reduce((s, k) => s + (notes[k]?.length || 0), 0)
    const totalQA = qaKeys.reduce((s, k) => s + (guideHistory[k]?.length || 0), 0)

    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, { bold: true }, pal.heading('Learning Journal')),
      h(Text, null, pal.dim(COURSE_TITLE)),
      h(Text, null, pal.border('━'.repeat(55))),
      h(Text, null, ''),

      // Notes section
      h(Text, { bold: true }, pal.accent(`Notes (${totalNotes})`)),
      ...(noteKeys.length === 0
        ? [h(Text, { key: 'nn' }, pal.dim('  No notes yet — press 2 during a lesson to take notes.'))]
        : noteKeys.flatMap(num => {
            const lessonMeta = LESSONS[num - 1]
            return [
              h(Text, { key: `nh${num}` }, ''),
              h(Text, { key: `nt${num}`, bold: true }, pal.subheading(`  Lesson ${num}: ${lessonMeta?.title || ''}`)),
              ...(notes[num] || []).map((note, j) =>
                h(Text, { key: `n${num}-${j}` }, pal.dim('    > '), note)
              ),
            ]
          })
      ),
      h(Text, null, ''),

      // Guide Q&A section
      h(Text, { bold: true }, blue(`Guide Q&A (${totalQA})`)),
      ...(qaKeys.length === 0
        ? [h(Text, { key: 'qn' }, pal.dim('  No questions asked yet — press a during a lesson to ask your guide.'))]
        : qaKeys.flatMap(num => {
            const lessonMeta = LESSONS[num - 1]
            return [
              h(Text, { key: `qh${num}` }, ''),
              h(Text, { key: `qt${num}`, bold: true }, pal.subheading(`  Lesson ${num}: ${lessonMeta?.title || ''}`)),
              ...(guideHistory[num] || []).flatMap((qa, j) => [
                h(Text, { key: `qq${num}-${j}` }, pal.highlight('    Q: '), qa.q),
                h(Text, { key: `qa${num}-${j}`, wrap: 'wrap' }, blue('    A: '), qa.a.slice(0, 200) + (qa.a.length > 200 ? '...' : '')),
              ]),
            ]
          })
      ),
      h(Text, null, ''),

      // Sidequest takeaways
      h(Text, { bold: true }, chalk.rgb(255, 210, 0)(`Sidequest Takeaways (${sqHist.filter(s => s.takeaway).length})`)),
      ...(sqHist.filter(s => s.takeaway).length === 0
        ? [h(Text, { key: 'sn' }, pal.dim('  No takeaways yet — press s during a lesson to start a sidequest.'))]
        : sqHist.filter(s => s.takeaway).map((s, i) =>
            h(Text, { key: `st${i}`, wrap: 'wrap' }, pal.dim(`  ${s.timestamp.slice(0, 10)} `), chalk.rgb(87, 105, 247)(s.takeaway))
          )
      ),

      h(Text, null, ''),

      // Bookmarks
      h(Text, { bold: true }, pal.accent(`Bookmarks (${bookmarks.length})`)),
      ...(bookmarks.length === 0
        ? [h(Text, { key: 'bn' }, pal.dim('  No bookmarks yet — press b during a lesson to bookmark a section.'))]
        : bookmarks.map((bm, i) => {
            const l = LESSONS[bm.lessonNum - 1]
            return h(Text, { key: `bm${i}` }, '  ', pal.highlight(`Lesson ${bm.lessonNum}`), pal.dim(`: ${l?.title || ''} — `), bm.sectionTitle)
          })
      ),

      h(Text, null, ''),
      h(Text, null, pal.dim(`Journal file: ${jPath || 'not yet created'}`)),
      h(Text, null, ''),
      h(Text, null, pal.dim('Esc back to course map')),
      h(JournalBrowserKeys, { onBack: () => { setPhase('nav'); setNavMode('map') } }),
      h(Footer, { sq, pal, phase: 'journal' }),
    )
  }

  // --- SIDEQUEST CHAT ---
  if (phase === 'sidequest-chat') {
    const yellow = chalk.rgb(255, 210, 0)
    const blue = chalk.rgb(80, 140, 255)
    const red = chalk.rgb(220, 40, 55)
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      banner === 'enter' && h(SidequestEnterBanner, null),
      !banner && h(Text, null, yellow.bold('SIDEQUEST MODE')),
      h(Text, null, blue('Explore freely — ask anything about AI, architecture, or Claude Code.')),
      h(Text, null, pal.border('━'.repeat(55))),

      // Chat history
      ...(sqChatHistory.length === 0 && !sqChatLoading
        ? [h(Text, { key: 'hint' }, pal.dim('  Type a question below to start your sidequest...'))]
        : sqChatHistory.flatMap((entry, i) => [
            h(Text, { key: `q${i}` }, ''),
            h(Text, { key: `ql${i}` }, yellow.bold('You: '), entry.q),
            h(Box, { key: `a${i}`, borderStyle: 'round', borderColor: 'blue', paddingX: 2, paddingY: 1, marginY: 1 },
              h(Box, { flexDirection: 'column' },
                h(Text, { bold: true }, blue('Guide:')),
                ...renderContent(entry.a, pal, 8)
              )
            ),
          ])
      ),

      // Loading indicator
      sqChatLoading && h(Box, { marginY: 1 }, h(Spinner, { pal, sq: true, label: 'Your guide is thinking...' })),

      // Input
      !sqChatLoading && h(Text, null, ''),
      !sqChatLoading && h(Box, { borderStyle: 'round', borderColor: 'yellow', paddingX: 2, paddingY: 1 },
        h(Box, null,
          h(Text, null, yellow.bold('? ')),
          h(TextInput, {
            value: sqChatInput,
            onChange: setSqChatInput,
            onSubmit: (v) => {
              if (v.trim()) {
                submitSidequestChat(v)
                setSqChatInput('')
              }
            },
          })
        ),
      ),

      h(Text, null, ''),
      h(Text, null, red.bold('Esc'), red(' return to lesson')),
      h(SidequestChatKeys, { onBack: async () => {
        if (sqChatHistory.length > 0) {
          // Generate takeaway before exiting
          setSqTakeawayLoading(true)
          setPhase('sidequest-takeaway')
          try {
            const ctx = getContext()
            const prompt = buildTakeawayPrompt(sqChatHistory, {
              ...ctx,
              sectionTitle: sqOriginSection.title,
            })
            const takeaway = await askClaude(prompt)
            setSqTakeaway(takeaway)
            setSqHist(prev => {
              const updated = [...prev]
              if (updated.length > 0) {
                updated[updated.length - 1] = { ...updated[updated.length - 1], takeaway }
              }
              return updated
            })
          } catch {
            setSqTakeaway('Sidequest complete. (Could not generate takeaway — guide unavailable.)')
          }
          setSqTakeawayLoading(false)
        } else {
          exitSq()
          setPhase('lesson')
        }
      } }),
      h(Footer, { sq: true, pal, phase: 'sidequest-chat' }),
    )
  }

  // --- SIDEQUEST TAKEAWAY ---
  if (phase === 'sidequest-takeaway') {
    const green = chalk.rgb(44, 122, 57)
    const blue = chalk.rgb(87, 105, 247)
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      sqTakeawayLoading
        ? h(Spinner, { pal, sq: false, label: 'Reflecting on your sidequest...' })
        : h(Box, { flexDirection: 'column' },
            h(Box, { borderStyle: 'double', borderColor: 'green', paddingX: 3, paddingY: 1 },
              h(Box, { flexDirection: 'column' },
                h(Text, { bold: true }, green('Sidequest Complete')),
                h(Text, null, ''),
                h(Text, { bold: true }, blue('Takeaway:')),
                h(Text, { wrap: 'wrap' }, sqTakeaway),
                h(Text, null, ''),
                h(Text, null, pal.dim('Saved to your learning journal.')),
              )
            ),
            h(Text, null, ''),
            h(Text, null, pal.dim('Press any key to return to your lesson.')),
            h(TakeawayKeys, { onDone: () => {
              exitSq()
              setPhase('lesson')
            } }),
          ),
      h(Footer, { sq: false, pal, phase: 'sidequest-takeaway' }),
    )
  }

  // --- NOTES ---
  if (phase === 'notes') {
    const lesson = LESSONS[curLesson - 1]
    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Text, null, pal.accent.bold('Take Notes')),
      h(Text, null, pal.dim(`Lesson ${curLesson}: ${lesson?.title || ''}`)),
      h(Text, null, ''),
      h(Box, null,
        h(Text, null, pal.highlight('→'), ' '),
        h(TextInput, {
          value: noteIn,
          onChange: setNoteIn,
          onSubmit: (v) => {
            if (v.trim()) {
              setNotes(prev => ({ ...prev, [curLesson]: [...(prev[curLesson] || []), v.trim()] }))
              setNoteIn(''); save()
            }
            setPhase('lesson')
          },
        })
      ),
      h(Text, null, ''),
      h(Text, null, pal.dim('Enter to save · Submit empty to cancel')),
      h(Footer, { sq, pal, phase: 'notes' }),
    )
  }

  // --- COMPLETE ---
  if (phase === 'complete') {
    const lesson = LESSONS[curLesson - 1]
    const [celebFrame, setCelebFrame] = useState(0)
    useEffect(() => {
      const t = setInterval(() => setCelebFrame(f => (f + 1) % SPARKLE_FRAMES.length), 200)
      return () => clearInterval(t)
    }, [])

    const streakMsg = sq && sqStreak >= 2
      ? chalk.rgb(255, 210, 0).bold(`Sidequest streak: ${sqStreak} in a row!`)
      : sq && sqStreak === 1
        ? chalk.rgb(255, 210, 0)('Sidequest complete!')
        : null

    return h(Box, { flexDirection: 'column', paddingX: 2, paddingY: 1 },
      h(Box, { borderStyle: 'double', borderColor: sq ? 'yellow' : 'green', paddingX: 3, paddingY: 1 },
        h(Box, { flexDirection: 'column' },
          h(Text, { bold: true }, chalk.rgb(44, 122, 57)(`${SPARKLE_FRAMES[celebFrame]} Lesson Complete! ${SPARKLE_FRAMES[(celebFrame + 3) % SPARKLE_FRAMES.length]}`)),
          h(Text, null, pal.accent(lesson?.title || '')),
          h(Text, null, pal.dim(`${completed.size}/${TOTAL_LESSONS} lessons · ${sqHist.length} sidequests`)),
          streakMsg && h(Text, null, streakMsg),
          sqStreak >= 3 && h(Text, { bold: true }, chalk.rgb(255, 210, 0)('✦ Curiosity Master — you thrive off the beaten path! ✦')),
        )),
      h(Text, null, ''),
      h(Text, null, pal.highlight.bold('1'), ' Continue to next lesson'),
      h(Text, null, pal.highlight.bold('2'), ' Return to course map'),
      h(CompleteKeys, { onNext: () => navigateTo(getRec(completed, TOTAL_LESSONS)), onMap: () => { setPhase('nav'); setNavMode('map') } }),
      h(Footer, { sq, pal, phase: 'complete' }),
    )
  }

  // --- FALLBACK ---
  return h(Box, { paddingX: 2, paddingY: 1 }, h(Spinner, { pal, sq: false, label: 'Loading...' }))
}
