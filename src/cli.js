#!/usr/bin/env node

/**
 * Codelearn — CLI entry point with subcommand routing.
 *
 * Usage:
 *   codelearn                          # List courses, pick one
 *   codelearn run <slug> [--user "N"]  # Run a course interactively
 *   codelearn generate plan [opts]     # Stage 1: generate lesson plan
 *   codelearn generate lessons <dir>   # Stage 2: generate lesson content
 *   codelearn list                     # List available courses
 *   codelearn info <slug>              # Show course details
 *   codelearn quickstart               # Zero-friction: topic → generate → run
 *   codelearn install <git-url>        # Install a community course
 */

import React from 'react'
import { render } from 'ink'
import chalk from 'chalk'
import { loadCourseBySlug, listCourses, courseInfo } from './course-loader.js'

const args = process.argv.slice(2)
const command = args[0]

// --- Helper: extract --flag "value" or --flag value ---
function getFlag(flag) {
  const i = args.indexOf(flag)
  if (i === -1) return null
  return args[i + 1] || null
}

function hasFlag(flag) {
  return args.includes(flag)
}

// --- codelearn list ---
if (command === 'list') {
  const courses = listCourses()
  if (!courses.length) {
    console.log(chalk.yellow('No courses found.'))
    console.log('Generate one: codelearn generate plan --topic "Your Topic"')
  } else {
    console.log(chalk.bold('\nAvailable Courses:\n'))
    for (const c of courses) {
      const badge = c.source === 'built-in' ? chalk.dim('[built-in]')
        : c.source === 'user' ? chalk.cyan('[user]')
        : chalk.green('[local]')
      console.log(`  ${badge} ${chalk.bold(c.slug)}`)
      console.log(`    ${c.title} — ${c.lessons} lessons, ${c.modules} modules`)
      console.log()
    }
    console.log(chalk.dim('Run a course: codelearn run <slug>'))
  }
  process.exit(0)
}

// --- codelearn info <slug> ---
if (command === 'info') {
  const slug = args[1]
  if (!slug) {
    console.error('Usage: codelearn info <course-slug>')
    process.exit(1)
  }
  try {
    const info = courseInfo(slug)
    console.log(chalk.bold(`\n${info.title}`))
    console.log(chalk.dim(info.subtitle))
    console.log()
    console.log(`Slug:    ${info.slug}`)
    console.log(`Lessons: ${info.totalLessons}`)
    console.log(`Modules: ${info.totalModules}`)
    console.log(`Source:  ${info.source_type}`)
    if (info.source_path) console.log(`Path:    ${info.source_path}`)
    if (info.source_topic) console.log(`Topic:   ${info.source_topic}`)
    console.log()
    console.log(chalk.bold('Modules:'))
    for (const m of info.modules) {
      console.log(`  ${m.numeral}. ${m.name} (${m.lessonCount} lessons)`)
    }
    console.log()
    console.log(chalk.bold('Lessons:'))
    for (const l of info.lessons) {
      console.log(`  ${String(l.number).padStart(2)}. ${l.title} — ${l.subtitle}`)
    }
    console.log()
  } catch (e) {
    console.error(chalk.red(e.message))
    process.exit(1)
  }
  process.exit(0)
}

// --- codelearn generate plan|lessons ---
if (command === 'generate') {
  const sub = args[1]
  if (sub === 'plan') {
    const { generatePlan } = await import('./generate/plan-generator.js')
    await generatePlan({
      repo: getFlag('--repo'),
      git: getFlag('--git'),
      topic: getFlag('--topic'),
      lessons: Number(getFlag('--lessons')) || 12,
      modules: Number(getFlag('--modules')) || 0,
      output: getFlag('--output'),
      title: getFlag('--title'),
      voice: getFlag('--voice'),
    })
    process.exit(0)
  }
  if (sub === 'lessons') {
    const courseDir = args[2]
    if (!courseDir) {
      console.error('Usage: codelearn generate lessons <course-dir> [--all] [--lesson N] [--force]')
      process.exit(1)
    }
    const { generateLessons } = await import('./generate/lesson-generator.js')
    await generateLessons({
      courseDir,
      lesson: Number(getFlag('--lesson')) || 0,
      all: hasFlag('--all'),
      force: hasFlag('--force'),
    })
    process.exit(0)
  }
  console.error('Usage: codelearn generate plan|lessons [options]')
  process.exit(1)
}

// --- codelearn quickstart ---
if (command === 'quickstart') {
  const { quickstart } = await import('./generate/plan-generator.js')
  await quickstart()
  process.exit(0)
}

// --- codelearn install <git-url> ---
if (command === 'install') {
  const url = args[1]
  if (!url) {
    console.error('Usage: codelearn install <git-url>')
    process.exit(1)
  }
  const { execSync } = await import('child_process')
  const { mkdirSync, existsSync } = await import('fs')
  const { join } = await import('path')
  const userDir = join(process.env.HOME || '~', '.codelearn', 'courses')
  if (!existsSync(userDir)) mkdirSync(userDir, { recursive: true })
  const slug = url.split('/').pop().replace('.git', '').replace('codelearn-course-', '')
  const dest = join(userDir, slug)
  console.log(chalk.dim(`Cloning into ${dest}...`))
  try {
    execSync(`git clone "${url}" "${dest}"`, { stdio: 'inherit' })
    console.log(chalk.green(`\nInstalled! Run: codelearn run ${slug}`))
  } catch (e) {
    console.error(chalk.red('Clone failed.'))
    process.exit(1)
  }
  process.exit(0)
}

// --- codelearn run [slug] [--user "Name"] ---
// Default behavior: run a course interactively
const isRun = command === 'run'
const courseSlug = isRun ? args[1] : command || null

const userMatch = args.join(' ').match(/--user\s+"([^"]+)"/) || args.join(' ').match(/--user\s+(\S+)/)
const userOverride = userMatch?.[1] || null
const cwd = process.cwd()

if (!process.stdin.isTTY) {
  console.log('Codelearn requires an interactive terminal.')
  console.log('Run directly: codelearn run <course-slug>')
  process.exit(1)
}

// Resolve course(s) — pass to App for in-UI selection
let course = null
let courseList = []

if (courseSlug) {
  // Explicit slug — load directly
  try {
    course = loadCourseBySlug(courseSlug)
  } catch (e) {
    console.error(chalk.red(e.message))
    process.exit(1)
  }
} else {
  // No slug — discover all courses and let the landing page handle selection
  const courses = listCourses()
  if (courses.length === 0) {
    console.log(chalk.yellow('No courses found.'))
    console.log('Generate one: codelearn generate plan --topic "Your Topic"')
    console.log('Or try:       codelearn quickstart')
    process.exit(1)
  }
  if (courses.length === 1) {
    course = loadCourseBySlug(courses[0].slug)
  } else {
    // Multiple courses — let the UI handle course selection via landing page
    courseList = courses
  }
}

const App = (await import('./app.js')).default
render(React.createElement(App, { cwd, userOverride, course, courseList }))
