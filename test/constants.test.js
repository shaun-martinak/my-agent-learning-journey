import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { splitSections, toKebab, SCHOLAR, SIDEQUEST, SPARKLE_FRAMES } from '../src/constants.js'

describe('splitSections', () => {
  it('splits markdown on H2 headers', () => {
    const md = `# Title
**Module I**

## Section One
Body of section one.
More text.

## Section Two
Body of section two.`

    const sections = splitSections(md)
    assert.equal(sections.length, 2)
    assert.equal(sections[0].title, 'Section One')
    assert.ok(sections[0].body.includes('Body of section one'))
    assert.equal(sections[1].title, 'Section Two')
    assert.ok(sections[1].body.includes('Body of section two'))
  })

  it('returns empty array for content with no H2 headers', () => {
    const md = `# Just a title\nSome text.`
    assert.deepEqual(splitSections(md), [])
  })

  it('strips H1 headers and module lines from body', () => {
    const md = `## First
# Stray H1
**Module III: Blah**
**Core Question: What?**
Actual content.`

    const sections = splitSections(md)
    assert.equal(sections.length, 1)
    assert.ok(sections[0].body.includes('Actual content'))
    assert.ok(!sections[0].body.includes('Stray H1'))
    assert.ok(!sections[0].body.includes('Module III'))
    assert.ok(!sections[0].body.includes('Core Question'))
  })

  it('handles multiple sections with varied content', () => {
    const md = `## 1. OPENING HOOK
Hook text here.

## 2. CONCEPTUAL FOUNDATION
Foundation text.

## 3. DEEP DIVE
Deep dive with \`code\` and **bold**.

## 10. KEY TAKEAWAYS
- Point one
- Point two`

    const sections = splitSections(md)
    assert.equal(sections.length, 4)
    assert.equal(sections[0].title, '1. OPENING HOOK')
    assert.equal(sections[3].title, '10. KEY TAKEAWAYS')
    assert.ok(sections[3].body.includes('Point one'))
  })
})

describe('toKebab', () => {
  it('converts names to kebab case', () => {
    assert.equal(toKebab('Shaun Martinak'), 'shaun-martinak')
    assert.equal(toKebab('John O\'Brien'), 'john-obrien')
    assert.equal(toKebab('  Extra   Spaces  '), 'extra-spaces')
    assert.equal(toKebab('UPPER CASE'), 'upper-case')
  })

  it('removes special characters', () => {
    assert.equal(toKebab('test@#$%name'), 'testname')
    assert.equal(toKebab('hello-world'), 'hello-world')
  })

  it('collapses multiple dashes', () => {
    assert.equal(toKebab('a - b - c'), 'a-b-c')
  })
})

describe('color palettes', () => {
  it('SCHOLAR palette has all required keys', () => {
    const keys = ['accent', 'heading', 'subheading', 'progress', 'dim', 'border', 'highlight', 'check', 'insightLabel']
    for (const key of keys) {
      assert.ok(key in SCHOLAR, `SCHOLAR missing key: ${key}`)
    }
  })

  it('SIDEQUEST palette has all required keys', () => {
    const keys = ['accent', 'heading', 'subheading', 'progress', 'dim', 'border', 'highlight', 'check', 'insightLabel']
    for (const key of keys) {
      assert.ok(key in SIDEQUEST, `SIDEQUEST missing key: ${key}`)
    }
  })

  it('palette functions return strings', () => {
    assert.equal(typeof SCHOLAR.accent('test'), 'string')
    assert.equal(typeof SIDEQUEST.heading('test'), 'string')
  })
})

describe('spinner frames', () => {
  it('SPARKLE_FRAMES is a non-empty array of strings', () => {
    assert.ok(Array.isArray(SPARKLE_FRAMES))
    assert.ok(SPARKLE_FRAMES.length > 0)
    for (const frame of SPARKLE_FRAMES) {
      assert.equal(typeof frame, 'string')
    }
  })
})
