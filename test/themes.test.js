import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { PALETTES, getPalette, buildThemeFromConfig } from '../src/themes.js'

describe('PALETTES', () => {
  it('has exactly 10 palettes', () => {
    assert.equal(PALETTES.length, 10)
  })

  it('each palette has a name, description, and palette object', () => {
    for (const p of PALETTES) {
      assert.ok(p.name, `palette missing name`)
      assert.ok(p.description, `${p.name} missing description`)
      assert.ok(p.palette, `${p.name} missing palette object`)
    }
  })

  it('each palette object has all required chalk function keys', () => {
    const keys = ['accent', 'heading', 'subheading', 'progress', 'dim', 'border', 'highlight', 'check', 'insightLabel']
    for (const p of PALETTES) {
      for (const key of keys) {
        assert.ok(key in p.palette, `${p.name} palette missing key: ${key}`)
      }
    }
  })

  it('palette functions produce colored strings', () => {
    for (const p of PALETTES) {
      const result = p.palette.accent('test')
      assert.equal(typeof result, 'string')
      assert.ok(result.length > 0)
    }
  })

  it('all palette names are unique', () => {
    const names = PALETTES.map(p => p.name)
    assert.equal(new Set(names).size, names.length, 'Duplicate palette names found')
  })

  it('includes Scholar and Sidequest as options', () => {
    const names = PALETTES.map(p => p.name)
    assert.ok(names.includes('Scholar'))
    assert.ok(names.includes('Sidequest'))
  })

  it('each palette has a unique insightLabel', () => {
    const labels = PALETTES.map(p => p.palette.insightLabel)
    assert.equal(new Set(labels).size, labels.length, 'Duplicate insightLabels found')
  })
})

describe('getPalette', () => {
  it('returns Scholar palette by default', () => {
    const p = getPalette(null)
    assert.equal(p.insightLabel, 'Key Insight')
  })

  it('finds palettes case-insensitively', () => {
    const p1 = getPalette('neon')
    const p2 = getPalette('Neon')
    const p3 = getPalette('NEON')
    assert.equal(p1.insightLabel, p2.insightLabel)
    assert.equal(p2.insightLabel, p3.insightLabel)
  })

  it('returns Scholar for unknown names', () => {
    const p = getPalette('nonexistent')
    assert.equal(p.insightLabel, 'Key Insight')
  })

  it('returns each named palette correctly', () => {
    for (const entry of PALETTES) {
      const p = getPalette(entry.name)
      assert.equal(p.insightLabel, entry.palette.insightLabel, `Failed for ${entry.name}`)
    }
  })
})

describe('buildThemeFromConfig', () => {
  it('returns null for null config', () => {
    assert.equal(buildThemeFromConfig(null), null)
  })

  it('builds a palette from RGB arrays', () => {
    const p = buildThemeFromConfig({
      primary: [255, 0, 0],
      secondary: [0, 255, 0],
      progress: [0, 0, 255],
    })
    assert.ok(p)
    assert.equal(typeof p.accent('test'), 'string')
    assert.equal(typeof p.subheading('test'), 'string')
    assert.equal(typeof p.progress('test'), 'string')
  })
})
