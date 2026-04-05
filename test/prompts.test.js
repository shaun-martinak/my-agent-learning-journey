import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import {
  resolveVoice,
  repoArchitecturePrompt,
  topicCoursePrompt,
  lessonGenerationPrompt,
  lessonValidationPrompt,
} from '../src/generate/prompts.js'

describe('resolveVoice', () => {
  it('returns default voice when no config provided', () => {
    const voice = resolveVoice(null)
    assert.ok(voice.includes('brilliant friend'))
    assert.ok(voice.includes('never promotional'))
  })

  it('returns default voice for style "default"', () => {
    const voice = resolveVoice({ style: 'default', custom_voice: null })
    assert.ok(voice.includes('brilliant friend'))
  })

  it('returns academic preset', () => {
    const voice = resolveVoice({ style: 'academic', custom_voice: null })
    assert.ok(voice.includes('formal') || voice.includes('academic'))
  })

  it('returns conversational preset', () => {
    const voice = resolveVoice({ style: 'conversational', custom_voice: null })
    assert.ok(voice.includes('podcast') || voice.includes('storytelling'))
  })

  it('returns technical preset', () => {
    const voice = resolveVoice({ style: 'technical', custom_voice: null })
    assert.ok(voice.includes('dense') || voice.includes('reference'))
  })

  it('returns socratic preset', () => {
    const voice = resolveVoice({ style: 'socratic', custom_voice: null })
    assert.ok(voice.includes('question') || voice.includes('Socratic'))
  })

  it('returns custom voice when provided', () => {
    const voice = resolveVoice({ style: 'custom', custom_voice: 'Write like Feynman' })
    assert.equal(voice, 'Write like Feynman')
  })

  it('custom_voice takes precedence over style', () => {
    const voice = resolveVoice({ style: 'academic', custom_voice: 'My custom style' })
    assert.equal(voice, 'My custom style')
  })
})

describe('repoArchitecturePrompt', () => {
  it('includes repo name and tree in the prompt', () => {
    const prompt = repoArchitecturePrompt('myrepo', 'src/\n  main.py', 'A cool project', '{}')
    assert.ok(prompt.includes('myrepo'))
    assert.ok(prompt.includes('src/'))
    assert.ok(prompt.includes('A cool project'))
    assert.ok(prompt.includes('YAML'))
  })

  it('handles missing readme gracefully', () => {
    const prompt = repoArchitecturePrompt('myrepo', 'src/', null, null)
    assert.ok(prompt.includes('No README found'))
  })
})

describe('topicCoursePrompt', () => {
  it('includes topic and lesson count', () => {
    const prompt = topicCoursePrompt('Rust ownership', 12, 3, { style: 'default' })
    assert.ok(prompt.includes('Rust ownership'))
    assert.ok(prompt.includes('12 lessons'))
    assert.ok(prompt.includes('3 modules'))
  })

  it('injects voice directive', () => {
    const prompt = topicCoursePrompt('Python', 8, 0, { style: 'academic' })
    assert.ok(prompt.includes('formal') || prompt.includes('academic'))
  })
})

describe('lessonGenerationPrompt', () => {
  const lesson = {
    number: 3,
    title: 'Test Lesson',
    subtitle: 'A Subtitle',
    core_question: 'What is testing?',
    module: 1,
    topics: ['unit tests', 'integration tests'],
    best_practices: ['test early'],
    analogy: 'Like checking your work',
  }
  const meta = { title: 'Test Course', source_topic: 'Testing' }

  it('includes lesson metadata', () => {
    const prompt = lessonGenerationPrompt(lesson, meta, { style: 'default' }, null)
    assert.ok(prompt.includes('Test Lesson'))
    assert.ok(prompt.includes('A Subtitle'))
    assert.ok(prompt.includes('What is testing?'))
    assert.ok(prompt.includes('unit tests'))
  })

  it('includes all 10 required section headers', () => {
    const prompt = lessonGenerationPrompt(lesson, meta, { style: 'default' }, null)
    assert.ok(prompt.includes('OPENING HOOK'))
    assert.ok(prompt.includes('CONCEPTUAL FOUNDATION'))
    assert.ok(prompt.includes('DEEP DIVE'))
    assert.ok(prompt.includes('DESIGN PATTERNS'))
    assert.ok(prompt.includes('BEST PRACTICES'))
    assert.ok(prompt.includes('NON-TECHNICAL TRANSLATION'))
    assert.ok(prompt.includes('CONNECTIONS'))
    assert.ok(prompt.includes('DISCUSSION QUESTIONS'))
    assert.ok(prompt.includes('HANDS-ON EXERCISE'))
    assert.ok(prompt.includes('KEY TAKEAWAYS'))
  })

  it('includes key files content when provided', () => {
    const prompt = lessonGenerationPrompt(lesson, meta, { style: 'default' }, '### main.py\n```\nprint("hi")\n```')
    assert.ok(prompt.includes('main.py'))
    assert.ok(prompt.includes('print("hi")'))
  })

  it('falls back to topic-based when no key files', () => {
    const prompt = lessonGenerationPrompt(lesson, meta, { style: 'default' }, null)
    assert.ok(prompt.includes('topic-based course'))
  })
})

describe('lessonValidationPrompt', () => {
  it('includes lesson content and check criteria', () => {
    const prompt = lessonValidationPrompt('# Lesson 1\n## OPENING HOOK\nSome content...')
    assert.ok(prompt.includes('Lesson 1'))
    assert.ok(prompt.includes('PASS or FAIL'))
    assert.ok(prompt.includes('10 required sections'))
  })
})
