/**
 * Open courses — complete curriculum importer
 *
 * Reads every *.json under docs/open_courses_complete/ and seeds/replaces
 * the matching open course in the LMS schema:
 *   subjects → courses (courseType=open) → modules → lessons
 *   + assessments with real questions (weekly quizzes + module tests)
 *
 * Replace strategy (preserves course id / enrollments):
 *   1. Find existing open course by title (or subtitle = slug/code)
 *   2. Soft-delete its modules, lessons, assessments, and questions
 *   3. Re-create content from the complete JSON
 *
 * Usage: npm run seed:open-courses-complete
 */
import * as dotenv from 'dotenv';
import fs from 'fs';
import path from 'path';

dotenv.config({path: path.join(__dirname, '../../.env')});

import {LmsBackendApplication} from '../application';
import {normalizeLessonContent} from '../utils/lesson-content.util';
import {
  AssessmentRepository,
  CourseRepository,
  LessonRepository,
  ModuleRepository,
  QuestionRepository,
  SubjectsRepository,
} from '../repositories';

interface WeekJson {
  week_number: number;
  title?: string;
  module_number?: number | null;
  weekly_focus_explicit?: boolean;
  quiz_title?: string | null;
  weekly_quiz?: {
    title?: string;
    question_count?: number;
    questions?: QuizQuestionJson[];
  } | null;
  content_source?: string;
  warm_up?: unknown;
  instructor_overview?: unknown;
  learning_objectives?: unknown[];
  lesson_content?: unknown;
  vocabulary?: unknown[];
  practice?: unknown;
  assignment?: unknown;
  components?: unknown;
}

interface QuizQuestionJson {
  q?: string;
  text?: string;
  options?: string[];
  answer?: string;
  explanation?: string;
}

interface ModuleTestJson {
  title?: string;
  question_count?: number;
  questions?: QuizQuestionJson[];
  practical_component?: boolean;
  answer_explanations?: boolean;
}

interface ModuleJson {
  module_number: number;
  title: string;
  week_start?: number;
  week_end?: number;
  description?: string | null;
  topics?: string[];
  labs_and_practical_activities?: string[];
  assessments?: string[];
  source_content?: string[];
  weeks?: WeekJson[];
  module_test?: ModuleTestJson | null;
}

interface OpenCourseCompleteJson {
  code: string;
  slug?: string;
  name: string;
  subject?: string;
  duration_weeks?: number;
  module_count?: number;
  structure?: Record<string, string>;
  program_overview?: string[];
  program_learning_outcomes?: string[];
  modules?: ModuleJson[];
  pathways?: unknown[];
  final_assessment?: {
    source_descriptions?: string[];
    assessment_policy_source_lines?: string[];
  } | null;
  milestones?: unknown[];
  assessment_policy_source_lines?: string[];
}

const SUBJECT_LABELS: Record<string, string> = {
  automotive_manufacturing: 'Automotive Manufacturing',
  construction: 'Construction Technology',
  cybersecurity: 'Cybersecurity',
  dental_assisting: 'Dental Assisting',
  electrical_technology: 'Electrical Technology',
  hvac: 'HVAC Technology',
  industrial_automation: 'Industrial Automation',
  plumbing: 'Plumbing Technology',
  welding: 'Welding Technology',
  salon_spa: 'Salon & Spa Management',
  salon_spa_management: 'Salon & Spa Management',
  electives: 'Electives',
};

const SUBJECT_EMOJI: Record<string, string> = {
  automotive_manufacturing: '🚗',
  construction: '🏗️',
  cybersecurity: '🔐',
  dental_assisting: '🦷',
  electrical_technology: '⚡',
  hvac: '❄️',
  industrial_automation: '🤖',
  plumbing: '🚰',
  welding: '🔧',
  salon_spa: '💇',
  salon_spa_management: '💇',
  electives: '📘',
};

function findCompleteDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'docs/open_courses_complete'),
    path.resolve(__dirname, '../../docs/open_courses_complete'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c) && fs.statSync(c).isDirectory()) return c;
  }
  throw new Error(
    `Could not find docs/open_courses_complete in: ${candidates.join(', ')}`,
  );
}

function listCourseFiles(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter(f => f.endsWith('.json') && !f.startsWith('manifest'))
    .map(f => path.join(dir, f))
    .sort();
}

function inferSubject(course: OpenCourseCompleteJson): string {
  if (course.subject?.trim()) return course.subject.trim();
  const blob = `${course.code || ''} ${course.slug || ''} ${course.name || ''}`.toLowerCase();
  for (const key of Object.keys(SUBJECT_LABELS)) {
    if (key === 'electives') continue;
    if (blob.includes(key.replace(/_/g, ' ')) || blob.includes(key.replace(/_/g, '-'))) {
      return key;
    }
    if (blob.includes(key.split('_')[0]!)) {
      // e.g. welding, plumbing, hvac
      if (key === 'welding' && blob.includes('welding')) return key;
      if (key === 'plumbing' && blob.includes('plumbing')) return key;
      if (key === 'hvac' && blob.includes('hvac')) return key;
      if (key === 'construction' && blob.includes('construction')) return key;
      if (key === 'electrical_technology' && blob.includes('electrical')) return key;
      if (key === 'cybersecurity' && blob.includes('cyber')) return key;
      if (key === 'dental_assisting' && blob.includes('dental')) return key;
      if (key === 'industrial_automation' && blob.includes('automation')) return key;
      if (key === 'automotive_manufacturing' && blob.includes('automotive')) return key;
      if (
        (key === 'salon_spa' || key === 'salon_spa_management') &&
        (blob.includes('salon') || blob.includes('spa'))
      ) {
        return 'salon_spa';
      }
    }
  }
  return 'electives';
}

function extractTagline(overview: string[] | undefined): string | undefined {
  if (!overview?.length) return undefined;
  const motto = overview.find(
    l =>
      l &&
      l.length < 100 &&
      /(Learn|Prepare|Plan|Design|Understand|Connect|Install|Weld|Inspect|Certify)/i.test(
        l,
      ),
  );
  return motto;
}

function buildDescription(course: OpenCourseCompleteJson): string {
  const parts: string[] = [];
  if (course.program_overview?.length) {
    parts.push(course.program_overview.slice(0, 12).join('\n'));
  }
  if (course.program_learning_outcomes?.length) {
    parts.push(
      'Learning outcomes:\n' +
        course.program_learning_outcomes.map(o => `• ${o}`).join('\n'),
    );
  }
  if (course.structure) {
    parts.push(
      'Structure: ' +
        Object.entries(course.structure)
          .map(([k, v]) => `${k}: ${v}`)
          .join('; '),
    );
  }
  return parts.join('\n\n').slice(0, 20000);
}

function letterToOption(letter: string, options: string[]): string {
  const cleaned = String(letter || '').trim().toUpperCase();
  if (/^[A-D]$/.test(cleaned) && options.length) {
    const idx = cleaned.charCodeAt(0) - 65;
    if (options[idx] != null) return options[idx]!;
  }
  // Already the option text, or unknown letter
  return cleaned || options[0] || 'N/A';
}

function normalizeOptions(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(o => String(o));
  if (typeof raw === 'string' && raw.trim()) return [raw.trim()];
  if (raw != null) return [String(raw)];
  return [];
}

async function softDeleteCourseTree(
  courseId: string,
  repos: {
    moduleRepo: ModuleRepository;
    lessonRepo: LessonRepository;
    assessmentRepo: AssessmentRepository;
    questionRepo: QuestionRepository;
  },
): Promise<{modules: number; lessons: number; assessments: number; questions: number}> {
  const {moduleRepo, lessonRepo, assessmentRepo, questionRepo} = repos;
  const now = new Date();
  let modules = 0;
  let lessons = 0;
  let assessments = 0;
  let questions = 0;

  const assessmentsList = await assessmentRepo.find({
    where: {courseId, isDeleted: false},
  });
  for (const a of assessmentsList) {
    const qs = await questionRepo.find({
      where: {assessmentId: a.id, isDeleted: false},
    });
    for (const q of qs) {
      await questionRepo.updateById(q.id, {isDeleted: true, isActive: false, updatedAt: now});
      questions += 1;
    }
    await assessmentRepo.updateById(a.id, {
      isDeleted: true,
      isActive: false,
      updatedAt: now,
    });
    assessments += 1;
  }

  const lessonsList = await lessonRepo.find({
    where: {courseId, isDeleted: false},
  });
  for (const l of lessonsList) {
    await lessonRepo.updateById(l.id, {isDeleted: true, isActive: false, updatedAt: now});
    lessons += 1;
  }

  const modulesList = await moduleRepo.find({
    where: {courseId, isDeleted: false},
  });
  for (const m of modulesList) {
    await moduleRepo.updateById(m.id, {isDeleted: true, isActive: false, updatedAt: now});
    modules += 1;
  }

  return {modules, lessons, assessments, questions};
}

async function seedQuestions(
  questionRepo: QuestionRepository,
  assessmentId: string,
  items: QuizQuestionJson[] | undefined,
): Promise<number> {
  if (!items?.length) return 0;
  let created = 0;
  for (let i = 0; i < items.length; i++) {
    const q = items[i]!;
    const options = normalizeOptions(q.options);
    const text = String(q.q || q.text || '').trim() || `Question ${i + 1}`;
    const correctAnswer = letterToOption(q.answer || '', options);
    const cleanOptions = options.length ? options : [correctAnswer];

    await questionRepo.create({
      assessmentId,
      type: 'mcq',
      text,
      options: cleanOptions,
      correctAnswer,
      explanation: q.explanation ? String(q.explanation) : '',
      points: 10,
      orderIndex: i + 1,
      isActive: true,
      isDeleted: false,
    });
    created += 1;
  }
  return created;
}

export async function seedOpenCoursesComplete() {
  const app = new LmsBackendApplication();
  await app.boot();

  const subjectsRepo = await app.getRepository(SubjectsRepository);
  const courseRepo = await app.getRepository(CourseRepository);
  const moduleRepo = await app.getRepository(ModuleRepository);
  const lessonRepo = await app.getRepository(LessonRepository);
  const assessmentRepo = await app.getRepository(AssessmentRepository);
  const questionRepo = await app.getRepository(QuestionRepository);

  const completeDir = findCompleteDir();
  const files = listCourseFiles(completeDir);

  console.log(`📂 Complete courses dir: ${completeDir}`);
  console.log(`📋 JSON files: ${files.length}`);

  let coursesCreated = 0;
  let coursesReplaced = 0;
  let modulesCreated = 0;
  let lessonsCreated = 0;
  let assessmentsCreated = 0;
  let questionsCreated = 0;

  for (const filePath of files) {
    const courseJson = JSON.parse(
      fs.readFileSync(filePath, 'utf8'),
    ) as OpenCourseCompleteJson;

    if (!courseJson.name || !courseJson.code) {
      console.warn(`⚠️  Skipping ${path.basename(filePath)} — missing name/code`);
      continue;
    }

    console.log(`\n── ${path.basename(filePath)} ──`);
    console.log(`   ${courseJson.name}`);

    const subjectValue = inferSubject(courseJson);
    const subjectLabel =
      SUBJECT_LABELS[subjectValue] ||
      subjectValue
        .split('_')
        .map(p => p.charAt(0).toUpperCase() + p.slice(1))
        .join(' ');

    let subject = await subjectsRepo.findOne({
      where: {value: subjectValue, isDeleted: false},
    });
    if (!subject) {
      subject = await subjectsRepo.create({
        value: subjectValue,
        label: subjectLabel,
        description: `Workforce / open-course subject: ${subjectLabel}`,
        isTestPrep: false,
        isActive: true,
        isDeleted: false,
      });
      console.log(`  + Subject created: ${subjectValue}`);
    }

    const title = courseJson.name;
    const durationWeeks = courseJson.duration_weeks || 24;
    const tagline = extractTagline(courseJson.program_overview);
    const description = buildDescription(courseJson);
    const certLines: string[] = [];
    if (Array.isArray(courseJson.assessment_policy_source_lines)) {
      certLines.push(
        ...courseJson.assessment_policy_source_lines
          .filter(l => typeof l === 'string' && l.length < 200)
          .slice(0, 20),
      );
    }
    if (courseJson.final_assessment?.assessment_policy_source_lines?.length) {
      certLines.push(
        ...courseJson.final_assessment.assessment_policy_source_lines
          .filter(l => typeof l === 'string' && l.length < 200)
          .slice(0, 10),
      );
    }

    const coursePayload = {
      title,
      subtitle: courseJson.slug || courseJson.code,
      description,
      tagline,
      subjectId: subject.id!,
      courseType: 'open' as const,
      gradeLevelId: undefined,
      duration: `${durationWeeks} weeks`,
      durationWeeks,
      certifications: certLines.length ? [...new Set(certLines)] : undefined,
      emoji: SUBJECT_EMOJI[subjectValue] || '📘',
      credits: 0,
      ncaaApproved: false,
      status: 'published',
      isActive: true,
      isDeleted: false,
    };

    // Match earlier open-course seed: same title + courseType=open
    let course = await courseRepo.findOne({
      where: {title, courseType: 'open', isDeleted: false},
    });
    if (!course && courseJson.slug) {
      course = await courseRepo.findOne({
        where: {
          subtitle: courseJson.slug,
          courseType: 'open',
          isDeleted: false,
        },
      });
    }
    if (!course && courseJson.code) {
      course = await courseRepo.findOne({
        where: {
          subtitle: courseJson.code,
          courseType: 'open',
          isDeleted: false,
        },
      });
    }

    if (!course) {
      course = await courseRepo.create(coursePayload);
      coursesCreated += 1;
      console.log(`  ✅ Created open course: ${title}`);
    } else {
      const removed = await softDeleteCourseTree(course.id!, {
        moduleRepo,
        lessonRepo,
        assessmentRepo,
        questionRepo,
      });
      await courseRepo.updateById(course.id, {
        ...coursePayload,
        updatedAt: new Date(),
      });
      course = await courseRepo.findById(course.id!);
      coursesReplaced += 1;
      console.log(
        `  ↻ Replaced open course: ${title} (soft-deleted modules=${removed.modules}, lessons=${removed.lessons}, assessments=${removed.assessments}, questions=${removed.questions})`,
      );
    }

    const moduleIdByNumber = new Map<number, string>();
    const moduleDefs = courseJson.modules || [];

    for (const m of moduleDefs) {
      const orderIndex = m.module_number;
      const weekRange =
        m.week_start && m.week_end
          ? `Weeks ${m.week_start}–${m.week_end}`
          : undefined;
      const descParts = [
        m.description || null,
        m.topics?.length ? `Topics: ${m.topics.join('; ')}` : null,
        m.labs_and_practical_activities?.length
          ? `Labs: ${m.labs_and_practical_activities.join('; ')}`
          : null,
      ].filter(Boolean);

      const mod = await moduleRepo.create({
        courseId: course.id!,
        title: m.title,
        description: descParts.join('\n') || undefined,
        weekRange,
        orderIndex,
        isActive: true,
        isDeleted: false,
      });
      moduleIdByNumber.set(orderIndex, mod.id!);
      modulesCreated += 1;

      // Module assessment label shells (without questions) when no module_test
      for (const label of m.assessments || []) {
        if (!label || typeof label !== 'string') continue;
        // Skip if we will create a real module_test with the same role
        if (m.module_test?.title && /module\s*test/i.test(label)) continue;
        await assessmentRepo.create({
          courseId: course.id!,
          moduleId: mod.id!,
          subjectId: subject.id!,
          title: label.slice(0, 255),
          type: /quiz/i.test(label)
            ? 'quiz'
            : /test|exam/i.test(label)
              ? 'module_check'
              : 'module_check',
          description: 'Source-derived assessment label from complete open-course package.',
          passingPercentage: 80,
          timeLimitMinutes: 20,
          xpReward: 50,
          isActive: true,
          isDeleted: false,
        });
        assessmentsCreated += 1;
      }

      // Module test with questions
      if (m.module_test?.title) {
        const testTitle = String(m.module_test.title).slice(0, 255);
        const assess = await assessmentRepo.create({
          courseId: course.id!,
          moduleId: mod.id!,
          subjectId: subject.id!,
          title: testTitle,
          type: 'module_check',
          description: `Module ${m.module_number} test from complete course package.`,
          passingPercentage: 80,
          timeLimitMinutes: 30,
          xpReward: 75,
          isActive: true,
          isDeleted: false,
        });
        assessmentsCreated += 1;
        questionsCreated += await seedQuestions(
          questionRepo,
          assess.id!,
          m.module_test.questions,
        );
      }

      for (const week of m.weeks || []) {
        const moduleId = mod.id!;
        const lessonTitle =
          week.title || `Week ${week.week_number}: ${m.title}`;

        const content = normalizeLessonContent({
          source: 'open_courses_json',
          courseCode: courseJson.code,
          weekNumber: week.week_number,
          moduleNumber: m.module_number,
          contentSource: week.content_source || 'complete_authored',
          weeklyFocusExplicit: week.weekly_focus_explicit ?? null,
          focus: week.title || m.title || null,
          overview: week.instructor_overview || null,
          learningObjectives: week.learning_objectives || [],
          warmUp: week.warm_up || null,
          lessonContent: week.lesson_content || [],
          vocabulary: week.vocabulary || [],
          practice: week.practice || null,
          assignment: week.assignment || null,
          components: week.components || null,
          quizInfo: week.weekly_quiz || null,
          quizTitle: week.quiz_title || week.weekly_quiz?.title || null,
          moduleTopics: m.topics || [],
          sourceContent: m.source_content || [],
          moduleLabs: m.labs_and_practical_activities || [],
          pathways: courseJson.pathways || null,
        });

        const weekLesson = await lessonRepo.create({
          courseId: course.id!,
          moduleId,
          title: lessonTitle,
          type: week.weekly_quiz || week.quiz_title ? 'assessment' : 'reading',
          orderIndex: week.week_number,
          duration: courseJson.structure?.weekly_time_commitment || '1 week',
          xpReward: 50,
          content,
          isActive: true,
          isDeleted: false,
        });
        lessonsCreated += 1;

        if (week.weekly_quiz?.title || week.quiz_title) {
          const qTitle = String(
            week.weekly_quiz?.title || week.quiz_title,
          ).slice(0, 255);
          const assess = await assessmentRepo.create({
            courseId: course.id!,
            moduleId,
            lessonId: weekLesson.id!,
            subjectId: subject.id!,
            title: qTitle,
            type: 'quiz',
            description: `Week ${week.week_number} quiz from complete course package.`,
            passingPercentage: 80,
            timeLimitMinutes: 15,
            xpReward: 25,
            isActive: true,
            isDeleted: false,
          });
          assessmentsCreated += 1;
          questionsCreated += await seedQuestions(
            questionRepo,
            assess.id!,
            week.weekly_quiz?.questions,
          );
        }
      }
    }

    // Program overview lesson under first module
    const firstModNum = Math.min(...moduleIdByNumber.keys());
    const firstModId = moduleIdByNumber.get(firstModNum);
    if (firstModId) {
      const overviewContent = normalizeLessonContent({
        source: 'open_courses_json',
        courseCode: courseJson.code,
        focus: courseJson.name,
        overview: (courseJson.program_overview || []).slice(0, 8).join(' '),
        learningObjectives: courseJson.program_learning_outcomes || [],
        lessonContent: courseJson.program_overview || [],
        moduleTopics: courseJson.program_learning_outcomes || [],
        sourceContent: courseJson.program_overview || [],
        programOverview: courseJson.program_overview || [],
        learningOutcomes: courseJson.program_learning_outcomes || [],
        pathways: courseJson.pathways || null,
        milestones: courseJson.milestones || [],
        finalAssessment: courseJson.final_assessment || null,
        structure: courseJson.structure || null,
      });
      await lessonRepo.create({
        courseId: course.id!,
        moduleId: firstModId,
        title: 'Program Overview & Pathways',
        type: 'reading',
        orderIndex: 0,
        duration: 'overview',
        xpReward: 0,
        content: overviewContent,
        isActive: true,
        isDeleted: false,
      });
      lessonsCreated += 1;
    }

    // Final assessment shells from source descriptions (no question banks in JSON)
    for (const label of courseJson.final_assessment?.source_descriptions || []) {
      if (!label || typeof label !== 'string') continue;
      const titleAssess = label.slice(0, 255);
      const type = /final/i.test(label)
        ? 'final_exam'
        : /midterm/i.test(label)
          ? 'test'
          : /capstone|project/i.test(label)
            ? 'practical'
            : 'test';
      await assessmentRepo.create({
        courseId: course.id!,
        moduleId: firstModId,
        subjectId: subject.id!,
        title: titleAssess,
        type,
        description:
          'Program-level assessment from complete course package (metadata only; no question bank in source JSON).',
        passingPercentage: /85%|final/i.test(label) ? 85 : 80,
        timeLimitMinutes: 60,
        xpReward: 100,
        isActive: true,
        isDeleted: false,
      });
      assessmentsCreated += 1;
    }

    console.log(
      `   modules=${moduleIdByNumber.size}, lessons+overview seeded`,
    );
  }

  console.log('\n======================================================');
  console.log('🎉 OPEN COURSES COMPLETE SEED FINISHED');
  console.log(`   coursesCreated=${coursesCreated}`);
  console.log(`   coursesReplaced=${coursesReplaced}`);
  console.log(`   modulesCreated=${modulesCreated}`);
  console.log(`   lessonsCreated=${lessonsCreated}`);
  console.log(`   assessmentsCreated=${assessmentsCreated}`);
  console.log(`   questionsCreated=${questionsCreated}`);
  console.log('======================================================\n');

  await app.stop();
}

if (require.main === module) {
  seedOpenCoursesComplete().catch(err => {
    console.error('Cannot seed open courses complete from JSON', err);
    process.exit(1);
  });
}
