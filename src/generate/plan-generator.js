/**
 * Plan generator — Stage 1 orchestrator.
 * Analyzes a repo or topic and produces a course.yaml manifest.
 */

import { mkdirSync, writeFileSync, existsSync, rmSync } from 'fs'
import { join, resolve } from 'path'
import { execSync, spawn } from 'child_process'
import YAML from 'yaml'
import chalk from 'chalk'
import { analyzeRepo } from './repo-analyzer.js'
import { researchTopic } from './topic-researcher.js'
import { planRefinementPrompt, resolveVoice } from './prompts.js'

/**
 * Validate a parsed course manifest has all required fields.
 * Returns array of error strings (empty = valid).
 */
function validateManifest(manifest) {
  const errors = []
  if (!manifest.meta) errors.push('Missing "meta" section')
  else {
    if (!manifest.meta.title) errors.push('Missing meta.title')
    if (!manifest.meta.slug) errors.push('Missing meta.slug')
  }
  if (!manifest.modules || !Array.isArray(manifest.modules) || manifest.modules.length === 0)
    errors.push('Missing or empty "modules" array')
  if (!manifest.lessons || !Array.isArray(manifest.lessons) || manifest.lessons.length === 0)
    errors.push('Missing or empty "lessons" array')
  else {
    for (const l of manifest.lessons) {
      if (!l.number) errors.push(`Lesson missing "number" field: ${JSON.stringify(l).slice(0, 60)}`)
      if (!l.title) errors.push(`Lesson missing "title" field: lesson ${l.number}`)
      if (!l.file) errors.push(`Lesson missing "file" field: lesson ${l.number}`)
    }
  }
  if (!manifest.survey || !Array.isArray(manifest.survey))
    errors.push('Missing or invalid "survey" array')
  if (!manifest.guide_system_prompt)
    errors.push('Missing "guide_system_prompt"')
  return errors
}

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

function stripCodeFences(text) {
  let cleaned = text.replace(/^```ya?ml\s*/im, '').replace(/\s*```\s*$/m, '').trim()
  // If Claude returned commentary before the YAML, extract the YAML portion
  // Look for the first line that looks like a YAML key (e.g., "version:", "meta:")
  const lines = cleaned.split('\n')
  const yamlStart = lines.findIndex(l => /^[a-z_]+:\s*/i.test(l.trim()))
  if (yamlStart > 0) {
    cleaned = lines.slice(yamlStart).join('\n')
  }
  // Strip any trailing commentary after the YAML ends
  // YAML docs end when we see a line that's clearly not YAML (no indent, no key:, no list marker)
  return cleaned.trim()
}

/**
 * Generate a lesson plan from options.
 */
export async function generatePlan(opts) {
  const { repo, git, topic, lessons, modules, output, title, voice } = opts

  if (!repo && !git && !topic) {
    console.error(chalk.red('Must specify one of: --repo, --git, or --topic'))
    process.exit(1)
  }

  const voiceConfig = voice
    ? (voice === 'default' || voice === 'academic' || voice === 'conversational' || voice === 'technical' || voice === 'socratic'
        ? { style: voice, custom_voice: null }
        : { style: 'custom', custom_voice: voice })
    : { style: 'default', custom_voice: null }

  let courseYaml

  if (topic) {
    // Topic-based course
    console.log(chalk.bold('\n  Generating course plan for topic...'))
    const rawYaml = await researchTopic(topic, lessons, modules, voiceConfig)
    courseYaml = rawYaml
  } else {
    // Repo-based course
    let repoDir = resolve(repo)
    if (git) {
      // Clone to temp location
      const tmpDir = join(process.env.HOME || '~', '.codelearn', 'tmp', `repo-${Date.now()}`)
      mkdirSync(tmpDir, { recursive: true })
      console.log(chalk.dim(`  Cloning ${git}...`))
      execSync(`git clone --depth 1 "${git}" "${tmpDir}"`, { stdio: 'pipe' })
      repoDir = tmpDir
    }

    console.log(chalk.bold('\n  Analyzing repository...'))
    const analysis = await analyzeRepo(repoDir)

    // Build course YAML from repo analysis
    // The architecture analysis returns YAML with subsystems, learning order, etc.
    // We need to transform that into a full course manifest
    console.log('  Building course structure from analysis...')

    const buildPrompt = `You have analyzed a repository and produced this architecture analysis:

${analysis.architectureYaml}

Repository: ${analysis.repoName}
File statistics: ${analysis.stats.totalFiles} files

Now produce a COMPLETE course.yaml manifest for a ${lessons}-lesson course about this codebase.
Follow the exact same YAML schema as a topic-based course, but with source_type: "repo" and
source_path set to the repo location. Include key_files arrays for each lesson pointing to
actual files from the repository.

WRITING STYLE:
${resolveVoice(voiceConfig)}

The survey questions should be specific to THIS codebase and its domain.
The guide_system_prompt should mention the specific project.
Use {title} and {subtitle} as literal tokens in the guide prompt.

Output ONLY the YAML. No commentary, no code fences.`

    courseYaml = await askClaude(buildPrompt)
    courseYaml = stripCodeFences(courseYaml)

    // Inject source_path — use the original repo path (not temp clone)
    const sourcePath = repo || git
    if (!courseYaml.includes('source_path:')) {
      courseYaml = courseYaml.replace(
        /source_type:\s*"repo"/,
        `source_type: "repo"\n  source_path: "${sourcePath}"`
      )
    }

    // Clean up temp clone
    if (git && repoDir.includes('.codelearn/tmp/')) {
      try {
        rmSync(repoDir, { recursive: true, force: true })
        console.log(chalk.dim('  Cleaned up temp clone.'))
      } catch { /* non-fatal */ }
    }
  }

  // Refinement pass
  console.log('  Refining for pedagogical quality...')
  let refined
  try {
    refined = await askClaude(planRefinementPrompt(courseYaml))
    const refinedClean = stripCodeFences(refined)
    // Only use the refined version if it actually parses as YAML
    YAML.parse(refinedClean)
    courseYaml = refinedClean
  } catch (e) {
    console.log(chalk.yellow('  Refinement returned non-YAML, using pre-refinement version'))
  }

  // Parse to validate and add missing fields
  let manifest
  try {
    manifest = YAML.parse(courseYaml)
  } catch (e) {
    // Try stripping code fences and any remaining commentary
    const cleaned = courseYaml.split('\n')
      .filter(l => !l.startsWith('```') && !l.startsWith('The ') && !l.startsWith('I ') && !l.startsWith('Here'))
      .join('\n')
    try {
      manifest = YAML.parse(cleaned)
    } catch (e2) {
      console.error(chalk.red(`  YAML parse failed: ${e2.message}`))
      console.error(chalk.dim('  First 500 chars of output:'))
      console.error(chalk.dim(courseYaml.slice(0, 500)))
      process.exit(1)
    }
  }

  // Ensure version and required fields
  manifest.version = 1
  if (!manifest.meta) manifest.meta = {}
  manifest.meta.created = new Date().toISOString()
  manifest.meta.author = manifest.meta.author || 'Generated by codelearn'
  if (title) manifest.meta.title = title

  // Ensure voice config is saved
  manifest.voice = voiceConfig

  // Schema validation — catch structural problems before writing to disk
  const validationErrors = validateManifest(manifest)
  if (validationErrors.length > 0) {
    console.error(chalk.red('\n  Course manifest validation failed:'))
    for (const err of validationErrors) {
      console.error(chalk.red(`    - ${err}`))
    }
    console.error(chalk.dim('\n  This usually means Claude returned incomplete YAML.'))
    console.error(chalk.dim('  Try running the command again.'))
    process.exit(1)
  }

  // Determine output directory
  const slug = manifest.meta.slug || 'untitled-course'
  const outDir = output ? resolve(output) : join(process.env.HOME || '~', '.codelearn', 'courses', slug)
  mkdirSync(outDir, { recursive: true })
  mkdirSync(join(outDir, 'lessons'), { recursive: true })

  // Write course.yaml
  const yamlStr = YAML.stringify(manifest, { lineWidth: 120 })
  writeFileSync(join(outDir, 'course.yaml'), yamlStr, 'utf-8')

  // Write human-readable LESSON-PLAN.md
  const planMd = buildLessonPlanMd(manifest)
  writeFileSync(join(outDir, 'LESSON-PLAN.md'), planMd, 'utf-8')

  console.log(chalk.green(`\n  Course plan generated!`))
  console.log(`  Output: ${outDir}`)
  console.log(`  Slug:   ${slug}`)
  console.log(`  Lessons: ${manifest.lessons?.length || 0}`)
  console.log(`  Modules: ${manifest.modules?.length || 0}`)
  console.log()
  console.log(chalk.dim('  Next step: codelearn generate lessons ' + outDir + ' --all'))
  console.log()
}

/**
 * Build a human-readable LESSON-PLAN.md from the manifest.
 */
function buildLessonPlanMd(manifest) {
  const m = manifest.meta
  const lines = [
    `# ${m.title}`,
    `### ${m.subtitle || ''}`,
    '',
    m.description || '',
    '',
    `**Source:** ${m.source_type === 'repo' ? m.source_path : m.source_topic}`,
    `**Generated:** ${m.created}`,
    '',
    '---',
    '',
    '## Curriculum Overview',
    '',
    '| Module | Theme | Lessons |',
    '|--------|-------|---------|',
  ]

  for (const mod of manifest.modules || []) {
    lines.push(`| **${mod.numeral}** | ${mod.name} | ${mod.lessons.join(', ')} |`)
  }

  lines.push('', '---', '')

  for (const mod of manifest.modules || []) {
    lines.push(`## Module ${mod.numeral}: ${mod.name}`, '')
    for (const num of mod.lessons) {
      const lesson = (manifest.lessons || []).find(l => l.number === num)
      if (!lesson) continue
      lines.push(`### Lesson ${lesson.number}: ${lesson.title} — ${lesson.subtitle}`)
      if (lesson.core_question) lines.push(`**Core Question:** ${lesson.core_question}`)
      lines.push('')
      if (lesson.topics?.length) {
        lines.push('**Topics:**')
        for (const t of lesson.topics) lines.push(`- ${t}`)
        lines.push('')
      }
      if (lesson.best_practices?.length) {
        lines.push('**Best Practices:**')
        for (const bp of lesson.best_practices) lines.push(`- ${bp}`)
        lines.push('')
      }
      if (lesson.analogy) lines.push(`**Analogy:** ${lesson.analogy}`, '')
      lines.push('---', '')
    }
  }

  return lines.join('\n')
}

/**
 * Quickstart — interactive zero-friction course generation.
 */
export async function quickstart() {
  const readline = await import('readline')
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const ask = (q) => new Promise(r => rl.question(q, r))

  console.log(chalk.bold('\n  Codelearn Quickstart'))
  console.log(chalk.dim('  Generate a course on any topic and start learning immediately.\n'))

  const topic = await ask(chalk.bold('  What do you want to learn about? '))
  if (!topic.trim()) {
    console.log(chalk.red('  No topic provided.'))
    rl.close()
    return
  }

  const lessonsStr = await ask(chalk.dim('  How many lessons? (default: 12) '))
  const numLessons = Number(lessonsStr) || 12

  const voiceStr = await ask(chalk.dim('  Writing style? (default/academic/conversational/technical/socratic, or custom text) '))
  rl.close()

  const voiceConfig = voiceStr.trim()
    ? (['default', 'academic', 'conversational', 'technical', 'socratic'].includes(voiceStr.trim())
        ? { style: voiceStr.trim(), custom_voice: null }
        : { style: 'custom', custom_voice: voiceStr.trim() })
    : { style: 'default', custom_voice: null }

  console.log()

  // Stage 1: Generate plan
  await generatePlan({
    topic: topic.trim(),
    lessons: numLessons,
    modules: 0,
    voice: voiceConfig.custom_voice || voiceConfig.style,
  })

  // Find the generated course directory
  const { readdirSync } = await import('fs')
  const { join: pathJoin } = await import('path')
  const userDir = pathJoin(process.env.HOME || '~', '.codelearn', 'courses')
  const dirs = readdirSync(userDir, { withFileTypes: true })
    .filter(d => d.isDirectory())
    .map(d => ({ name: d.name, path: pathJoin(userDir, d.name) }))
    .sort((a, b) => b.name.localeCompare(a.name))

  if (!dirs.length) {
    console.error(chalk.red('  Failed to find generated course.'))
    return
  }
  const courseDir = dirs[0].path

  // Stage 2: Generate lessons
  console.log(chalk.bold('\n  Generating lesson content...'))
  const { generateLessons } = await import('./lesson-generator.js')
  await generateLessons({ courseDir, all: true, force: false })

  // Stage 3: Run
  console.log(chalk.green('\n  Course ready! Launching...\n'))
  const { loadCourse } = await import('../course-loader.js')
  const course = loadCourse(courseDir)
  const React = await import('react')
  const { render } = await import('ink')
  const { default: App } = await import('../app.js')
  render(React.createElement(App, { cwd: process.cwd(), userOverride: null, course }))
}
