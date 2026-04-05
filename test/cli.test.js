import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'child_process'
import { dirname, join } from 'path'
import { fileURLToPath } from 'url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const CLI = join(__dirname, '..', 'src', 'cli.js')

function run(args) {
  return new Promise((resolve) => {
    execFile('node', [CLI, ...args], { timeout: 10000 }, (err, stdout, stderr) => {
      resolve({ code: err?.code || 0, stdout, stderr })
    })
  })
}

describe('codelearn list', () => {
  it('lists available courses', async () => {
    const { stdout } = await run(['list'])
    assert.ok(stdout.includes('claude-code'))
    assert.ok(stdout.includes('autoresearch'))
    assert.ok(stdout.includes('20 lessons'))
    assert.ok(stdout.includes('8 lessons'))
  })
})

describe('codelearn info', () => {
  it('shows claude-code course info', async () => {
    const { stdout } = await run(['info', 'claude-code'])
    assert.ok(stdout.includes('The Anatomy of an AI Programming Harness'))
    assert.ok(stdout.includes('Lessons: 20'))
    assert.ok(stdout.includes('Modules: 5'))
    assert.ok(stdout.includes('FOUNDATION & ENTRY'))
    assert.ok(stdout.includes('The 30,000-Foot View'))
  })

  it('shows autoresearch course info', async () => {
    const { stdout } = await run(['info', 'autoresearch'])
    assert.ok(stdout.includes('Autoresearch'))
    assert.ok(stdout.includes('Lessons: 8'))
    assert.ok(stdout.includes('Three Files, One GPU'))
  })

  it('fails for unknown course', async () => {
    const { code } = await run(['info', 'nonexistent-xyz'])
    assert.notEqual(code, 0)
  })

  it('fails with no slug', async () => {
    const { code } = await run(['info'])
    assert.notEqual(code, 0)
  })
})

describe('codelearn generate (argument validation)', () => {
  it('fails generate plan with no source', async () => {
    const { code } = await run(['generate', 'plan'])
    assert.notEqual(code, 0)
  })

  it('fails generate lessons with no dir', async () => {
    const { code } = await run(['generate', 'lessons'])
    assert.notEqual(code, 0)
  })

  it('fails generate with unknown subcommand', async () => {
    const { code } = await run(['generate', 'bogus'])
    assert.notEqual(code, 0)
  })
})

describe('codelearn install (argument validation)', () => {
  it('fails with no URL', async () => {
    const { code } = await run(['install'])
    assert.notEqual(code, 0)
  })
})

describe('codelearn run (no TTY)', () => {
  it('exits with error when no TTY is available', async () => {
    // execFile doesn't provide a TTY, so this should fail gracefully
    const { code, stdout } = await run(['run', 'claude-code'])
    assert.notEqual(code, 0)
    assert.ok(stdout.includes('interactive terminal') || stdout.includes('requires'))
  })
})
