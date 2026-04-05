import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import { loadCourse, loadCourseBySlug, listCourses, courseInfo } from '../src/course-loader.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const COURSES_DIR = join(__dirname, '..', 'courses')

describe('loadCourse', () => {
  it('loads the claude-code course from its directory', () => {
    const course = loadCourse(join(COURSES_DIR, 'claude-code'))

    assert.equal(course.meta.slug, 'claude-code')
    assert.equal(course.meta.title, 'The Anatomy of an AI Programming Harness')
    assert.equal(course.totalLessons, 20)
    assert.equal(course.modules.length, 5)
    assert.equal(course.lessons.length, 20)
  })

  it('provides surveySteps from the manifest', () => {
    const course = loadCourse(join(COURSES_DIR, 'claude-code'))

    assert.ok(Array.isArray(course.surveySteps))
    assert.ok(course.surveySteps.length >= 2)
    for (const step of course.surveySteps) {
      assert.ok(step.question)
      assert.ok(step.key)
      assert.ok(Array.isArray(step.choices))
      assert.ok(step.choices.length >= 2)
    }
  })

  it('provides learnerContextMap', () => {
    const course = loadCourse(join(COURSES_DIR, 'claude-code'))

    assert.ok(course.learnerContextMap)
    assert.ok(course.learnerContextMap.style)
    assert.ok(course.learnerContextMap.experience)
  })

  it('interpolates tokens in guideSystemPrompt', () => {
    const course = loadCourse(join(COURSES_DIR, 'claude-code'))

    assert.ok(course.guideSystemPrompt.includes(course.meta.title))
    assert.ok(!course.guideSystemPrompt.includes('{title}'))
    assert.ok(!course.guideSystemPrompt.includes('{subtitle}'))
  })

  it('loadLesson returns markdown content for valid lesson numbers', () => {
    const course = loadCourse(join(COURSES_DIR, 'claude-code'))

    const content = course.loadLesson(1)
    assert.ok(content)
    assert.ok(content.includes('# Lesson 1'))
    assert.ok(content.length > 1000)
  })

  it('loadLesson returns null for invalid lesson numbers', () => {
    const course = loadCourse(join(COURSES_DIR, 'claude-code'))

    assert.equal(course.loadLesson(0), null)
    assert.equal(course.loadLesson(99), null)
  })

  it('splitSections is provided as a function', () => {
    const course = loadCourse(join(COURSES_DIR, 'claude-code'))
    assert.equal(typeof course.splitSections, 'function')
  })

  it('throws for a directory without course.yaml', () => {
    assert.throws(() => loadCourse('/tmp'), /No course.yaml found/)
  })
})

describe('loadCourse (autoresearch)', () => {
  it('loads the autoresearch course', () => {
    const course = loadCourse(join(COURSES_DIR, 'autoresearch'))

    assert.equal(course.meta.slug, 'autoresearch')
    assert.equal(course.totalLessons, 8)
    assert.equal(course.modules.length, 3)
  })

  it('has topic-specific survey questions', () => {
    const course = loadCourse(join(COURSES_DIR, 'autoresearch'))

    // Survey should NOT be about generic learning styles — it should be about ML/agents
    const allText = course.surveySteps.map(s => s.question).join(' ')
    assert.ok(
      allText.includes('neural') || allText.includes('train') || allText.includes('agent') || allText.includes('AI'),
      'Survey questions should be topic-specific'
    )
  })

  it('lessons reference actual repo files via key_files', () => {
    const course = loadCourse(join(COURSES_DIR, 'autoresearch'))
    const hasKeyFiles = course.lessons.some(l => l.key_files && l.key_files.length > 0)
    assert.ok(hasKeyFiles, 'At least some lessons should have key_files')
  })
})

describe('listCourses', () => {
  it('returns an array with at least the built-in courses', () => {
    const courses = listCourses()

    assert.ok(Array.isArray(courses))
    assert.ok(courses.length >= 2, 'Should find at least claude-code and autoresearch')

    const slugs = courses.map(c => c.slug)
    assert.ok(slugs.includes('claude-code'))
    assert.ok(slugs.includes('autoresearch'))
  })

  it('each course entry has required metadata fields', () => {
    const courses = listCourses()

    for (const c of courses) {
      assert.ok(c.slug, 'missing slug')
      assert.ok(c.title, 'missing title')
      assert.ok(typeof c.lessons === 'number', 'lessons should be a number')
      assert.ok(typeof c.modules === 'number', 'modules should be a number')
      assert.ok(c.dir, 'missing dir')
      assert.ok(['built-in', 'user', 'local'].includes(c.source), `unexpected source: ${c.source}`)
    }
  })
})

describe('loadCourseBySlug', () => {
  it('loads claude-code by slug', () => {
    const course = loadCourseBySlug('claude-code')
    assert.equal(course.meta.slug, 'claude-code')
  })

  it('loads autoresearch by slug', () => {
    const course = loadCourseBySlug('autoresearch')
    assert.equal(course.meta.slug, 'autoresearch')
  })

  it('throws for unknown slug', () => {
    assert.throws(() => loadCourseBySlug('nonexistent-course-xyz'), /not found/)
  })
})

describe('courseInfo', () => {
  it('returns detailed info for a course', () => {
    const info = courseInfo('claude-code')

    assert.equal(info.slug, 'claude-code')
    assert.equal(info.totalLessons, 20)
    assert.equal(info.totalModules, 5)
    assert.ok(Array.isArray(info.modules))
    assert.ok(Array.isArray(info.lessons))
    assert.ok(info.dir)
  })
})
