/**
 * Critical User Journey (CUJ) tests — navigation consistency and state management.
 *
 * These tests verify that:
 * 1. Journal data roundtrips correctly (write → read → all fields preserved)
 * 2. findJournals scopes correctly per course slug (no cross-contamination)
 * 3. Section position is preserved in journal roundtrip
 * 4. Legacy journal prefix only matches claude-code slug
 * 5. Multiple course journals coexist in the same directory
 */

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync, readFileSync } from 'fs'
import { join } from 'path'
import { findJournals, readJournal, writeJournal } from '../src/journal.js'

const TMP_DIR = join('/tmp', `cuj-test-${Date.now()}`)

before(() => mkdirSync(TMP_DIR, { recursive: true }))
after(() => rmSync(TMP_DIR, { recursive: true, force: true }))

const LESSONS_A = [
  { number: 1, title: 'Lesson A1' },
  { number: 2, title: 'Lesson A2' },
  { number: 3, title: 'Lesson A3' },
]

const LESSONS_B = [
  { number: 1, title: 'Lesson B1' },
  { number: 2, title: 'Lesson B2' },
]

const USER = { name: 'Test User', email: 'test@test.com', kebabName: 'test-user' }

// ---------------------------------------------------------------------------
// CUJ 1: Section position preserved through write/read cycle
// ---------------------------------------------------------------------------

describe('CUJ: Section position preservation', () => {
  const path = join(TMP_DIR, 'course-a-journal-test-user.md')

  it('preserves currentSection through write → read roundtrip', () => {
    writeJournal(path, USER, {
      completed: new Set([1]),
      currentLesson: 2,
      currentSection: 5,
      sidequests: [],
      notes: {},
      timeSpent: 30,
      started: '2026-04-01T00:00:00Z',
      guideHistory: {},
      learnerProfile: { style: 'code-first', experience: 'intermediate', goal: 'build-agents' },
      mainPalette: 'Midnight',
      sqPalette: 'Neon',
    }, { title: 'Course A', lessons: LESSONS_A, slug: 'course-a' })

    const data = readJournal(path)
    assert.ok(data, 'Journal should be readable')
    assert.equal(data.currentLesson, 2, 'currentLesson preserved')
    assert.equal(data.currentSection, 5, 'currentSection preserved')
    assert.equal(data.completed.size, 1, 'completed set preserved')
    assert.ok(data.completed.has(1), 'completed contains lesson 1')
  })

  it('preserves learner profile through roundtrip', () => {
    const data = readJournal(path)
    assert.ok(data.learnerProfile, 'learnerProfile should exist')
    assert.equal(data.learnerProfile.style, 'code-first')
    assert.equal(data.learnerProfile.experience, 'intermediate')
    assert.equal(data.learnerProfile.goal, 'build-agents')
  })

  it('preserves palette choices through roundtrip', () => {
    const data = readJournal(path)
    assert.equal(data.mainPalette, 'Midnight')
    assert.equal(data.sqPalette, 'Neon')
  })
})

// ---------------------------------------------------------------------------
// CUJ 2: Multi-course journal isolation
// ---------------------------------------------------------------------------

describe('CUJ: Multi-course journal isolation', () => {
  const pathA = join(TMP_DIR, 'course-a-journal-test-user.md')
  const pathB = join(TMP_DIR, 'course-b-journal-test-user.md')

  before(() => {
    // Write journal for course B
    writeJournal(pathB, USER, {
      completed: new Set([1, 2]),
      currentLesson: 2,
      currentSection: 3,
      sidequests: [],
      notes: { 1: ['Note for course B'] },
      timeSpent: 45,
      started: '2026-04-02T00:00:00Z',
      guideHistory: {},
      learnerProfile: { style: 'big-picture', experience: 'advanced', goal: 'understand-internals' },
      mainPalette: 'Forest',
      sqPalette: 'Ocean',
    }, { title: 'Course B', lessons: LESSONS_B, slug: 'course-b' })
  })

  it('findJournals for course-a returns only course-a journals', () => {
    const results = findJournals(TMP_DIR, 'course-a')
    assert.equal(results.length, 1)
    assert.ok(results[0].includes('course-a-journal'))
  })

  it('findJournals for course-b returns only course-b journals', () => {
    const results = findJournals(TMP_DIR, 'course-b')
    assert.equal(results.length, 1)
    assert.ok(results[0].includes('course-b-journal'))
  })

  it('each course journal has independent data', () => {
    const dataA = readJournal(pathA)
    const dataB = readJournal(pathB)
    assert.equal(dataA.currentSection, 5, 'Course A section')
    assert.equal(dataB.currentSection, 3, 'Course B section')
    assert.equal(dataA.mainPalette, 'Midnight', 'Course A palette')
    assert.equal(dataB.mainPalette, 'Forest', 'Course B palette')
    assert.equal(dataA.learnerProfile.style, 'code-first', 'Course A style')
    assert.equal(dataB.learnerProfile.style, 'big-picture', 'Course B style')
  })
})

// ---------------------------------------------------------------------------
// CUJ 3: Legacy journal prefix scoping
// ---------------------------------------------------------------------------

describe('CUJ: Legacy journal prefix scoping', () => {
  before(() => {
    // Create a legacy clauding-journal file
    writeFileSync(join(TMP_DIR, 'clauding-journal-olduser.md'), [
      '---',
      'student: Old User',
      'email: old@test.com',
      'current-lesson: 5',
      'current-section: 2',
      'completed-lessons: [1, 2, 3, 4]',
      'time-spent-minutes: 120',
      'learning-style: socratic',
      'experience-level: beginner',
      'course-goal: general-knowledge',
      '---',
      '',
      '# Old Journal',
    ].join('\n'))
  })

  it('legacy prefix matches claude-code slug', () => {
    const results = findJournals(TMP_DIR, 'claude-code')
    const legacyMatch = results.find(r => r.includes('clauding-journal'))
    assert.ok(legacyMatch, 'claude-code slug should find legacy clauding-journal files')
  })

  it('legacy prefix does NOT match other slugs', () => {
    const resultsA = findJournals(TMP_DIR, 'course-a')
    const legacyMatch = resultsA.find(r => r.includes('clauding-journal'))
    assert.equal(legacyMatch, undefined, 'course-a slug should NOT find legacy clauding-journal files')

    const resultsB = findJournals(TMP_DIR, 'course-b')
    const legacyMatchB = resultsB.find(r => r.includes('clauding-journal'))
    assert.equal(legacyMatchB, undefined, 'course-b slug should NOT find legacy clauding-journal files')
  })

  it('legacy journal data is readable', () => {
    const results = findJournals(TMP_DIR, 'claude-code')
    const legacyPath = results.find(r => r.includes('clauding-journal'))
    const data = readJournal(legacyPath)
    assert.ok(data, 'Legacy journal should be readable')
    assert.equal(data.currentLesson, 5)
    assert.equal(data.currentSection, 2)
    assert.equal(data.completed.size, 4)
  })
})

// ---------------------------------------------------------------------------
// CUJ 4: State restoration field completeness
// ---------------------------------------------------------------------------

describe('CUJ: Journal roundtrip field completeness', () => {
  const path = join(TMP_DIR, 'field-test-journal-test-user.md')

  it('all critical fields survive write → read', () => {
    const state = {
      completed: new Set([1, 3, 5]),
      currentLesson: 7,
      currentSection: 4,
      sidequests: [{ from: 3, to: 5, timestamp: '2026-04-01T12:00:00Z', reason: 'curiosity', takeaway: 'Learned about X' }],
      notes: { 3: ['Note 1', 'Note 2'], 5: ['Note 3'] },
      timeSpent: 90,
      started: '2026-04-01T00:00:00Z',
      guideHistory: { 3: [{ q: 'What is X?', a: 'X is...' }] },
      learnerProfile: { style: 'socratic', experience: 'advanced', goal: 'build-agents' },
      mainPalette: 'Sakura',
      sqPalette: 'Ember',
    }

    writeJournal(path, USER, state, { title: 'Field Test', lessons: LESSONS_A, slug: 'field-test' })
    const data = readJournal(path)

    assert.ok(data, 'Journal readable')
    assert.equal(data.user.name, 'Test User', 'user.name')
    assert.equal(data.user.email, 'test@test.com', 'user.email')
    assert.deepEqual([...data.completed].sort(), [1, 3, 5], 'completed set')
    assert.equal(data.currentLesson, 7, 'currentLesson')
    assert.equal(data.currentSection, 4, 'currentSection')
    assert.equal(data.timeSpent, 90, 'timeSpent')
    assert.equal(data.learnerProfile.style, 'socratic', 'learnerProfile.style')
    assert.equal(data.learnerProfile.experience, 'advanced', 'learnerProfile.experience')
    assert.equal(data.learnerProfile.goal, 'build-agents', 'learnerProfile.goal')
    assert.equal(data.mainPalette, 'Sakura', 'mainPalette')
    assert.equal(data.sqPalette, 'Ember', 'sqPalette')
    // Notes roundtrip
    assert.ok(data.notes[3], 'notes for lesson 3 exist')
    assert.ok(data.notes[3].length >= 2, 'lesson 3 has at least 2 notes')
    assert.equal(data.notes[3][0], 'Note 1')
    assert.ok(data.notes[5], 'notes for lesson 5 exist')
  })
})

// ---------------------------------------------------------------------------
// CUJ 5: Concurrent course progress doesn't cross-contaminate
// ---------------------------------------------------------------------------

describe('CUJ: Course progress independence', () => {
  it('updating course A does not affect course B journal', () => {
    const pathA = join(TMP_DIR, 'course-a-journal-test-user.md')
    const pathB = join(TMP_DIR, 'course-b-journal-test-user.md')

    // Read B before A update
    const beforeB = readJournal(pathB)
    const beforeBSection = beforeB.currentSection
    const beforeBPalette = beforeB.mainPalette

    // Update A
    writeJournal(pathA, USER, {
      completed: new Set([1, 2, 3]),
      currentLesson: 3,
      currentSection: 8,
      sidequests: [],
      notes: {},
      timeSpent: 60,
      started: '2026-04-01T00:00:00Z',
      guideHistory: {},
      learnerProfile: { style: 'code-first', experience: 'intermediate', goal: 'build-agents' },
      mainPalette: 'Arctic',
      sqPalette: 'Neon',
    }, { title: 'Course A', lessons: LESSONS_A, slug: 'course-a' })

    // Read B after A update — should be unchanged
    const afterB = readJournal(pathB)
    assert.equal(afterB.currentSection, beforeBSection, 'Course B section unchanged')
    assert.equal(afterB.mainPalette, beforeBPalette, 'Course B palette unchanged')
  })
})
