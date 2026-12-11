import {BindingScope, inject, injectable} from '@loopback/core';
import {repository} from '@loopback/repository';
import {HttpErrors} from '@loopback/rest';
import {
  AssessmentRepository,
  AssessmentSubmissionRepository,
  CourseRepository,
  EnrollmentRepository,
  GradeLevelsRepository,
  LessonProgressRepository,
  LessonRepository,
  ModuleRepository,
  RolesRepository,
  StudentProfileRepository,
  SubjectsRepository,
  UserRolesRepository,
  UsersRepository,
} from '../repositories';
import {Assessment, Lesson, LessonProgress} from '../models';
import {normalizeLessonContent} from '../utils/lesson-content.util';
import {assertUuid} from '../utils/uuid.util';
import {CertificateService} from './certificate.service';

@injectable({scope: BindingScope.TRANSIENT})
export class CourseService {
  constructor(
    @repository(CourseRepository)
    public courseRepo: CourseRepository,
    @repository(ModuleRepository)
    public moduleRepo: ModuleRepository,
    @repository(LessonRepository)
    public lessonRepo: LessonRepository,
    @repository(EnrollmentRepository)
    public enrollmentRepo: EnrollmentRepository,
    @repository(LessonProgressRepository)
    public lessonProgressRepo: LessonProgressRepository,
    @repository(StudentProfileRepository)
    public studentProfileRepo: StudentProfileRepository,
    @repository(UsersRepository)
    public usersRepo: UsersRepository,
    @repository(SubjectsRepository)
    public subjectsRepo: SubjectsRepository,
    @repository(GradeLevelsRepository)
    public gradeLevelsRepo: GradeLevelsRepository,
    @repository(RolesRepository)
    public rolesRepo: RolesRepository,
    @repository(UserRolesRepository)
    public userRolesRepo: UserRolesRepository,
    @repository(AssessmentRepository)
    public assessmentRepo: AssessmentRepository,
    @repository(AssessmentSubmissionRepository)
    public submissionRepo: AssessmentSubmissionRepository,
    @inject('services.certificate')
    public certificateService: CertificateService,
  ) { }

  // ── Lesson tracker (start → study → homework → assessment → complete) ────

  /** Minimum seconds between "start" and "finished studying". */
  private get minStudySeconds(): number {
    const v = Number(process.env.LESSON_MIN_STUDY_SECONDS);
    return Number.isFinite(v) && v >= 0 ? v : 30;
  }

  private static readonly MIN_HOMEWORK_CHARS = 20;

  private rawLessonContent(lesson: Lesson): any {
    let content: any = (lesson as any).content || null;
    const ext = lesson.externalUrl;
    if (!content && ext && ext.trim().startsWith('{')) {
      try {
        content = JSON.parse(ext);
      } catch {
        content = null;
      }
    }
    return content;
  }

  /** Homework is required only when the lesson author actually set an assignment. */
  private homeworkPrompt(lesson: Lesson): string | null {
    const c = this.rawLessonContent(lesson);
    const v = c?.assignment ?? c?.homework;
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  }

  /** Active assessments (with at least one question) for a course + the student's best results. */
  private async loadGateData(userId: string | undefined, courseId: string) {
    const all = (await this.assessmentRepo.find({
      where: {courseId, isActive: true, isDeleted: false},
      include: [{relation: 'questions', scope: {fields: {id: true, assessmentId: true}}}],
    })) as any[];
    const assessments: Assessment[] = all.filter(a => (a.questions?.length ?? 0) > 0);
    const best = new Map<string, {score: number; passed: boolean}>();
    if (userId && assessments.length) {
      const subs = await this.submissionRepo.find({
        where: {
          usersId: userId,
          assessmentId: {inq: assessments.map(a => a.id!)},
          isDeleted: false,
        },
      });
      for (const sub of subs) {
        const cur = best.get(sub.assessmentId);
        best.set(sub.assessmentId, {
          score: Math.max(cur?.score ?? 0, sub.score ?? 0),
          passed: !!(cur?.passed || sub.isPassed),
        });
      }
    }
    return {assessments, best};
  }

  private assessmentView(
    a: Assessment,
    best: Map<string, {score: number; passed: boolean}>,
  ) {
    const r = best.get(a.id!);
    return {
      id: a.id,
      title: a.title,
      type: a.type,
      passingPercentage: a.passingPercentage ?? 80,
      timeLimitMinutes: a.timeLimitMinutes,
      attempted: !!r,
      bestScore: r?.score ?? null,
      passed: !!r?.passed,
    };
  }

  /** Per-lesson tracker: which stages are done and what is still missing. */
  private buildTracker(
    lesson: Lesson,
    rec: LessonProgress | undefined,
    gate: {assessments: Assessment[]; best: Map<string, {score: number; passed: boolean}>},
  ) {
    const completed = !!rec?.isCompleted;
    const started = completed || !!rec?.startedAt;
    const studied = completed || !!rec?.studiedAt;
    const prompt = this.homeworkPrompt(lesson);
    const homeworkRequired = !!prompt;
    const homeworkDone = completed || !!rec?.homeworkSubmittedAt;
    const quizzes = gate.assessments
      .filter(a => a.lessonId === lesson.id)
      .map(a => this.assessmentView(a, gate.best));
    const quizzesDone = completed || quizzes.every(q => q.passed);

    const missing: string[] = [];
    if (!started) missing.push('start');
    else if (!studied) missing.push('study');
    if (homeworkRequired && !homeworkDone) missing.push('homework');
    if (!quizzesDone) missing.push('assessment');

    let stage: string;
    if (completed) stage = 'completed';
    else if (!started) stage = 'not_started';
    else if (!studied) stage = 'studying';
    else if (homeworkRequired && !homeworkDone) stage = 'homework';
    else if (!quizzesDone) stage = 'assessment';
    else stage = 'ready_to_complete';

    let studySecondsRemaining = 0;
    if (started && !studied && rec?.startedAt) {
      const elapsed = (Date.now() - new Date(rec.startedAt).getTime()) / 1000;
      studySecondsRemaining = Math.max(0, Math.ceil(this.minStudySeconds - elapsed));
    }

    return {
      stage,
      startedAt: rec?.startedAt ?? null,
      studiedAt: rec?.studiedAt ?? null,
      studySecondsRemaining,
      minStudySeconds: this.minStudySeconds,
      homework: {
        required: homeworkRequired,
        prompt,
        submitted: !!rec?.homeworkSubmittedAt,
        submittedAt: rec?.homeworkSubmittedAt ?? null,
        answer: rec?.homeworkText ?? null,
      },
      assessments: quizzes,
      steps: [
        {key: 'start', label: 'Start lesson', required: true, done: started},
        {key: 'study', label: 'Study the material', required: true, done: studied},
        {key: 'homework', label: 'Submit homework', required: homeworkRequired, done: homeworkDone},
        {key: 'assessment', label: 'Pass quiz / assessment', required: quizzes.length > 0, done: quizzesDone},
        {key: 'complete', label: 'Lesson complete', required: true, done: completed},
      ],
      missing,
      canComplete: !completed && missing.length === 0,
    };
  }

  /** Lessons must be taken in order; prior modules need their module assessments passed. */
  private async assertLessonUnlocked(userId: string, lesson: Lesson) {
    const courseId = lesson.courseId;
    const modules = await this.moduleRepo.find({
      where: {courseId, isDeleted: false, isActive: true},
      order: ['orderIndex ASC'],
    });
    const lessons = await this.lessonRepo.find({
      where: {courseId, isDeleted: false, isActive: true},
      order: ['orderIndex ASC'],
    });
    const done = new Set(
      (
        await this.lessonProgressRepo.find({
          where: {usersId: userId, courseId, isCompleted: true},
        })
      ).map(p => p.lessonId),
    );
    const gate = await this.loadGateData(userId, courseId);
    const locked = () =>
      Object.assign(
        new HttpErrors.Forbidden('This lesson is locked. Complete the previous lessons first.'),
        {code: 'LESSON_LOCKED'},
      );

    for (const mod of modules) {
      const modLessons = lessons.filter(l => l.moduleId === mod.id);
      for (const l of modLessons) {
        if (l.id === lesson.id) return;
        if (!done.has(l.id!)) throw locked();
      }
      const modGates = gate.assessments.filter(a => a.moduleId === mod.id && !a.lessonId);
      if (modLessons.length && modGates.some(a => !gate.best.get(a.id!)?.passed)) {
        throw locked();
      }
    }
  }

  /** Course-wide gates: module-level and course-level assessments must all be passed. */
  private async pendingCourseGates(userId: string, courseId: string) {
    const gate = await this.loadGateData(userId, courseId);
    return gate.assessments
      .filter(a => !a.lessonId && !gate.best.get(a.id!)?.passed)
      .map(a => this.assessmentView(a, gate.best));
  }

  private async ensureEnrolled(userId: string, courseId: string) {
    let enrollment = await this.enrollmentRepo.findOne({where: {usersId: userId, courseId}});
    if (!enrollment || enrollment.isDeleted || enrollment.status === 'dropped') {
      await this.enrollStudent(userId, courseId);
      enrollment = await this.enrollmentRepo.findOne({
        where: {usersId: userId, courseId, isDeleted: false},
      });
    }
    return enrollment;
  }

  private async getLessonOrFail(lessonId: string) {
    const lesson = await this.lessonRepo.findOne({where: {id: lessonId, isDeleted: false}});
    if (!lesson) throw new HttpErrors.NotFound(`Lesson with ID '${lessonId}' not found`);
    return lesson;
  }

  /**
   * Assessments the student can act on right now for one in-progress course:
   * - lesson quizzes of the CURRENT module, only for lessons that are done/current
   * - module tests of the CURRENT module (`available` once all its lessons are done)
   * - course-level (final) assessments once every module is complete
   * Passed assessments and ones with no questions are excluded.
   */
  async getPendingAssessmentsForCourse(userId: string, courseId: string) {
    const modules = await this.moduleRepo.find({
      where: {courseId, isDeleted: false, isActive: true},
      order: ['orderIndex ASC'],
    });
    const lessons = await this.lessonRepo.find({
      where: {courseId, isDeleted: false, isActive: true},
      order: ['orderIndex ASC'],
      fields: {id: true, moduleId: true, title: true, orderIndex: true},
    });
    const done = new Set(
      (
        await this.lessonProgressRepo.find({
          where: {usersId: userId, courseId, isCompleted: true},
        })
      ).map(p => p.lessonId),
    );
    const gate = await this.loadGateData(userId, courseId);
    const passed = (a: Assessment) => !!gate.best.get(a.id!)?.passed;

    // Current module = first module that is not fully complete.
    let current: (typeof modules)[number] | undefined;
    for (const mod of modules) {
      const ml = lessons.filter(l => l.moduleId === mod.id);
      const gates = gate.assessments.filter(a => a.moduleId === mod.id && !a.lessonId);
      const complete = ml.length > 0 && ml.every(l => done.has(l.id!)) && gates.every(passed);
      if (!complete) {
        current = mod;
        break;
      }
    }

    const out: {assessment: Assessment; scope: string; available: boolean; moduleTitle?: string; lessonTitle?: string}[] = [];
    if (current) {
      const ml = lessons.filter(l => l.moduleId === current!.id);
      const firstOpen = ml.find(l => !done.has(l.id!));
      const unlocked = new Set(ml.filter(l => done.has(l.id!) || l.id === firstOpen?.id).map(l => l.id!));
      const allDone = ml.length > 0 && !firstOpen;
      for (const a of gate.assessments) {
        if (passed(a)) continue;
        if (a.lessonId && unlocked.has(a.lessonId)) {
          out.push({
            assessment: a,
            scope: 'lesson',
            available: true,
            moduleTitle: current.title,
            lessonTitle: ml.find(l => l.id === a.lessonId)?.title,
          });
        } else if (!a.lessonId && a.moduleId === current.id) {
          out.push({assessment: a, scope: 'module', available: allDone, moduleTitle: current.title});
        }
      }
    } else {
      // Every module complete → course-level (final) assessments are next.
      for (const a of gate.assessments) {
        if (!a.lessonId && !a.moduleId && !passed(a)) {
          out.push({assessment: a, scope: 'course', available: true});
        }
      }
    }
    return out.map(o => ({...this.assessmentView(o.assessment, gate.best), ...o, assessment: undefined}));
  }

  /** Step 1 — student starts the lesson. */
  async startLesson(userId: string, lessonId: string) {
    const lesson = await this.getLessonOrFail(lessonId);
    await this.ensureEnrolled(userId, lesson.courseId);
    await this.assertLessonUnlocked(userId, lesson);

    let rec = await this.lessonProgressRepo.findOne({where: {usersId: userId, lessonId}});
    if (!rec) {
      rec = await this.lessonProgressRepo.create({
        usersId: userId,
        lessonId,
        courseId: lesson.courseId,
        isCompleted: false,
        startedAt: new Date(),
      });
    } else if (!rec.isCompleted && !rec.startedAt) {
      await this.lessonProgressRepo.updateById(rec.id, {startedAt: new Date(), updatedAt: new Date()});
      rec = await this.lessonProgressRepo.findById(rec.id);
    }
    return this.getLessonTracker(userId, lessonId);
  }

  /** Step 2 — student confirms they studied the material (min. time on lesson enforced). */
  async markLessonStudied(userId: string, lessonId: string) {
    const lesson = await this.getLessonOrFail(lessonId);
    const rec = await this.lessonProgressRepo.findOne({where: {usersId: userId, lessonId}});
    if (!rec?.startedAt && !rec?.isCompleted) {
      throw Object.assign(new HttpErrors.Conflict('Start the lesson before marking it as studied.'), {
        code: 'LESSON_NOT_STARTED',
      });
    }
    if (rec && !rec.isCompleted && !rec.studiedAt) {
      const elapsed = (Date.now() - new Date(rec.startedAt!).getTime()) / 1000;
      if (elapsed < this.minStudySeconds) {
        throw Object.assign(
          new HttpErrors.Conflict('Please spend more time on the lesson material before continuing.'),
          {
            code: 'STUDY_TIME_NOT_MET',
            details: {remainingSeconds: Math.ceil(this.minStudySeconds - elapsed)},
          },
        );
      }
      await this.lessonProgressRepo.updateById(rec.id, {studiedAt: new Date(), updatedAt: new Date()});
    }
    void lesson;
    return this.getLessonTracker(userId, lessonId);
  }

  /** Step 3 — student submits homework for the lesson. */
  async submitLessonHomework(userId: string, lessonId: string, answer: string) {
    const text = (answer ?? '').trim();
    if (text.length < CourseService.MIN_HOMEWORK_CHARS) {
      throw new HttpErrors.UnprocessableEntity(
        `Homework answer must be at least ${CourseService.MIN_HOMEWORK_CHARS} characters.`,
      );
    }
    await this.getLessonOrFail(lessonId);
    const rec = await this.lessonProgressRepo.findOne({where: {usersId: userId, lessonId}});
    if (!rec?.studiedAt && !rec?.isCompleted) {
      throw Object.assign(new HttpErrors.Conflict('Study the lesson material before submitting homework.'), {
        code: 'LESSON_NOT_STUDIED',
      });
    }
    if (!rec.isCompleted) {
      await this.lessonProgressRepo.updateById(rec.id, {
        homeworkText: text,
        homeworkSubmittedAt: new Date(),
        updatedAt: new Date(),
      });
    }
    return this.getLessonTracker(userId, lessonId);
  }

  /** Tracker for one lesson (what the student has done / still needs to do). */
  async getLessonTracker(userId: string, lessonId: string) {
    const lesson = await this.getLessonOrFail(lessonId);
    const rec = await this.lessonProgressRepo.findOne({where: {usersId: userId, lessonId}});
    const gate = await this.loadGateData(userId, lesson.courseId);
    // Same meaning as `progress.actionable` in the syllabus: the lesson is unlocked.
    let actionable = !!rec?.isCompleted;
    if (!actionable) {
      try {
        await this.assertLessonUnlocked(userId, lesson);
        actionable = true;
      } catch (e) {
        if ((e as any)?.code !== 'LESSON_LOCKED') throw e;
      }
    }
    return {
      lessonId,
      courseId: lesson.courseId,
      ...this.buildTracker(lesson, rec ?? undefined, gate),
      actionable,
    };
  }

  /**
   * Re-evaluate course completion (e.g. after a module/final assessment is
   * passed): when every lesson and every gate is done, mark complete + certificate.
   */
  async syncCourseCompletion(userId: string, courseId: string) {
    const enrollment = await this.enrollmentRepo.findOne({
      where: {usersId: userId, courseId, isDeleted: false},
    });
    if (!enrollment) return null;
    const completed = (
      await this.lessonProgressRepo.count({usersId: userId, courseId, isCompleted: true})
    ).count;
    const total =
      (await this.lessonRepo.count({courseId, isDeleted: false, isActive: true})).count || 1;
    let progress = Math.min(100, Math.round((completed / total) * 100));
    const pending = await this.pendingCourseGates(userId, courseId);
    if (progress >= 100 && pending.length > 0) progress = 99;
    const courseCompleted = progress >= 100;
    await this.enrollmentRepo.updateById(enrollment.id, {
      completedLessonsCount: completed,
      totalLessonsCount: total,
      progressRate: progress,
      status: courseCompleted ? 'completed' : 'active',
      updatedAt: new Date(),
    });
    let certificate = null;
    if (courseCompleted) {
      try {
        certificate = await this.certificateService.issueCertificateForCourse(userId, courseId);
      } catch {
        certificate = null;
      }
    }
    return {progressRate: progress, courseCompleted, certificate, pendingAssessments: pending};
  }

  /**
   * Format course instance with resolved relational values for frontend
   */
  private formatCourseWithRelations(course: any) {
    const plain = typeof course.toJSON === 'function' ? course.toJSON() : course;
    const courseType = plain.courseType || 'curriculum';
    const tier =
      courseType === 'open'
        ? 'open'
        : plain.gradeLevel?.category || 'senior';
    return {
      ...plain,
      courseType,
      tier,
      subject: plain.subject?.label || plain.subject?.value || plain.subject || '',
      gradeLevel:
        plain.gradeLevel?.label ||
        plain.gradeLevel?.value ||
        plain.gradeLevel ||
        (courseType === 'open' ? null : ''),
      instructor: plain.instructor?.fullName || plain.author?.fullName || '',
    };
  }

  /**
   * Fetch paginated & filtered course catalog.
   * Default (no courseType): all courses (curriculum + open).
   * courseType=open | curriculum: filter to that type.
   * courseType=all: same as default (both).
   * tier / gradeLevelId imply curriculum and never return open courses.
   */
  async getCatalog(query: {
    tier?: string;
    subject?: string;
    subjectId?: string;
    gradeLevel?: string;
    gradeLevelId?: string;
    courseType?: string;
    status?: string;
    search?: string;
    page?: number;
    limit?: number;
  }) {
    const page = Math.max(1, Number(query.page) || 1);
    const limit = Math.min(50, Math.max(1, Number(query.limit) || 12));
    const skip = (page - 1) * limit;

    const andClauses: any[] = [
      {isDeleted: false},
      {isActive: true},
    ];

    // Filter by status if specified (e.g. 'draft', 'published', 'archived', or 'all')
    if (query.status && query.status.toLowerCase() !== 'all') {
      andClauses.push({status: query.status.toLowerCase()});
    }

    const requestedType = (query.courseType || '').toLowerCase().trim();
    const gradeScoped = !!(query.tier || query.gradeLevelId || query.gradeLevel);

    // Default: return all course types. Grade/tier filters force curriculum-only.
    if (gradeScoped) {
      andClauses.push({courseType: 'curriculum'});
    } else if (requestedType === 'open') {
      andClauses.push({courseType: 'open'});
    } else if (requestedType === 'curriculum') {
      andClauses.push({courseType: 'curriculum'});
    }
    // else: no courseType filter (all / omitted)

    if (query.tier) {
      const matchingGrades = await this.gradeLevelsRepo.find({
        where: {and: [{category: query.tier}, {isActive: true}, {isDeleted: false}]},
      });
      const gradeIds = matchingGrades.map(g => g.id);
      if (gradeIds.length > 0) {
        andClauses.push({gradeLevelId: {inq: gradeIds}});
      } else {
        andClauses.push({gradeLevelId: '00000000-0000-0000-0000-000000000000'});
      }
    }

    // Filter by subjectId foreign key
    if (query.subjectId) {
      andClauses.push({subjectId: query.subjectId});
    }

    // Filter by gradeLevelId foreign key
    if (query.gradeLevelId) {
      andClauses.push({gradeLevelId: query.gradeLevelId});
    }

    if (query.search && query.search.trim()) {
      const searchTerm = query.search.trim();
      andClauses.push({
        or: [
          {title: {ilike: `%${searchTerm}%`}},
          {description: {ilike: `%${searchTerm}%`}},
          {subtitle: {ilike: `%${searchTerm}%`}},
        ],
      });
    }

    const whereClause: any = andClauses.length > 1 ? {and: andClauses} : andClauses[0];

    const total = await this.courseRepo.count(whereClause);
    const courses = await this.courseRepo.find({
      where: whereClause,
      include: [
        {
          relation: 'subject',
          scope: {
            fields: {id: true, label: true, value: true},
          },
        },
        {
          relation: 'gradeLevel',
          scope: {
            fields: {id: true, label: true, value: true, category: true},
          },
        },
        {
          relation: 'instructor',
          scope: {
            fields: {id: true, fullName: true, email: true},
          },
        },
        {
          relation: 'author',
          scope: {
            fields: {id: true, fullName: true, email: true},
          },
        },
      ],
      limit,
      skip,
      order: ['createdAt DESC'],
    });

    const formattedCourses = courses.map(c => this.formatCourseWithRelations(c));

    return {
      courses: formattedCourses,
      pagination: {
        total: total.count,
        page,
        limit,
        totalPages: Math.ceil(total.count / limit),
      },
    };
  }

  /**
   * Fetch complete course syllabus tree with user progress statuses
   */
  async getSyllabusTree(courseId: string, userId?: string) {
    assertUuid(courseId, 'course id');
    const course = await this.courseRepo.findOne({
      where: {id: courseId, isDeleted: false},
      include: [
        {
          relation: 'subject',
          scope: {fields: {id: true, label: true, value: true}},
        },
        {
          relation: 'gradeLevel',
          scope: {fields: {id: true, label: true, value: true}},
        },
        {
          relation: 'instructor',
          scope: {fields: {id: true, fullName: true, email: true}},
        },
        {
          relation: 'author',
          scope: {fields: {id: true, fullName: true, email: true}},
        },
      ],
    });

    if (!course) {
      throw new HttpErrors.NotFound(`Course with ID '${courseId}' not found`);
    }

    const modules = await this.moduleRepo.find({
      where: {courseId, isDeleted: false, isActive: true},
      order: ['orderIndex ASC'],
    });

    // Fetch all completed lesson IDs for this user if authenticated
    let completedLessonIds = new Set<string>();
    const progressByLesson = new Map<string, LessonProgress>();
    if (userId) {
      const progressRecords = await this.lessonProgressRepo.find({
        where: {usersId: userId, courseId},
      });
      for (const p of progressRecords) progressByLesson.set(p.lessonId, p);
      completedLessonIds = new Set(
        progressRecords.filter(p => p.isCompleted).map(p => p.lessonId),
      );
    }
    const gate = await this.loadGateData(userId, courseId);

    const syllabusModules = [];
    let isFirstUncompletedSet = false;
    let completedLessonsTotal = 0;
    let totalLessonsCount = 0;

    for (const mod of modules) {
      const lessons = await this.lessonRepo.find({
        where: {moduleId: mod.id, isDeleted: false, isActive: true},
        include: [{relation: 'media'}],
        order: ['orderIndex ASC'],
      });

      let moduleCompletedCount = 0;
      const processedLessons = lessons.map(lesson => {
        totalLessonsCount += 1;
        const isDone = completedLessonIds.has(lesson.id!);
        let status: 'done' | 'current' | 'locked' = 'locked';

        if (isDone) {
          status = 'done';
          moduleCompletedCount += 1;
          completedLessonsTotal += 1;
        } else if (!isFirstUncompletedSet) {
          status = 'current';
          isFirstUncompletedSet = true;
        }

        let content = (lesson as any).content || null;
        let externalUrl = lesson.externalUrl || null;

        if (externalUrl && externalUrl.trim().startsWith('{')) {
          try {
            content = JSON.parse(externalUrl);
            externalUrl = null;
          } catch {
            // keep as is
          }
        }

        content = normalizeLessonContent(content);

        return {
          ...lesson,
          status,
          content,
          externalUrl,
          // Tracker is only meaningful for the lesson the student can act on.
          progress: userId
            ? {
                ...this.buildTracker(lesson, progressByLesson.get(lesson.id!), gate),
                actionable: status !== 'locked',
              }
            : null,
        };
      });

      const moduleLessonCount = lessons.length || 0;
      const moduleGates = gate.assessments.filter(
        a => a.moduleId === mod.id && !a.lessonId,
      );
      const moduleAssessmentsPassed = moduleGates.every(
        a => gate.best.get(a.id!)?.passed,
      );
      const allLessonsDone =
        moduleLessonCount > 0 && moduleCompletedCount === moduleLessonCount;
      // Module assessment must be passed before the next module unlocks.
      if (userId && allLessonsDone && !moduleAssessmentsPassed) {
        isFirstUncompletedSet = true;
      }
      const moduleComplete = allLessonsDone && (!userId || moduleAssessmentsPassed);
      const moduleProgress =
        moduleLessonCount === 0
          ? 0
          : Math.round((moduleCompletedCount / moduleLessonCount) * 100);

      syllabusModules.push({
        ...mod,
        lessons: processedLessons,
        completedLessonsCount: moduleCompletedCount,
        totalLessonsCount: moduleLessonCount,
        progressRate: moduleProgress,
        assessments: moduleGates.map(a => this.assessmentView(a, gate.best)),
        assessmentsPassed: moduleAssessmentsPassed,
        status: moduleComplete
          ? 'completed'
          : moduleCompletedCount > 0 ||
            processedLessons.some(l => l.status === 'current')
            ? 'in-progress'
            : userId
              ? 'locked'
              : 'in-progress',
        moduleComplete,
      });
    }

    // Unlock first incomplete module; keep prior modules unlocked for review
    if (userId) {
      let unlocked = false;
      for (const mod of syllabusModules as any[]) {
        if (mod.moduleComplete) {
          mod.status = 'completed';
          continue;
        }
        if (!unlocked) {
          mod.status = 'in-progress';
          unlocked = true;
        } else if (mod.status !== 'completed') {
          mod.status = 'locked';
        }
      }
      if (!unlocked && syllabusModules.length > 0) {
        // all complete
        for (const mod of syllabusModules as any[]) {
          mod.status = 'completed';
        }
      }
    }

    let enrollmentSummary: {
      enrolled: boolean;
      status?: string;
      progressRate: number;
      completedLessonsCount: number;
      totalLessonsCount: number;
    } = {
      enrolled: false,
      progressRate: 0,
      completedLessonsCount: completedLessonsTotal,
      totalLessonsCount,
    };

    if (userId) {
      const enrollment = await this.enrollmentRepo.findOne({
        where: {usersId: userId, courseId, isDeleted: false},
      });
      if (enrollment) {
        const progressRate =
          totalLessonsCount === 0
            ? 0
            : Math.min(
              100,
              Math.round((completedLessonsTotal / totalLessonsCount) * 100),
            );
        enrollmentSummary = {
          enrolled: true,
          status: enrollment.status,
          progressRate:
            enrollment.progressRate != null
              ? Number(enrollment.progressRate)
              : progressRate,
          completedLessonsCount:
            enrollment.completedLessonsCount ?? completedLessonsTotal,
          totalLessonsCount: enrollment.totalLessonsCount ?? totalLessonsCount,
        };
      }
    }

    return {
      course: this.formatCourseWithRelations(course),
      modules: syllabusModules,
      enrollment: enrollmentSummary,
      courseAssessments: gate.assessments
        .filter(a => !a.lessonId && !a.moduleId)
        .map(a => this.assessmentView(a, gate.best)),
    };
  }

  /**
   * Fetch eligible instructors list (Content Managers / Curriculum Authors: role 'content')
   */
  async getInstructors() {
    const users = await this.usersRepo.find({
      where: {isDeleted: false, isActive: true},
      fields: {id: true, fullName: true, email: true},
      include: [
        {
          relation: 'roles',
          scope: {
            where: {isActive: true, isDeleted: false},
            fields: {id: true, value: true, label: true},
          },
        },
      ],
    });

    const instructors = users.filter(u =>
      (u.roles || []).some(r => r.value === 'content'),
    );

    return instructors.map(u => ({
      id: u.id,
      fullName: u.fullName || u.email.split('@')[0],
      email: u.email,
    }));
  }

  /**
   * Auto-enroll a student into all published curriculum courses for their grade (BUG-007).
   * Skips courses already enrolled. Returns enrolled course ids.
   */
  async autoEnrollPublishedCoursesForGrade(
    userId: string,
    gradeLevelId: string,
  ): Promise<string[]> {
    const courses = await this.courseRepo.find({
      where: {
        and: [
          {gradeLevelId},
          {status: 'published'},
          {isActive: true},
          {isDeleted: false},
          {courseType: {neq: 'open'}},
        ],
      },
    });

    const enrolledIds: string[] = [];
    for (const course of courses) {
      if (!course.id) continue;
      const result = await this.enrollStudent(userId, course.id);
      if (result?.enrollment?.courseId || course.id) {
        enrolledIds.push(course.id);
      }
    }
    return enrolledIds;
  }

  /**
   * Enroll authenticated student into a course
   */
  async enrollStudent(userId: string, courseId: string) {
    const course = await this.courseRepo.findOne({
      where: {id: courseId, isDeleted: false, isActive: true},
    });

    if (!course) {
      throw new HttpErrors.NotFound(`Course with ID '${courseId}' not found`);
    }

    const existingEnrollment = await this.enrollmentRepo.findOne({
      where: {usersId: userId, courseId},
    });

    if (existingEnrollment) {
      if (existingEnrollment.status === 'dropped' || existingEnrollment.isDeleted) {
        await this.enrollmentRepo.updateById(existingEnrollment.id, {
          status: 'active',
          isDeleted: false,
          updatedAt: new Date(),
        });
      }
      return {
        message: 'Student already enrolled in this course',
        enrollment: existingEnrollment,
      };
    }

    const totalLessons = await this.lessonRepo.count({
      courseId,
      isDeleted: false,
      isActive: true,
    });

    const newEnrollment = await this.enrollmentRepo.create({
      usersId: userId,
      courseId,
      status: 'active',
      progressRate: 0.0,
      completedLessonsCount: 0,
      totalLessonsCount: totalLessons.count,
      enrolledAt: new Date(),
    });

    // Increment enrolledCoursesCount in StudentProfile
    const profile = await this.studentProfileRepo.findOne({where: {usersId: userId}});
    if (profile) {
      await this.studentProfileRepo.updateById(profile.id, {
        enrolledCoursesCount: (profile.enrolledCoursesCount || 0) + 1,
        updatedAt: new Date(),
      });
    }

    return {
      message: 'Successfully enrolled in course',
      enrollment: newEnrollment,
    };
  }

  /**
   * Complete a lesson, update progress rate, reward XP, and issue certificate at 100%.
   */
  async completeLesson(userId: string, lessonId: string) {
    const lesson = await this.getLessonOrFail(lessonId);
    const enrollment = await this.ensureEnrolled(userId, lesson.courseId);

    const progressRecord = await this.lessonProgressRepo.findOne({
      where: {usersId: userId, lessonId},
    });

    let isNewCompletion = false;

    if (!progressRecord?.isCompleted) {
      // Completion is earned, not clicked: every required stage must be done.
      await this.assertLessonUnlocked(userId, lesson);
      const gate = await this.loadGateData(userId, lesson.courseId);
      const tracker = this.buildTracker(lesson, progressRecord ?? undefined, gate);
      if (!tracker.canComplete) {
        throw Object.assign(
          new HttpErrors.UnprocessableEntity(
            `Lesson requirements not met. Still to do: ${tracker.missing.join(', ')}.`,
          ),
          {code: 'LESSON_REQUIREMENTS_NOT_MET', details: {missing: tracker.missing, tracker}},
        );
      }
      await this.lessonProgressRepo.updateById(progressRecord!.id, {
        isCompleted: true,
        completedAt: new Date(),
        updatedAt: new Date(),
      });
      isNewCompletion = true;
    }

    let currentProgress = 0;
    let isCourseCompleted = false;
    let completedCount = 0;
    let total = 0;
    let pendingAssessments: unknown[] = [];

    if (enrollment) {
      const completed = await this.lessonProgressRepo.count({
        usersId: userId,
        courseId: lesson.courseId,
        isCompleted: true,
      });

      const totalLessons = await this.lessonRepo.count({
        courseId: lesson.courseId,
        isDeleted: false,
        isActive: true,
      });

      completedCount = completed.count;
      total = totalLessons.count || 1;
      currentProgress = Math.min(100, Math.round((completedCount / total) * 100));
      // Module / final assessments gate course completion.
      pendingAssessments = await this.pendingCourseGates(userId, lesson.courseId);
      if (currentProgress >= 100 && pendingAssessments.length > 0) {
        currentProgress = 99;
      }
      isCourseCompleted = currentProgress >= 100;

      await this.enrollmentRepo.updateById(enrollment.id, {
        completedLessonsCount: completedCount,
        totalLessonsCount: total,
        progressRate: currentProgress,
        status: isCourseCompleted ? 'completed' : 'active',
        updatedAt: new Date(),
      });
    }

    // Reward XP and update student profile stats if new completion
    let xpAwarded = 0;
    if (isNewCompletion) {
      xpAwarded = lesson.xpReward || 50;
      const profile = await this.studentProfileRepo.findOne({where: {usersId: userId}});
      if (profile) {
        const newXp = (profile.xp || 0) + xpAwarded;
        const newLevel = Math.floor(newXp / 300) + 1; // 300 XP per level milestone
        const profileCompletedCount = (profile.completedLessons || 0) + 1;

        await this.studentProfileRepo.updateById(profile.id, {
          xp: newXp,
          level: newLevel,
          completedLessons: profileCompletedCount,
          updatedAt: new Date(),
        });
      }
    }

    let certificate = null;
    if (isCourseCompleted) {
      try {
        certificate = await this.certificateService.issueCertificateForCourse(
          userId,
          lesson.courseId!,
        );
      } catch {
        // Non-fatal: certificate can still be issued via POST /courses/{id}/certificate
        certificate = null;
      }
    }

    return {
      message: isCourseCompleted
        ? 'Lesson completed — course finished and certificate issued'
        : 'Lesson completed successfully',
      lessonId,
      courseId: lesson.courseId,
      xpAwarded,
      progressRate: currentProgress,
      completedLessonsCount: completedCount,
      totalLessonsCount: total,
      courseCompleted: isCourseCompleted,
      pendingAssessments,
      certificate,
    };
  }

  /**
   * Completed-lesson history for a course (module progress trail).
   */
  async getCourseCompletionHistory(userId: string, courseId: string) {
    const progressRecords = await this.lessonProgressRepo.find({
      where: {usersId: userId, courseId, isCompleted: true},
      order: ['completedAt DESC'],
    });

    const lessonIds = progressRecords
      .map(p => p.lessonId)
      .filter((id): id is string => !!id);
    if (lessonIds.length === 0) return [];

    const lessons = await this.lessonRepo.find({
      where: {id: {inq: lessonIds}, isDeleted: false},
    });
    const lessonMap = new Map(lessons.map(l => [l.id!, l]));

    const modules = await this.moduleRepo.find({
      where: {courseId, isDeleted: false},
    });
    const moduleMap = new Map(modules.map(m => [m.id!, m]));

    return progressRecords.map(p => {
      const lesson = lessonMap.get(p.lessonId);
      const mod = lesson?.moduleId ? moduleMap.get(lesson.moduleId) : undefined;
      return {
        lessonId: p.lessonId,
        lessonTitle: lesson?.title || 'Lesson',
        moduleId: lesson?.moduleId,
        moduleTitle: mod?.title || 'Module',
        completedAt: p.completedAt,
        xpReward: lesson?.xpReward || 0,
      };
    });
  }

  /**
   * Fetch Junior Interactive Learning Map Graph
   */
  async getJuniorLearningMap(userId: string) {
    const enrollments = await this.enrollmentRepo.find({
      where: {usersId: userId, status: 'active'},
    });

    const juniorGrades = await this.gradeLevelsRepo.find({
      where: {category: 'junior', isActive: true, isDeleted: false},
    });
    const juniorGradeIds: string[] = juniorGrades.map(g => g.id!).filter(Boolean);

    const activeCourses = await this.courseRepo.find({
      where: {
        gradeLevelId: {inq: juniorGradeIds.length > 0 ? juniorGradeIds : ['00000000-0000-0000-0000-000000000000']},
        isDeleted: false,
        isActive: true,
      },
      include: ['subject'],
      limit: 10,
    });

    const nodes = activeCourses.map((course: any, idx) => {
      const enrollment = enrollments.find(e => e.courseId === course.id);
      const isEnrolled = !!enrollment;
      const progress = enrollment?.progressRate || 0;

      let status: 'unlocked' | 'in_progress' | 'completed' | 'locked' = 'locked';

      if (progress >= 100) {
        status = 'completed';
      } else if (progress > 0) {
        status = 'in_progress';
      } else if (isEnrolled || idx === 0) {
        status = 'unlocked';
      }

      return {
        id: course.id,
        nodeIndex: idx + 1,
        title: course.title,
        subject: course.subject?.label || course.subject?.value || 'General',
        emoji: course.emoji || '📚',
        status,
        progress,
      };
    });

    return {
      learningMap: {
        nodes,
        totalNodes: nodes.length,
        completedNodes: nodes.filter(n => n.status === 'completed').length,
      },
    };
  }

  /**
   * Soft-delete Course
   */
  async deleteCourse(id: string) {
    const course = await this.courseRepo.findOne({where: {id, isDeleted: false}});
    if (!course) {
      throw new HttpErrors.NotFound(`Course with ID '${id}' not found.`);
    }

    await this.courseRepo.updateById(id, {
      isDeleted: true,
      isActive: false,
      updatedAt: new Date(),
    });

    return {id, message: 'Course deleted successfully'};
  }

  /**
   * Soft-delete Module
   */
  async deleteModule(id: string) {
    const moduleRecord = await this.moduleRepo.findOne({where: {id, isDeleted: false}});
    if (!moduleRecord) {
      throw new HttpErrors.NotFound(`Module with ID '${id}' not found.`);
    }

    await this.moduleRepo.updateById(id, {
      isDeleted: true,
      isActive: false,
      updatedAt: new Date(),
    });

    return {id, message: 'Module deleted successfully'};
  }

  /**
   * Assign primary instructor to a course
   */
  async assignInstructor(courseId: string, instructorId: string) {
    const course = await this.courseRepo.findOne({where: {id: courseId, isDeleted: false}});
    if (!course) {
      throw new HttpErrors.NotFound(`Course with ID '${courseId}' not found.`);
    }

    const instructor = await this.usersRepo.findOne({where: {id: instructorId, isDeleted: false}});
    if (!instructor) {
      throw new HttpErrors.NotFound(`Instructor with ID '${instructorId}' not found.`);
    }

    await this.courseRepo.updateById(courseId, {
      instructorId,
      updatedAt: new Date(),
    });

    return {
      courseId,
      instructorId,
      instructorName: instructor.fullName || instructor.email,
      message: 'Instructor successfully assigned to course',
    };
  }

  /**
   * Batch enroll an entire cohort of students into a course
   */
  async batchEnrollStudents(
    courseId: string,
    studentUserIds: string[],
    learningMode: 'credit' | 'revision' = 'credit',
  ) {
    const course = await this.courseRepo.findOne({where: {id: courseId, isDeleted: false}});
    if (!course) {
      throw new HttpErrors.NotFound(`Course with ID '${courseId}' not found.`);
    }

    if (!Array.isArray(studentUserIds) || studentUserIds.length === 0) {
      throw new HttpErrors.BadRequest('studentUserIds must be a non-empty array of user UUIDs.');
    }

    const validUsers = await this.usersRepo.find({
      where: {id: {inq: studentUserIds}, isDeleted: false},
    });
    const validUserIds = new Set(validUsers.map(u => u.id));

    const enrolled: any[] = [];
    for (const userId of studentUserIds) {
      if (!validUserIds.has(userId)) continue;

      const existing = await this.enrollmentRepo.findOne({
        where: {usersId: userId, courseId, isDeleted: false},
      });

      if (!existing) {
        const newEnrollment = await this.enrollmentRepo.create({
          usersId: userId,
          courseId,
          progressRate: 0,
          status: 'active',
          enrolledAt: new Date(),
        });
        enrolled.push(newEnrollment);

        // Update student enrolled courses count
        const profile = await this.studentProfileRepo.findOne({where: {usersId: userId}});
        if (profile) {
          await this.studentProfileRepo.updateById(profile.id, {
            enrolledCoursesCount: (profile.enrolledCoursesCount || 0) + 1,
          });
        }
      }
    }

    return {
      courseId,
      totalRequested: studentUserIds.length,
      successfullyEnrolled: enrolled.length,
      learningMode,
      message: `Successfully enrolled ${enrolled.length} students into course`,
    };
  }

  /**
   * Get live student progress roster for a course
   */
  async getCourseRoster(courseId: string) {
    const course = await this.courseRepo.findOne({where: {id: courseId, isDeleted: false}});
    if (!course) {
      throw new HttpErrors.NotFound(`Course with ID '${courseId}' not found.`);
    }

    const enrollments = await this.enrollmentRepo.find({
      where: {courseId, isDeleted: false},
      include: [
        {
          relation: 'user',
          scope: {fields: {id: true, fullName: true, email: true, phone: true}},
        },
      ],
      order: ['enrolledAt DESC'],
    });

    const studentIds = enrollments.map(e => e.usersId);
    const profiles = studentIds.length > 0
      ? await this.studentProfileRepo.find({
        where: {usersId: {inq: studentIds}},
        include: [{relation: 'gradeLevel'}],
      })
      : [];

    const roster = enrollments.map(e => {
      const plainUser: any = (e as any).user || {};
      const profile = profiles.find(p => p.usersId === e.usersId);
      const grade = (profile as any)?.gradeLevel?.label || 'Grade 10';
      const progress = e.progressRate || 0;

      let studentStatus: 'on_track' | 'at_risk' | 'completed' = 'on_track';
      if (progress >= 100) studentStatus = 'completed';
      else if (progress < 25) studentStatus = 'at_risk';

      return {
        enrollmentId: e.id,
        studentId: e.usersId,
        studentName: plainUser.fullName || plainUser.email?.split('@')[0] || 'Student Learner',
        studentEmail: plainUser.email || '',
        gradeLevel: grade,
        progressRate: progress,
        status: e.status || 'active',
        performanceStatus: studentStatus,
        enrolledAt: e.enrolledAt || e.createdAt,
      };
    });

    return {
      courseId,
      courseTitle: course.title,
      totalStudentsEnrolled: roster.length,
      roster,
    };
  }

  /**
   * Unenroll / Drop student from course
   */
  async unenrollStudent(userId: string, courseId: string) {
    const enrollment = await this.enrollmentRepo.findOne({
      where: {usersId: userId, courseId, isDeleted: false},
    });

    if (!enrollment) {
      throw new HttpErrors.NotFound('Active enrollment record not found.');
    }

    await this.enrollmentRepo.updateById(enrollment.id, {
      isDeleted: true,
      status: 'dropped',
      updatedAt: new Date(),
    });

    const profile = await this.studentProfileRepo.findOne({where: {usersId: userId}});
    if (profile && (profile.enrolledCoursesCount || 0) > 0) {
      await this.studentProfileRepo.updateById(profile.id, {
        enrolledCoursesCount: Math.max(0, (profile.enrolledCoursesCount || 1) - 1),
      });
    }

    return {
      courseId,
      userId,
      message: 'Student successfully unenrolled from course',
    };
  }
}

