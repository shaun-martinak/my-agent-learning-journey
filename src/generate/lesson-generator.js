/**
 * Lesson generator — Stage 2: generate lesson markdown from course plan.
 *
 * Designed for reliability:
 * - Each lesson is independent — one failure doesn't block the rest
 * - Existing files are skipped (resume-safe)
 * - Validation retries use a focused prompt, not the full original + feedback
 * - All Claude calls pipe via stdin (no argument length limits)
 */

import { readFileSync, writeFileSync, existsSync } from 'fs'
import { join, resolve } from 'path'
import { spawn } from 'child_process'
import YAML from 'yaml'
import chalk from 'chalk'
import { lessonGenerationPrompt, lessonValidationPrompt, resolveVoice } from './prompts.js'
import { readKeyFiles } from './repo-analyzer.js'

function askClaude(prompt, timeoutMs = 300000) {
  return new Promise((res, rej) => {
    const proc = spawn('claude', ['-p', '-'], { timeout: timeoutMs })
    let stdout = ''
    let stderr = ''
    proc.stdout.on('data', d => { stdout += d })
    proc.stderr.on('data', d => { stderr += d })
    proc.on('close', code => {
      if (code !== 0) rej(new Error(`Claude CLI exited ${code}: ${stderr.slice(0, 200)}`))
      else res(stdout.trim())
    })
    proc.on('error', e => rej(new Error(`Claude CLI error: ${e.message}`)))
    proc.stdin.write(prompt)
    proc.stdin.end()
  })
}

/**
 * Generate a single lesson. Returns { success, file, error }.
 */
async function generateOneLesson(lesson, manifest, lessonsDir, voiceConfig, repoDir, isRepo, force) {
  const outFile = join(lessonsDir, lesson.file)
  const tag = `[${lesson.number}/${manifest.lessons.length}]`

  if (existsSync(outFile) && !force) {
    console.log(chalk.dim(`  ${tag} ${lesson.title} — exists, skipping`))
    return { status: 'skipped' }
  }

  console.log(chalk.bold(`  ${tag} Generating: ${lesson.title}`))

  // Read key files for repo-based courses
  let keyFilesContent = null
  if (isRepo && repoDir && lesson.key_files?.length) {
    try {
      keyFilesContent = readKeyFiles(repoDir, lesson.key_files)
    } catch (e) {
      console.log(chalk.yellow(`    Warning: couldn't read key files: ${e.message}`))
    }
  }

  // Generate lesson content
  const prompt = lessonGenerationPrompt(lesson, manifest.meta, voiceConfig, keyFilesContent)
  let content
  try {
    content = await askClaude(prompt)
  } catch (e) {
    console.error(chalk.red(`    Generation failed: ${e.message}`))
    return { status: 'failed', error: e.message }
  }

  // Quick sanity check — did we get something substantial?
  if (!content || content.length < 500) {
    console.error(chalk.red(`    Output too short (${content?.length || 0} chars), skipping validation`))
    return { status: 'failed', error: 'Output too short' }
  }

  // Validate (non-blocking — if validation itself fails, we accept the content)
  let validationResult = 'PASS'
  try {
    console.log(chalk.dim('    Validating...'))
    validationResult = await askClaude(lessonValidationPrompt(content), 60000)
  } catch {
    validationResult = 'PASS' // validation call failed, accept the content
  }

  if (validationResult.startsWith('FAIL')) {
    console.log(chalk.yellow(`    Validation: ${validationResult.slice(0, 120)}`))

    // Retry with a focused, SHORT prompt — just ask to complete the missing sections
    const retryPrompt = `Complete this lesson. It was flagged as incomplete: ${validationResult.slice(0, 200)}

Write the COMPLETE lesson for:
# Lesson ${lesson.number}: ${lesson.title} — ${lesson.subtitle}

Include ALL 10 sections: OPENING HOOK, CONCEPTUAL FOUNDATION, DEEP DIVE, DESIGN PATTERNS CATALOG, BEST PRACTICES DERIVED, NON-TECHNICAL TRANSLATION, CONNECTIONS, DISCUSSION QUESTIONS, HANDS-ON EXERCISE, KEY TAKEAWAYS.

Topic: ${lesson.title} — ${lesson.subtitle}
Course: ${manifest.meta.title}
${keyFilesContent ? `\nKey source files:\n${keyFilesContent.slice(0, 3000)}` : ''}

Aim for 3000-5000 words. Be thorough and specific.`

    try {
      console.log(chalk.dim('    Retrying with focused prompt...'))
      const retryContent = await askClaude(retryPrompt)
      if (retryContent && retryContent.length > content.length) {
        content = retryContent
        console.log(chalk.dim('    Retry produced longer content, using it.'))
      } else {
        console.log(chalk.dim('    Retry didn\'t improve, keeping original.'))
      }
    } catch (e) {
      console.log(chalk.dim(`    Retry failed (${e.message}), keeping original.`))
    }
  } else {
    console.log(chalk.dim('    Validation: PASS'))
  }

  // Write the lesson file
  writeFileSync(outFile, content, 'utf-8')
  const wordCount = content.split(/\s+/).length
  console.log(chalk.green(`    Saved: ${lesson.file} (${wordCount} words)`))
  return { status: 'generated' }
}

/**
 * Generate lesson content for a course.
 */
export async function generateLessons(opts) {
  const { courseDir, lesson: singleLesson, all, force } = opts

  const manifestPath = join(courseDir, 'course.yaml')
  if (!existsSync(manifestPath)) {
    console.error(chalk.red(`No course.yaml found in ${courseDir}`))
    process.exit(1)
  }

  const manifest = YAML.parse(readFileSync(manifestPath, 'utf-8'))
  const lessonsDir = join(courseDir, 'lessons')

  // Determine which lessons to generate
  let lessonsToGenerate = manifest.lessons || []
  if (singleLesson) {
    lessonsToGenerate = lessonsToGenerate.filter(l => l.number === singleLesson)
    if (!lessonsToGenerate.length) {
      console.error(chalk.red(`Lesson ${singleLesson} not found in course manifest`))
      process.exit(1)
    }
  }

  const voiceConfig = manifest.voice || { style: 'default', custom_voice: null }
  const isRepo = manifest.meta.source_type === 'repo'
  const rawRepoDir = manifest.meta.source_path
  const repoDir = rawRepoDir ? (rawRepoDir.startsWith('/') ? rawRepoDir : resolve(courseDir, rawRepoDir)) : null

  console.log(chalk.bold(`\n  Generating ${lessonsToGenerate.length} lesson(s) for: ${manifest.meta.title}`))
  console.log(chalk.dim(`  Voice: ${voiceConfig.custom_voice ? 'custom' : voiceConfig.style}`))
  console.log(chalk.dim(`  Each lesson takes 1-3 minutes. Progress is saved — safe to interrupt and resume.`))
  console.log()

  let generated = 0
  let skipped = 0
  let failed = 0
  const failures = []

  for (const lesson of lessonsToGenerate) {
    try {
      const result = await generateOneLesson(lesson, manifest, lessonsDir, voiceConfig, repoDir, isRepo, force)
      if (result.status === 'generated') generated++
      else if (result.status === 'skipped') skipped++
      else {
        failed++
        failures.push({ number: lesson.number, title: lesson.title, error: result.error })
      }
    } catch (e) {
      // Catch-all — this lesson failed but we continue to the next
      console.error(chalk.red(`    Unexpected error: ${e.message}`))
      failed++
      failures.push({ number: lesson.number, title: lesson.title, error: e.message })
    }
  }

  console.log()
  console.log(chalk.bold('  Summary:'))
  console.log(`    Generated: ${generated}`)
  if (skipped) console.log(`    Skipped:   ${skipped} (use --force to overwrite)`)
  if (failed) {
    console.log(chalk.red(`    Failed:    ${failed}`))
    for (const f of failures) {
      console.log(chalk.red(`      Lesson ${f.number}: ${f.title} — ${f.error}`))
    }
    console.log()
    console.log(chalk.dim('  Re-run to retry failed lessons (existing files are skipped automatically).'))
    console.log(chalk.dim('  Or retry a specific lesson: codelearn generate lessons <dir> --lesson N --force'))
  }
  console.log()

  if (generated > 0 || skipped > 0) {
    console.log(chalk.dim(`  Run the course: codelearn run ${manifest.meta.slug}`))
    console.log()
  }
}
