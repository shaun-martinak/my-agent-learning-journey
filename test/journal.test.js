import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, existsSync, readFileSync } from 'fs'
import { join } from 'path'
import { findJournals, readJournal, writeJournal, backupJournal } from '../src/journal.js'

const TMP_DIR = join('/tmp', `codelearn-test-${Date.now()}`)

before(() => mkdirSync(TMP_DIR, { recursive: true }))
after(() => rmSync(TMP_DIR, { recursive: true, force: true }))

const TEST_LESSONS = [
  { number: 1, title: 'Intro' },
  { number: 2, title: 'Basics' },
  { number: 3, title: 'Advanced' },
]

describe('writeJournal + readJournal roundtrip', () => {
  const journalPath = join(TMP_DIR, 'test-course-journal-testuser.md')

  it('writes a journal file that can be read back', () => {
    const user = { name: 'Test User', email: 'test@example.com', kebabName: 'testuser' }
    const state = {
      completed: new Set([1, 2]),
      currentLesson: 3,
      currentSection: 1,
      sidequests: [],
      notes: { 1: ['Note about lesson 1'] },
      timeSpent: 15,
      started: '2026-04-01T00:00:00Z',
      guideHistory: {},
      learnerProfile: { style: 'code-first', experience: 'intermediate', goal: 'build-agents' },
    }
    const courseConfig = { title: 'Test Course', lessons: TEST_LESSONS, slug: 'test-course' }

    writeJournal(journalPath, user, state, courseConfig)

    assert.ok(existsSync(journalPath), 'Journal file should exist')

    const data = readJournal(journalPath)
    assert.ok(data)
    assert.equal(data.user.name, 'Test User')
    assert.equal(data.user.email, 'test@example.com')
    assert.ok(data.completed.has(1))
    assert.ok(data.completed.has(2))
    assert.ok(!data.completed.has(3))
    assert.equal(data.currentLesson, 3)
    assert.equal(data.currentSection, 1)
    assert.equal(data.timeSpent, 15)
    assert.deepEqual(data.notes[1], ['Note about lesson 1'])
  })

  it('preserves learner profile through roundtrip', () => {
    const data = readJournal(journalPath)
    assert.ok(data.learnerProfile)
    assert.equal(data.learnerProfile.style, 'code-first')
    assert.equal(data.learnerProfile.experience, 'intermediate')
    assert.equal(data.learnerProfile.goal, 'build-agents')
  })

  it('journal contains course title in header', () => {
    const content = readFileSync(journalPath, 'utf-8')
    assert.ok(content.includes('# Test Course Journal: Test User'))
  })

  it('journal contains progress checkboxes', () => {
    const content = readFileSync(journalPath, 'utf-8')
    assert.ok(content.includes('[x] Lesson 1: Intro'))
    assert.ok(content.includes('[x] Lesson 2: Basics'))
    assert.ok(content.includes('[ ] Lesson 3: Advanced'))
  })
})

describe('findJournals', () => {
  it('finds journals matching the course slug', () => {
    const journalPath = join(TMP_DIR, 'mycourse-journal-alice.md')
    writeJournal(journalPath, { name: 'Alice', email: '' }, {
      completed: new Set(), currentLesson: 0, currentSection: 0,
      sidequests: [], notes: {}, timeSpent: 0, started: new Date().toISOString(),
      guideHistory: {}, learnerProfile: null,
    }, { title: 'My Course', lessons: [], slug: 'mycourse' })

    const found = findJournals(TMP_DIR, 'mycourse')
    assert.ok(found.length >= 1)
    assert.ok(found.some(f => f.includes('mycourse-journal-alice.md')))
  })

  it('does not find journals for a different slug', () => {
    const found = findJournals(TMP_DIR, 'othercourse')
    // Should not find mycourse journals
    assert.ok(!found.some(f => f.includes('mycourse-journal')))
  })

  it('backward compat: finds clauding-journal- prefixed files', () => {
    // Create a legacy journal
    writeJournal(join(TMP_DIR, 'clauding-journal-legacy.md'), { name: 'Legacy', email: '' }, {
      completed: new Set(), currentLesson: 0, currentSection: 0,
      sidequests: [], notes: {}, timeSpent: 0, started: new Date().toISOString(),
      guideHistory: {}, learnerProfile: null,
    }, { title: 'Legacy', lessons: [], slug: 'clauding' })

    const found = findJournals(TMP_DIR, 'claude-code')
    assert.ok(found.some(f => f.includes('clauding-journal-legacy.md')), 'Should find legacy clauding-journal files')
  })
})

describe('backupJournal', () => {
  it('renames the journal file with a backup timestamp', () => {
    const path = join(TMP_DIR, 'backup-test-journal-user.md')
    writeJournal(path, { name: 'User', email: '' }, {
      completed: new Set(), currentLesson: 0, currentSection: 0,
      sidequests: [], notes: {}, timeSpent: 0, started: new Date().toISOString(),
      guideHistory: {}, learnerProfile: null,
    }, { title: 'Test', lessons: [], slug: 'backup-test' })

    assert.ok(existsSync(path))
    const backupPath = backupJournal(path)
    assert.ok(!existsSync(path), 'Original should be removed')
    assert.ok(existsSync(backupPath), 'Backup should exist')
    assert.ok(backupPath.includes('-backup-'))
  })
})
