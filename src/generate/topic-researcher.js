/**
 * Topic researcher — generate course structure from a topic using Claude.
 */

import { spawn } from 'child_process'
import { topicCoursePrompt } from './prompts.js'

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
 * Generate a full course structure for a topic.
 * Returns raw YAML string for the course manifest.
 */
export async function researchTopic(topic, numLessons, numModules, voice) {
  console.log(`  Researching topic: "${topic}"`)
  console.log(`  Designing ${numLessons}-lesson course...`)

  const prompt = topicCoursePrompt(topic, numLessons, numModules, voice)
  const result = await askClaude(prompt)

  // Strip any code fences Claude might add despite instructions
  return result
    .replace(/^```ya?ml\s*/i, '')
    .replace(/\s*```\s*$/, '')
    .trim()
}
