import {injectable, BindingScope} from '@loopback/core';
import {repository} from '@loopback/repository';
import {HttpErrors} from '@loopback/rest';
import {CourseRepository, LessonRepository, ModuleRepository} from '../repositories';
import {normalizeLessonContent} from '../utils/lesson-content.util';

export interface AiTutorChatPayload {
  courseId: string;
  lessonId?: string;
  message: string;
  /** Focused topic from UI chips (BUG-022) */
  topic?: string;
  subject?: string;
  history?: {role: string; content: string}[];
}

@injectable({scope: BindingScope.TRANSIENT})
export class AiTutorService {
  constructor(
    @repository(CourseRepository)
    public courseRepo: CourseRepository,
    @repository(LessonRepository)
    public lessonRepo: LessonRepository,
    @repository(ModuleRepository)
    public moduleRepo: ModuleRepository,
  ) {}

  // ── Study material grounding ────────────────────────────────────────────

  private static readonly MAX_MATERIAL_CHARS = 7000;

  private toLines(v: unknown): string[] {
    if (v == null) return [];
    if (typeof v === 'string') return v.trim() ? [v.trim()] : [];
    if (Array.isArray(v)) return v.flatMap(x => this.toLines(x));
    if (typeof v === 'object') {
      const o = v as Record<string, unknown>;
      if (typeof o.term === 'string') {
        return [`${o.term}${typeof o.definition === 'string' ? `: ${o.definition}` : ''}`];
      }
      return Object.values(o).flatMap(x => this.toLines(x));
    }
    return [];
  }

  /**
   * Labeled lines of what the student is studying: the module outline and the
   * lesson's own content. Assessment questions/answers are never included.
   */
  async buildStudyMaterial(courseId: string, lessonId?: string) {
    const sections: {label: string; text: string}[] = [];
    let moduleTitle: string | undefined;
    let lessonTitle: string | undefined;

    const lesson = lessonId
      ? await this.lessonRepo.findOne({where: {id: lessonId, courseId, isActive: true, isDeleted: false}})
      : null;
    const mod = lesson
      ? await this.moduleRepo.findOne({where: {id: lesson.moduleId, isActive: true, isDeleted: false}})
      : null;

    if (mod) {
      moduleTitle = mod.title;
      sections.push({label: 'Module', text: mod.title});
      if (mod.description) sections.push({label: 'Module overview', text: mod.description});
      const siblings = await this.lessonRepo.find({
        where: {moduleId: mod.id, isActive: true, isDeleted: false},
        order: ['orderIndex ASC'],
        fields: {title: true},
      });
      if (siblings.length) {
        sections.push({label: 'Module lessons', text: siblings.map(l => l.title).join('; ')});
      }
    }
    if (lesson) {
      lessonTitle = lesson.title;
      sections.push({label: 'Lesson', text: lesson.title});
      let raw: any = (lesson as any).content || null;
      if (!raw && lesson.externalUrl?.trim().startsWith('{')) {
        try {
          raw = JSON.parse(lesson.externalUrl);
        } catch {
          raw = null;
        }
      }
      const c: any = normalizeLessonContent(raw) || {};
      const add = (label: string, v: unknown) => {
        for (const text of this.toLines(v)) sections.push({label, text});
      };
      add('Focus', c.focus);
      add('Overview', c.overview);
      add('Objective', c.learningObjectives);
      add('Warm-up', c.warmUp);
      add('Lesson content', c.lessonContent);
      add('Vocabulary', c.vocabulary);
      add('Practice', c.practice);
      add('Assignment', c.assignment);
    }

    let total = 0;
    const kept = sections.filter(sec => {
      total += sec.text.length + sec.label.length + 4;
      return total <= AiTutorService.MAX_MATERIAL_CHARS;
    });
    return {sections: kept, moduleTitle, lessonTitle};
  }

  private static readonly STOP = new Set(
    'the a an and or of to in on for with is are was were be been what why how when which who can could would should do does did this that these those it its my me i you your about from as at by not no yes please explain tell give show mean means'.split(
      ' ',
    ),
  );

  private tokens(text: string): string[] {
    return (text.toLowerCase().match(/[a-z0-9]{3,}/g) || []).filter(t => !AiTutorService.STOP.has(t));
  }

  /** Answer from the material itself: the best-matching lines for the question. */
  private groundedReply(
    question: string,
    material: {sections: {label: string; text: string}[]; lessonTitle?: string; moduleTitle?: string},
  ) {
    const q = new Set(this.tokens(question));
    const scored = material.sections
      .filter(sec => !['Module', 'Lesson', 'Module lessons'].includes(sec.label))
      .map(sec => {
        const toks = this.tokens(sec.text);
        const hits = toks.filter(t => q.has(t)).length;
        return {sec, score: hits / Math.sqrt(toks.length || 1)};
      })
      .filter(x => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, 4);

    const where = material.lessonTitle
      ? `**${material.lessonTitle}**${material.moduleTitle ? ` (${material.moduleTitle})` : ''}`
      : 'this course';
    const vocab = material.sections.filter(s => s.label === 'Vocabulary').slice(0, 2);
    const objectives = material.sections.filter(s => s.label === 'Objective').slice(0, 2);
    const suggestions = [
      ...vocab.map(v => `What does "${v.text.split(':')[0]}" mean in this lesson?`),
      ...objectives.map(o => `Can you explain: ${o.text.replace(/\.$/, '')}?`),
    ].slice(0, 3);

    if (scored.length === 0) {
      return {
        reply:
          `I couldn't find that in the material for ${where}.\n\n` +
          `Try asking about a term or idea from this lesson, or re-read the study material and tell me which line is unclear.`,
        suggestedQuestions: suggestions,
        grounded: false,
      };
    }
    const lines = scored.map(x => `- **${x.sec.label}:** ${x.sec.text}`).join('\n');
    return {
      reply:
        `Here is what ${where} says about that:\n\n${lines}\n\n` +
        `Which part is still unclear? Tell me what you understood so far and I'll build from there.`,
      suggestedQuestions: suggestions,
      grounded: true,
    };
  }

  /** Ask the streaming LLM chatbot service (if configured), with the material as context. */
  private async askChatbot(opts: {
    tier: 'junior' | 'senior';
    message: string;
    history: {role: string; content: string}[];
    context: Record<string, unknown>;
    authHeader?: string;
  }): Promise<string | null> {
    const base = process.env.CHATBOT_API_URL?.trim().replace(/\/$/, '');
    if (!base) return null;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 30000);
    try {
      const res = await fetch(`${base}/chat/${opts.tier}-tutor`, {
        method: 'POST',
        signal: ctrl.signal,
        headers: {
          'Content-Type': 'application/json',
          ...(opts.authHeader ? {Authorization: opts.authHeader} : {}),
        },
        body: JSON.stringify({message: opts.message, history: opts.history, context: opts.context}),
      });
      if (!res.ok) return null;
      const text = (await res.text()).trim();
      return text || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Interactive Socratic 1-on-1 AI Tutor response grounded in course curriculum
   */
  async getTutorReply(userId: string, payload: AiTutorChatPayload, authHeader?: string) {
    const course = await this.courseRepo.findOne({
      where: {id: payload.courseId, isActive: true, isDeleted: false},
      include: ['subject', 'gradeLevel'],
    });

    if (!course) {
      throw new HttpErrors.NotFound(`Course with ID '${payload.courseId}' not found.`);
    }

    const subjectLabel =
      payload.subject?.trim() ||
      (course as any).subject?.label ||
      'General';

    let lessonTopic =
      payload.topic?.trim() ||
      'Course Concepts & Fundamentals';
    if (payload.lessonId) {
      const lesson = await this.lessonRepo.findOne({
        where: {id: payload.lessonId, isActive: true, isDeleted: false},
      });
      if (lesson) {
        lessonTopic = lesson.title;
      }
    }

    // Prefer topic/subject from the message tags when FE embeds them
    const tagged = this.parseMessageTags(payload.message);
    if (tagged.topic) lessonTopic = tagged.topic;
    if (tagged.subject) {
      // keep explicit subject for context; course title may be unrelated (BUG-022)
    }
    const effectiveSubject = tagged.subject || subjectLabel;
    const userQuery = (tagged.cleanMessage || payload.message).toLowerCase();
    const displayQuestion = tagged.cleanMessage || payload.message;

    let reply = '';
    let suggestedQuestions: string[] = [];

    // Ground in the module + lesson the student is studying (server-side, from the DB).
    const material = await this.buildStudyMaterial(payload.courseId, payload.lessonId);
    if (material.sections.length > 0) {
      lessonTopic = material.lessonTitle || lessonTopic;
      const tier: 'junior' | 'senior' =
        (course as any).gradeLevel?.category === 'junior' ? 'junior' : 'senior';
      const llm = await this.askChatbot({
        tier,
        message: displayQuestion,
        history: (payload.history || []).slice(-12),
        authHeader,
        context: {
          subject: effectiveSubject,
          topic: lessonTopic,
          courseTitle: course.title,
          moduleTitle: material.moduleTitle,
          lessonTitle: material.lessonTitle,
          materials: material.sections.map(x => `${x.label}: ${x.text}`).join('\n'),
        },
      });
      const fallback = llm ? null : this.groundedReply(displayQuestion, material);
      return {
        reply: llm ?? fallback!.reply,
        suggestedQuestions: fallback?.suggestedQuestions ?? [],
        courseContext: {
          courseTitle: course.title,
          subject: effectiveSubject,
          currentTopic: lessonTopic,
          moduleTitle: material.moduleTitle ?? null,
          lessonTitle: material.lessonTitle ?? null,
          source: llm ? 'llm+material' : 'material',
          grounded: llm ? true : fallback!.grounded,
        },
      };
    }

    if (userQuery.includes('function') || userQuery.includes('relation')) {
      reply =
        `Great question about **${lessonTopic}** in ${effectiveSubject}!\n\n` +
        `Let's break down functions step-by-step:\n\n` +
        `A **function** is a relation where each input ($x$) has **exactly one** output ($y$).\n\n` +
        `💡 **Real-world analogy**:\n` +
        `Think of a vending machine:\n` +
        `1. Press button A1 (input) $\\rightarrow$ You always get Granola Bar (output).\n` +
        `2. If pressing A1 sometimes gives Soda and sometimes Granola, the machine is broken (*not a function*).\n\n` +
        `📊 **Vertical Line Test**:\n` +
        `On a coordinate plane, if any vertical line touches the graph more than once, it is not a function.\n\n` +
        `Would you like to try a practice example together?`;
      suggestedQuestions = [
        'Can you give me a practice problem to test my understanding?',
        'How does domain and range relate to functions?',
      ];
    } else if (userQuery.includes('slope') || userQuery.includes('linear') || userQuery.includes('solving for x')) {
      reply =
        `Focusing on **${lessonTopic}** (${effectiveSubject}):\n\n` +
        `**Slope ($m$)** measures the steepness and direction of a line:\n\n` +
        `$$\\text{Slope } m = \\frac{\\text{Rise}}{\\text{Run}} = \\frac{y_2 - y_1}{x_2 - x_1}$$\n\n` +
        `- **Positive slope**: Line rises from left to right.\n` +
        `- **Negative slope**: Line falls from left to right.\n` +
        `- **Zero slope**: Horizontal line ($y = c$).\n` +
        `- **Undefined slope**: Vertical line ($x = c$).\n\n` +
        `When solving for $x$, isolate the variable using inverse operations on both sides.\n\n` +
        `What coordinate points or equation are you currently working with?`;
      suggestedQuestions = [
        'How do I find the y-intercept from slope-intercept form?',
        'Can you walk me through solving a sample equation for x?',
      ];
    } else if (
      userQuery.includes('order of operations') ||
      userQuery.includes('pemdas') ||
      userQuery.includes('bodmas')
    ) {
      reply =
        `Let's tackle **${lessonTopic}** in ${effectiveSubject}.\n\n` +
        `Remember **PEMDAS**:\n` +
        `1. Parentheses\n` +
        `2. Exponents\n` +
        `3. Multiplication & Division (left to right)\n` +
        `4. Addition & Subtraction (left to right)\n\n` +
        `Try evaluating the expression one step at a time and tell me where you get stuck.`;
      suggestedQuestions = [
        'Can you show a worked PEMDAS example?',
        'What happens when multiplication and division appear together?',
      ];
    } else if (userQuery.includes('cell') || userQuery.includes('biology')) {
      reply =
        `Working on **${lessonTopic}** (${effectiveSubject}):\n\n` +
        `Cells are the basic units of life. Start by separating:\n` +
        `- **Prokaryotic** vs **eukaryotic** cells\n` +
        `- Key organelles (nucleus, mitochondria, membrane)\n` +
        `- How structure supports function\n\n` +
        `Which organelle or process should we unpack first?`;
      suggestedQuestions = [
        'What is the difference between plant and animal cells?',
        'Can you give a clue-first question about mitochondria?',
      ];
    } else {
      reply =
        `Hello! I am your **LucidPrep AI Tutor** for **${effectiveSubject}**, focusing on *${lessonTopic}*.\n\n` +
        `You asked: *"${displayQuestion}"*\n\n` +
        `To understand this concept effectively:\n` +
        `1. Identify the given variables and what the question is asking you to solve.\n` +
        `2. Apply the core ideas from your current topic (*${lessonTopic}*).\n` +
        `3. Verify your result by checking units, definitions, or substituting back.\n\n` +
        `Which specific step would you like to explore first?`;
      suggestedQuestions = [
        'Can you show me a worked example step by step?',
        'What are the key vocabulary terms for this topic?',
      ];
    }

    return {
      reply,
      suggestedQuestions,
      courseContext: {
        courseTitle: course.title,
        subject: effectiveSubject,
        currentTopic: lessonTopic,
      },
    };
  }

  private parseMessageTags(message: string): {
    subject?: string;
    topic?: string;
    cleanMessage: string;
  } {
    let remaining = message || '';
    let subject: string | undefined;
    let topic: string | undefined;

    const subjectMatch = remaining.match(/\[Subject:\s*([^\]]+)\]/i);
    if (subjectMatch) {
      subject = subjectMatch[1].trim();
      remaining = remaining.replace(subjectMatch[0], '');
    }
    const topicMatch = remaining.match(/\[Topic:\s*([^\]]+)\]/i);
    if (topicMatch) {
      topic = topicMatch[1].trim();
      remaining = remaining.replace(topicMatch[0], '');
    }
    remaining = remaining.replace(/\[Grade\s*[^\]]*\]/gi, '').trim();

    return {subject, topic, cleanMessage: remaining};
  }
}
