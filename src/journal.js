/**
 * Journal CRUD — create, read, update the course journal markdown file.
 */

import { readFileSync, writeFileSync, renameSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'

export function findJournals(cwd, slug) {
  const prefix = slug ? `${slug}-journal-` : 'journal-'
  // Legacy clauding-journal- files only match for claude-code slug (the course that created them)
  const matchLegacy = !slug || slug === 'claude-code'
  const legacyPrefix = 'clauding-journal-'
  try {
    return readdirSync(cwd)
      .filter(f => {
        if (!f.endsWith('.md') || f.includes('-backup-')) return false
        if (f.startsWith(prefix)) return true
        if (matchLegacy && f.startsWith(legacyPrefix)) return true
        return false
      })
      .map(f => join(cwd, f))
  } catch { return [] }
}

export function readJournal(path) {
  try {
    const content = readFileSync(path, 'utf-8')
    const fmMatch = content.match(/^---\n([\s\S]*?)\n---/)
    if (!fmMatch) return null

    const fm = {}
    for (const line of fmMatch[1].split('\n')) {
      const i = line.indexOf(':')
      if (i === -1) continue
      const key = line.slice(0, i).trim()
      let val = line.slice(i + 1).trim()
      if (val.startsWith('[') && val.endsWith(']')) {
        val = val.slice(1, -1).split(',').map(s => s.trim()).filter(Boolean).map(Number)
      } else if (/^\d+$/.test(val)) {
        val = Number(val)
      }
      fm[key] = val
    }

    const kebab = path.split('/').pop()
      .replace(/^[a-z-]+-journal-/, '')  // strip any slug-journal- prefix
      .replace('.md', '')

    // Extract notes
    const notes = {}
    const notesSection = content.split('## Notes')[1]
    if (notesSection) {
      let cur = 0
      for (const line of notesSection.split('\n')) {
        const m = line.match(/^### Lesson (\d+)/)
        if (m) { cur = Number(m[1]); continue }
        if (cur && line.startsWith('- ')) {
          if (!notes[cur]) notes[cur] = []
          notes[cur].push(line.slice(2).trim())
        }
      }
    }

    const learnerProfile = (fm['learning-style'] && fm['experience-level'] && fm['course-goal'])
      ? { style: fm['learning-style'], experience: fm['experience-level'], goal: fm['course-goal'] }
      : null

    // Extract bookmarks
    const bookmarks = []
    const bookmarksSection = content.split('## Bookmarks')[1]
    if (bookmarksSection) {
      const bookmarkEnd = bookmarksSection.indexOf('\n## ')
      const bookmarkText = bookmarkEnd > -1 ? bookmarksSection.slice(0, bookmarkEnd) : bookmarksSection
      for (const line of bookmarkText.split('\n')) {
        const m = line.match(/^- Lesson (\d+), Section (\d+): (.+)/)
        if (m) {
          bookmarks.push({ lessonNum: Number(m[1]), sectionIdx: Number(m[2]), sectionTitle: m[3].trim(), timestamp: '' })
        }
      }
    }

    return {
      user: { name: fm.student || 'Student', email: fm.email || '', kebabName: kebab },
      completed: new Set(Array.isArray(fm['completed-lessons']) ? fm['completed-lessons'] : []),
      currentLesson: fm['current-lesson'] || 0,
      currentSection: fm['current-section'] || 0,
      timeSpent: fm['time-spent-minutes'] || 0,
      notes,
      bookmarks,
      learnerProfile,
      mainPalette: fm['main-palette'] || null,
      sqPalette: fm['sidequest-palette'] || null,
    }
  } catch { return null }
}

export function writeJournal(path, user, state, courseConfig) {
  const completed = Array.from(state.completed).sort((a, b) => a - b)
  let totalNotes = 0
  for (const arr of Object.values(state.notes || {})) totalNotes += arr.length

  const courseTitle = courseConfig?.title || 'Course'
  const lessons = courseConfig?.lessons || []

  const profile = state.learnerProfile || {}
  const lines = [
    '---',
    `student: ${user.name}`,
    `email: ${user.email}`,
    `started: ${state.started || new Date().toISOString()}`,
    `last-session: ${new Date().toISOString()}`,
    `completed-lessons: [${completed.join(', ')}]`,
    `current-lesson: ${state.currentLesson || 0}`,
    `current-section: ${state.currentSection || 0}`,
    `total-sidequests: ${(state.sidequests || []).length}`,
    `total-notes: ${totalNotes}`,
    `time-spent-minutes: ${state.timeSpent || 0}`,
    `learning-style: ${profile.style || ''}`,
    `experience-level: ${profile.experience || ''}`,
    `course-goal: ${profile.goal || ''}`,
    `main-palette: ${state.mainPalette || 'Scholar'}`,
    `sidequest-palette: ${state.sqPalette || 'Sidequest'}`,
    '---',
    '',
    `# ${courseTitle} Journal: ${user.name}`,
    '',
    '## Progress',
  ]

  const sqLessons = new Set((state.sidequests || []).map(s => s.to))
  for (const lesson of lessons) {
    const done = state.completed.has(lesson.number)
    const cur = lesson.number === state.currentLesson && !done
    const sq = sqLessons.has(lesson.number) && done
    let line = `- [${done ? 'x' : ' '}] Lesson ${lesson.number}: ${lesson.title}`
    if (done) line += ' *(completed)*'
    else if (cur) line += ` *(in progress — section ${(state.currentSection || 0) + 1})*`
    if (sq) line += ' **SIDEQUEST**'
    lines.push(line)
  }

  lines.push('', '## Sidequests')
  if (!(state.sidequests || []).length) {
    lines.push('*No sidequests yet*')
  } else {
    for (const sq of state.sidequests) {
      const target = sq.to === 0 ? 'free exploration' : `Lesson ${sq.to}`
      let line = `- **${sq.timestamp.slice(0, 16).replace('T', ' ')}** — From Lesson ${sq.from} → ${target} *(${sq.reason})*`
      if (sq.takeaway) line += `\n  > **Takeaway:** ${sq.takeaway}`
      lines.push(line)
    }
  }

  lines.push('', '## Notes')
  const noteKeys = Object.keys(state.notes || {}).map(Number).sort((a, b) => a - b)
  if (!noteKeys.length) {
    lines.push('*No notes yet*')
  } else {
    for (const num of noteKeys) {
      const arr = state.notes[num]
      if (!arr || !arr.length) continue
      const meta = lessons[num - 1]
      lines.push('', `### Lesson ${num}${meta ? `: ${meta.title}` : ''}`)
      for (const note of arr) lines.push(`- ${note}`)
    }
  }

  // Bookmarks
  lines.push('', '## Bookmarks')
  const bms = state.bookmarks || []
  if (!bms.length) {
    lines.push('*No bookmarks yet — press b during a lesson to bookmark a section.*')
  } else {
    for (const bm of bms) {
      const meta = lessons[bm.lessonNum - 1]
      lines.push(`- Lesson ${bm.lessonNum}, Section ${bm.sectionIdx}: ${bm.sectionTitle}`)
    }
  }

  // Guide Q&A
  lines.push('', '## Guide Q&A')
  const qaKeys = Object.keys(state.guideHistory || {}).map(Number).sort((a, b) => a - b)
  if (!qaKeys.length) {
    lines.push('*No questions asked yet — press a during a lesson to ask your guide!*')
  } else {
    for (const num of qaKeys) {
      const arr = state.guideHistory[num]
      if (!arr || !arr.length) continue
      const meta = lessons[num - 1]
      lines.push('', `### Lesson ${num}${meta ? `: ${meta.title}` : ''}`)
      for (const qa of arr) {
        lines.push(`- **Q:** ${qa.q}`)
        lines.push(`  **A:** ${qa.a.replace(/\n/g, ' ').slice(0, 300)}`)
      }
    }
  }

  lines.push('')
  writeFileSync(path, lines.join('\n'), 'utf-8')
}

export function backupJournal(path) {
  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  const backup = path.replace('.md', `-backup-${ts}.md`)
  renameSync(path, backup)
  return backup
}
