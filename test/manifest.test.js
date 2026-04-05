import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'fs'
import { join, dirname } from 'path'
import { fileURLToPath } from 'url'
import YAML from 'yaml'

const __dirname = dirname(fileURLToPath(import.meta.url))
const COURSES_DIR = join(__dirname, '..', 'courses')

/**
 * Validate a course.yaml manifest has all required fields and internal consistency.
 */
function validateManifest(courseDir) {
  const manifestPath = join(courseDir, 'course.yaml')
  assert.ok(existsSync(manifestPath), `course.yaml missing in ${courseDir}`)

  const manifest = YAML.parse(readFileSync(manifestPath, 'utf-8'))

  // Meta
  assert.ok(manifest.meta, 'missing meta')
  assert.ok(manifest.meta.title, 'missing meta.title')
  assert.ok(manifest.meta.slug, 'missing meta.slug')
  assert.ok(manifest.meta.source_type, 'missing meta.source_type')
  assert.ok(['repo', 'topic'].includes(manifest.meta.source_type), `invalid source_type: ${manifest.meta.source_type}`)

  // Modules
  assert.ok(Array.isArray(manifest.modules), 'modules must be an array')
  assert.ok(manifest.modules.length > 0, 'must have at least 1 module')
  for (const mod of manifest.modules) {
    assert.ok(mod.number, 'module missing number')
    assert.ok(mod.name, 'module missing name')
    assert.ok(Array.isArray(mod.lessons), 'module.lessons must be an array')
  }

  // Lessons
  assert.ok(Array.isArray(manifest.lessons), 'lessons must be an array')
  assert.ok(manifest.lessons.length > 0, 'must have at least 1 lesson')
  for (const lesson of manifest.lessons) {
    assert.ok(lesson.number, `lesson missing number`)
    assert.ok(lesson.title, `lesson ${lesson.number} missing title`)
    assert.ok(lesson.file, `lesson ${lesson.number} missing file`)
    assert.ok(lesson.module, `lesson ${lesson.number} missing module`)
  }

  // All lesson numbers referenced in modules exist in lessons array
  const lessonNums = new Set(manifest.lessons.map(l => l.number))
  for (const mod of manifest.modules) {
    for (const num of mod.lessons) {
      assert.ok(lessonNums.has(num), `Module ${mod.number} references lesson ${num} which doesn't exist`)
    }
  }

  // All lesson files exist on disk
  const lessonsDir = join(courseDir, 'lessons')
  for (const lesson of manifest.lessons) {
    const filePath = join(lessonsDir, lesson.file)
    assert.ok(existsSync(filePath), `Lesson file missing: ${lesson.file}`)
  }

  // Survey
  assert.ok(Array.isArray(manifest.survey), 'survey must be an array')
  for (const step of manifest.survey) {
    assert.ok(step.question, 'survey step missing question')
    assert.ok(step.key, 'survey step missing key')
    assert.ok(Array.isArray(step.choices), 'survey step.choices must be an array')
    assert.ok(step.choices.length >= 2, 'survey step must have at least 2 choices')
    for (const choice of step.choices) {
      assert.ok(choice.label, 'choice missing label')
      assert.ok(choice.value, 'choice missing value')
    }
  }

  // Guide system prompt
  assert.ok(manifest.guide_system_prompt, 'missing guide_system_prompt')

  return manifest
}

describe('claude-code course manifest', () => {
  it('is a valid, complete manifest', () => {
    validateManifest(join(COURSES_DIR, 'claude-code'))
  })

  it('has exactly 20 lessons in 5 modules', () => {
    const m = YAML.parse(readFileSync(join(COURSES_DIR, 'claude-code', 'course.yaml'), 'utf-8'))
    assert.equal(m.lessons.length, 20)
    assert.equal(m.modules.length, 5)
  })

  it('has no personal paths in the manifest', () => {
    const content = readFileSync(join(COURSES_DIR, 'claude-code', 'course.yaml'), 'utf-8')
    assert.ok(!content.includes('/Users/'), 'Should not contain personal paths')
  })
})

describe('autoresearch course manifest', () => {
  it('is a valid, complete manifest', () => {
    validateManifest(join(COURSES_DIR, 'autoresearch'))
  })

  it('has 8 lessons in 3 modules', () => {
    const m = YAML.parse(readFileSync(join(COURSES_DIR, 'autoresearch', 'course.yaml'), 'utf-8'))
    assert.equal(m.lessons.length, 8)
    assert.equal(m.modules.length, 3)
  })
})

describe('no personal paths in any course content', () => {
  for (const courseName of ['claude-code', 'autoresearch']) {
    it(`${courseName}: no /Users/ paths in lesson files`, () => {
      const lessonsDir = join(COURSES_DIR, courseName, 'lessons')
      const files = readFileSync(join(COURSES_DIR, courseName, 'course.yaml'), 'utf-8')
      const manifest = YAML.parse(files)
      for (const lesson of manifest.lessons) {
        const content = readFileSync(join(lessonsDir, lesson.file), 'utf-8')
        assert.ok(
          !content.includes('/Users/daneel') && !content.includes('/Users/faast'),
          `${lesson.file} contains personal paths`
        )
      }
    })
  }
})
