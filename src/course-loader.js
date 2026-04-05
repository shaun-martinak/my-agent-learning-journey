/**
 * Course loader — reads course.yaml manifests and provides the shapes app.js expects.
 */

import { readFileSync, readdirSync, existsSync } from 'fs'
import { join, resolve, basename } from 'path'
import { fileURLToPath } from 'url'
import { dirname } from 'path'
import YAML from 'yaml'
import { splitSections } from './constants.js'

const __filename = fileURLToPath(import.meta.url)
const __dirname = dirname(__filename)

const BUILTIN_COURSES_DIR = join(__dirname, '..', 'courses')
const USER_COURSES_DIR = join(process.env.HOME || '~', '.codelearn', 'courses')

/**
 * Load a course from a directory containing course.yaml.
 * Returns the shape that app.js expects.
 */
export function loadCourse(courseDir) {
  const manifestPath = join(courseDir, 'course.yaml')
  if (!existsSync(manifestPath)) {
    throw new Error(`No course.yaml found in ${courseDir}`)
  }

  const raw = readFileSync(manifestPath, 'utf-8')
  const manifest = YAML.parse(raw)
  const lessonsDir = join(courseDir, 'lessons')

  // Interpolate tokens in guide system prompt
  const guideSystemPrompt = (manifest.guide_system_prompt || '')
    .replace(/\{title\}/g, manifest.meta.title)
    .replace(/\{subtitle\}/g, manifest.meta.subtitle)

  return {
    meta: manifest.meta,
    modules: manifest.modules,
    lessons: manifest.lessons,
    totalLessons: manifest.lessons.length,
    surveySteps: manifest.survey,
    learnerContextMap: manifest.learner_context,
    guideSystemPrompt,
    voice: manifest.voice || { style: 'default', custom_voice: null },
    theme: manifest.theme || null,
    lessonsDir,
    courseDir,

    loadLesson(num) {
      const meta = manifest.lessons[num - 1]
      if (!meta) return null
      try {
        return readFileSync(join(lessonsDir, meta.file), 'utf-8')
      } catch {
        return null
      }
    },

    splitSections,
  }
}

/**
 * Find all available course directories, searching built-in, user, and cwd.
 */
export function discoverCourses() {
  const dirs = []

  // Built-in courses
  if (existsSync(BUILTIN_COURSES_DIR)) {
    try {
      for (const entry of readdirSync(BUILTIN_COURSES_DIR, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const d = join(BUILTIN_COURSES_DIR, entry.name)
          if (existsSync(join(d, 'course.yaml'))) dirs.push(d)
        }
      }
    } catch { /* ignore */ }
  }

  // User courses
  if (existsSync(USER_COURSES_DIR)) {
    try {
      for (const entry of readdirSync(USER_COURSES_DIR, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          const d = join(USER_COURSES_DIR, entry.name)
          if (existsSync(join(d, 'course.yaml'))) dirs.push(d)
        }
      }
    } catch { /* ignore */ }
  }

  // CWD course
  if (existsSync(join(process.cwd(), 'course.yaml'))) {
    dirs.push(process.cwd())
  }

  return dirs
}

/**
 * Load a course by slug. Searches built-in, user, and cwd directories.
 */
export function loadCourseBySlug(slug) {
  const dirs = discoverCourses()
  for (const dir of dirs) {
    try {
      const course = loadCourse(dir)
      if (course.meta.slug === slug) return course
    } catch { /* skip broken manifests */ }
  }
  // Try treating slug as a direct path
  const direct = resolve(slug)
  if (existsSync(join(direct, 'course.yaml'))) {
    return loadCourse(direct)
  }
  throw new Error(`Course "${slug}" not found. Run "codelearn list" to see available courses.`)
}

/**
 * List all available courses with metadata.
 */
export function listCourses() {
  const dirs = discoverCourses()
  const courses = []
  for (const dir of dirs) {
    try {
      const raw = readFileSync(join(dir, 'course.yaml'), 'utf-8')
      const manifest = YAML.parse(raw)
      courses.push({
        slug: manifest.meta.slug,
        title: manifest.meta.title,
        subtitle: manifest.meta.subtitle,
        lessons: manifest.lessons.length,
        modules: manifest.modules.length,
        dir,
        source: dir.startsWith(BUILTIN_COURSES_DIR) ? 'built-in'
          : dir.startsWith(USER_COURSES_DIR) ? 'user'
          : 'local',
      })
    } catch { /* skip broken */ }
  }
  return courses
}

/**
 * Get detailed info for a course by slug.
 */
export function courseInfo(slug) {
  const course = loadCourseBySlug(slug)
  return {
    ...course.meta,
    totalLessons: course.totalLessons,
    totalModules: course.modules.length,
    modules: course.modules.map(m => ({
      numeral: m.numeral,
      name: m.name,
      lessonCount: m.lessons.length,
    })),
    lessons: course.lessons.map(l => ({
      number: l.number,
      title: l.title,
      subtitle: l.subtitle,
    })),
    voice: course.voice,
    theme: course.theme,
    dir: course.courseDir,
  }
}
