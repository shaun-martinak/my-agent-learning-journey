/**
 * Prompt templates for course generation.
 * All user-facing content generation injects the voice directive.
 */

// ---------------------------------------------------------------------------
// Voice presets
// ---------------------------------------------------------------------------

const VOICE_DEFAULT = `Write like a brilliant friend explaining something over coffee. Be direct, specific,
and genuinely interesting — never promotional, never corporate, never "AI-sounding."

Rules:
- Lead with the interesting part. Don't warm up.
- Use concrete examples instead of abstract descriptions.
- Short sentences for impact. Longer ones only when the idea needs room to breathe.
- Say "you" and "we" naturally. Never say "Let's dive in" or "In this lesson, we will explore."
- Be honest about complexity — don't pretend hard things are easy.
- Use humor when it serves understanding, never as filler.
- Technical precision matters — don't sacrifice accuracy for accessibility.
- No superlatives. Nothing is "incredibly powerful" or "truly revolutionary."
- If you'd cringe reading it aloud, rewrite it.`

const VOICE_PRESETS = {
  default: VOICE_DEFAULT,
  academic: `Write in a formal academic tone. Use precise terminology and structured argumentation.
Reference prior work and established concepts. Suitable for university-level materials.
Avoid colloquialisms but remain clear. Favor rigor over entertainment.`,
  conversational: `Write like a podcast host who genuinely loves the topic. Use storytelling, personal anecdotes
(even hypothetical ones), and "imagine if..." scenarios. Casual tone, short paragraphs.
It's okay to be funny. It's not okay to be sloppy.`,
  technical: `Write in a dense, reference-style tone. Assume the reader has deep expertise.
Maximize information density. Minimize preamble. Use precise jargon without explanation.
Code-heavy. Table-friendly. No analogies unless they illuminate something non-obvious.`,
  socratic: `Teach through questions. Every section should begin with a question that makes the reader
think before revealing the answer. Use "What would happen if...?", "Why not just...?",
"What's wrong with this approach?" to guide reasoning. Let the reader discover insights.`,
}

export function resolveVoice(voiceConfig) {
  if (!voiceConfig) return VOICE_DEFAULT
  if (voiceConfig.custom_voice) return voiceConfig.custom_voice
  return VOICE_PRESETS[voiceConfig.style] || VOICE_DEFAULT
}

// ---------------------------------------------------------------------------
// Stage 1: Lesson plan generation
// ---------------------------------------------------------------------------

export function repoArchitecturePrompt(repoName, tree, readme, config) {
  return `You are analyzing a software repository to design an educational course about it.

REPOSITORY: ${repoName}

FILE TREE (condensed):
${tree}

${readme ? `README:\n${readme.slice(0, 4000)}` : 'No README found.'}

${config ? `CONFIG:\n${config.slice(0, 2000)}` : ''}

Analyze this repository and produce a YAML document with these keys:

description: (one paragraph — what this software does and why it matters)
subsystems:
  - name: (subsystem name)
    directories: [list of directories]
    key_files: [list of important files]
    concepts: [list of concepts this subsystem teaches]
learning_order: [ordered list of concept names, from foundational to advanced]
patterns: [list of design patterns observed]
audience: (who would benefit from a course on this codebase)

Output ONLY the YAML. No commentary.`
}

export function topicCoursePrompt(topic, numLessons, numModules, voice) {
  const voiceDirective = resolveVoice(voice)
  const modulesHint = numModules > 0
    ? `organized into exactly ${numModules} modules`
    : 'organized into a natural number of modules (3-6)'

  return `You are designing a comprehensive educational course on: "${topic}"

The course should have exactly ${numLessons} lessons, ${modulesHint}.

WRITING STYLE for all descriptions and text:
${voiceDirective}

Produce a YAML document matching this exact schema:

meta:
  title: (compelling course title — not generic)
  subtitle: (one-line elaboration)
  slug: (kebab-case, max 30 chars)
  description: (2-3 sentences)
  source_type: "topic"
  source_topic: "${topic}"

survey:
  - question: (question about learning preference — relevant to THIS topic)
    key: "style"
    choices:
      - { label: (option 1), value: (kebab-value) }
      - { label: (option 2), value: (kebab-value) }
      - { label: (option 3), value: (kebab-value) }
  - question: (question about experience level — relevant to THIS topic)
    key: "experience"
    choices: (3 choices)
  - question: (question about learning goal — relevant to THIS topic)
    key: "goal"
    choices: (3 choices)

learner_context:
  style:
    (value1): (context string for Claude — how to teach this type of learner)
    (value2): (...)
    (value3): (...)
  experience:
    (value1): (...)
    (value2): (...)
    (value3): (...)
  goal:
    (value1): (...)
    (value2): (...)
    (value3): (...)

modules:
  - number: 1
    numeral: "I"
    name: (MODULE NAME IN CAPS)
    lessons: [1, 2, ...]
  - ...

lessons:
  - number: 1
    title: (lesson title)
    subtitle: (one-line subtitle)
    module: 1
    file: (lesson-01-kebab-title.md)
    core_question: (one sentence — the question this lesson answers)
    topics: [3-7 key topics]
    best_practices: [2-4 practices]
    analogy: (a non-technical analogy for the core concept)
  - ...

guide_system_prompt: |
  You are an expert educator guiding a student through "{title}", a course on {subtitle}.
  (Write a 5-10 line system prompt specific to THIS course topic. Include output format rules for terminal display.)

IMPORTANT:
- Survey questions must be specific to "${topic}", not generic "how do you learn" questions
- Each lesson must build on previous ones
- Modules must be thematically coherent
- The guide_system_prompt must mention the specific subject matter
- Use {title} and {subtitle} as literal tokens — they'll be interpolated at runtime

Output ONLY the YAML. No commentary, no code fences.`
}

export function planRefinementPrompt(draftYaml) {
  return `Review this course plan for pedagogical quality:

${draftYaml}

Check:
1. Does each lesson build logically on the previous ones?
2. Are the modules thematically coherent (not arbitrary groupings)?
3. Are the survey questions specific to this topic (not generic learning-style questions)?
4. Is the guide_system_prompt specific enough to this course's subject matter?
5. Are the learner_context descriptions actionable (do they tell Claude HOW to teach differently)?
6. Does every lesson have a distinct core_question that isn't too similar to another lesson's?

If everything is good, output the YAML unchanged.
If there are issues, output the corrected YAML with the problems fixed.

Output ONLY the YAML. No commentary, no code fences.`
}

// ---------------------------------------------------------------------------
// Stage 2: Lesson content generation
// ---------------------------------------------------------------------------

export function lessonGenerationPrompt(lesson, courseMeta, voice, keyFilesContent) {
  const voiceDirective = resolveVoice(voice)
  const sourceSection = keyFilesContent
    ? `## Key Source Files\n${keyFilesContent}`
    : `## Source Material\nThis is a topic-based course (no specific codebase). Use your knowledge of ${courseMeta.source_topic || courseMeta.title} to provide:\n- Real-world code examples (create illustrative snippets)\n- References to well-known open-source implementations where relevant\n- Industry best practices and common pitfalls`

  return `You are a world-class educator creating a detailed lesson for a course called "${courseMeta.title}".

## Lesson Details
- Number: ${lesson.number}
- Title: ${lesson.title}
- Subtitle: ${lesson.subtitle}
- Core Question: ${lesson.core_question || 'Not specified'}
- Module: ${lesson.module}

${sourceSection}

## Topics to Cover
${(lesson.topics || []).map(t => `- ${t}`).join('\n')}

## Best Practices to Derive
${(lesson.best_practices || []).map(t => `- ${t}`).join('\n')}

## Suggested Analogy
${lesson.analogy || 'Choose an appropriate analogy'}

## WRITING STYLE (mandatory — follow precisely)
${voiceDirective}

## Structure (use these exact H2 headers)

Create the lesson with ALL of these sections as ## headers:

## 1. OPENING HOOK
2-3 paragraphs. Start with a compelling scenario, question, or observation that makes the reader care. Ground it in something concrete — a real problem, a surprising fact, a "what if" scenario.

## 2. CONCEPTUAL FOUNDATION
3-5 paragraphs. Core concepts at a high level. What problem does this solve? Why does it matter? What are the key abstractions? Define terms the reader will need.

## 3. DEEP DIVE
The bulk of the lesson. Walk through the subject matter in depth. For code-based courses, include file:line references and code snippets with explanations. For topic-based courses, use concrete examples and detailed analysis. Explain not just what, but why.

## 4. DESIGN PATTERNS CATALOG
List patterns observed or recommended. For each: name, where it applies, why it works, when to use it, when NOT to use it.

## 5. BEST PRACTICES DERIVED
5-10 actionable principles. Each should have: the principle itself, the evidence or reasoning, and how to apply it.

## 6. NON-TECHNICAL TRANSLATION
Explain the core insight of this lesson using an extended analogy. Make it accessible to someone with zero technical background. This section should be genuinely illuminating, not dumbed down.

## 7. CONNECTIONS
How does this connect to previous lessons? What does it set up for later? Where do similar patterns appear in other systems or domains?

## 8. DISCUSSION QUESTIONS
5 questions that would spark good conversation. Mix practical and philosophical. Avoid yes/no questions.

## 9. HANDS-ON EXERCISE
A concrete exercise the reader can do to internalize the concepts. Be specific about what to build, explore, or analyze.

## 10. KEY TAKEAWAYS
5-7 bullet points. The most important things to remember. Each should be one sentence that stands on its own.

IMPORTANT: This lesson must be thorough, detailed, and publishable-quality. Aim for 3000-5000 words. The content should be the kind of thing someone would pay for.

Output the lesson as markdown starting with:
# Lesson ${lesson.number}: ${lesson.title} — ${lesson.subtitle}`
}

export function lessonValidationPrompt(lessonContent) {
  return `Review this lesson for structural completeness and quality:

${lessonContent.slice(0, 3000)}

Check:
1. Does it have all 10 required sections (OPENING HOOK through KEY TAKEAWAYS)?
2. Is the opening hook genuinely engaging (not generic "in this lesson...")?
3. Does the deep dive have sufficient depth (not just surface-level)?
4. Are the best practices actionable (not just platitudes)?
5. Is the non-technical translation actually accessible?
6. Does it avoid AI-sounding language ("Let's dive in", "incredibly powerful", "In this lesson we will explore")?

Output exactly one line: PASS or FAIL: <specific issue>

No other text.`
}

export default {
  resolveVoice,
  repoArchitecturePrompt,
  topicCoursePrompt,
  planRefinementPrompt,
  lessonGenerationPrompt,
  lessonValidationPrompt,
}
