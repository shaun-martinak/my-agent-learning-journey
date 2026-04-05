/**
 * Repo analyzer — filesystem scanning and Claude-powered architecture analysis.
 */

import { readdirSync, readFileSync, statSync, existsSync } from 'fs'
import { join, relative, extname } from 'path'
import { spawn } from 'child_process'
import { repoArchitecturePrompt } from './prompts.js'

// Files and dirs to skip
const IGNORE = new Set([
  'node_modules', '.git', '.next', 'dist', 'build', 'coverage',
  '__pycache__', '.venv', 'venv', 'target', '.cache', '.turbo',
  'vendor', 'bower_components', '.svn', '.hg',
])

const IGNORE_EXTS = new Set([
  '.lock', '.png', '.jpg', '.jpeg', '.gif', '.svg', '.ico',
  '.woff', '.woff2', '.ttf', '.eot', '.mp3', '.mp4',
  '.zip', '.tar', '.gz', '.pdf', '.exe', '.dll', '.so', '.dylib',
])

/**
 * Walk a directory tree, respecting common ignores.
 * Returns an array of { path, size, ext } for all files.
 */
function walkTree(dir, base, depth = 0, maxDepth = 6) {
  if (depth > maxDepth) return []
  const results = []
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return [] }
  for (const entry of entries) {
    if (entry.name.startsWith('.') && depth === 0 && entry.name !== '.gitignore') continue
    if (IGNORE.has(entry.name)) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      results.push(...walkTree(full, base, depth + 1, maxDepth))
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase()
      if (IGNORE_EXTS.has(ext)) continue
      try {
        const stat = statSync(full)
        results.push({ path: relative(base, full), size: stat.size, ext })
      } catch { /* skip unreadable */ }
    }
  }
  return results
}

/**
 * Build a condensed tree string from file list.
 * Groups by directory, shows file counts.
 */
function buildCondensedTree(files) {
  const dirs = {}
  for (const f of files) {
    const parts = f.path.split('/')
    const dir = parts.length > 1 ? parts.slice(0, -1).join('/') : '.'
    if (!dirs[dir]) dirs[dir] = { files: [], totalSize: 0 }
    dirs[dir].files.push(parts[parts.length - 1])
    dirs[dir].totalSize += f.size
  }

  const lines = []
  const sortedDirs = Object.keys(dirs).sort()
  for (const dir of sortedDirs) {
    const d = dirs[dir]
    const sizeKb = Math.round(d.totalSize / 1024)
    if (d.files.length <= 5) {
      lines.push(`${dir}/ (${sizeKb}KB)`)
      for (const f of d.files) lines.push(`  ${f}`)
    } else {
      // Group by extension
      const byExt = {}
      for (const f of d.files) {
        const ext = extname(f) || '(no ext)'
        if (!byExt[ext]) byExt[ext] = 0
        byExt[ext]++
      }
      const summary = Object.entries(byExt).map(([e, c]) => `${c}${e}`).join(', ')
      lines.push(`${dir}/ (${d.files.length} files: ${summary}, ${sizeKb}KB)`)
    }
  }
  return lines.join('\n')
}

/**
 * Count lines and files by extension.
 */
function getStats(files) {
  const byExt = {}
  let totalFiles = files.length
  for (const f of files) {
    const ext = f.ext || '(no ext)'
    if (!byExt[ext]) byExt[ext] = 0
    byExt[ext]++
  }
  return { totalFiles, byExt }
}

/**
 * Read common config/metadata files from a repo.
 */
function readRepoMeta(repoDir) {
  const readme = ['README.md', 'README.rst', 'README.txt', 'README']
    .map(f => join(repoDir, f))
    .find(p => existsSync(p))
  const readmeContent = readme ? readFileSync(readme, 'utf-8') : null

  const configs = ['package.json', 'Cargo.toml', 'pyproject.toml', 'go.mod', 'pom.xml', 'build.gradle']
    .map(f => join(repoDir, f))
    .find(p => existsSync(p))
  const configContent = configs ? readFileSync(configs, 'utf-8') : null

  return { readmeContent, configContent }
}

/**
 * Call Claude CLI with a prompt.
 */
function askClaude(prompt) {
  return new Promise((res, rej) => {
    const proc = spawn('claude', ['-p', '-'], { timeout: 180000 })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', d => { stdout += d })
    proc.stderr.on('data', d => { stderr += d })
    proc.on('close', code => {
      if (code !== 0) rej(new Error(`Claude CLI failed (exit ${code}): ${stderr.slice(0, 200)}`))
      else res(stdout.trim())
    })
    proc.on('error', e => rej(new Error(`Claude CLI failed: ${e.message}`)))
    proc.stdin.write(prompt)
    proc.stdin.end()
  })
}

/**
 * Analyze a repository and return structured analysis.
 */
export async function analyzeRepo(repoDir) {
  console.log(`  Scanning ${repoDir}...`)
  const files = walkTree(repoDir, repoDir)
  const stats = getStats(files)
  const tree = buildCondensedTree(files)
  const { readmeContent, configContent } = readRepoMeta(repoDir)
  const repoName = repoDir.split('/').pop()

  console.log(`  Found ${stats.totalFiles} files`)
  console.log(`  Analyzing architecture with Claude...`)

  const prompt = repoArchitecturePrompt(repoName, tree, readmeContent, configContent)
  const result = await askClaude(prompt)

  return {
    repoName,
    tree,
    stats,
    readmeContent,
    configContent,
    architectureYaml: result,
  }
}

/**
 * Read key files from a repo for lesson content generation.
 * Returns content truncated to maxLines per file.
 */
export function readKeyFiles(repoDir, fileList, maxLines = 2000) {
  const contents = []
  for (const filePath of fileList) {
    const full = join(repoDir, filePath)
    if (!existsSync(full)) continue
    try {
      const content = readFileSync(full, 'utf-8')
      const lines = content.split('\n').slice(0, maxLines)
      const truncated = lines.length < content.split('\n').length
      contents.push(`### ${filePath}${truncated ? ` (first ${maxLines} lines)` : ''}\n\`\`\`\n${lines.join('\n')}\n\`\`\``)
    } catch { /* skip unreadable */ }
  }
  return contents.join('\n\n')
}
