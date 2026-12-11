# Course Detail Flow — Frontend Implementation Guide

Updated flow: a student **starts → studies → submits homework → passes quiz/assessments → then** the lesson completes. The backend now enforces this; the frontend must stop treating "Complete" as a one-click action.

Companion API reference: `docs/LESSON-TRACKER.md`. Frontend file names below come from the previous course-detail flow doc.

---

## 1. What was wrong, and what changed

| Problem | Cause | Fix |
|---|---|---|
| Clicking **Start / Continue learning** completed the lesson | Both buttons called `POST /lessons/{id}/complete` | Backend now returns `422 LESSON_REQUIREMENTS_NOT_MET` unless every stage is done. Frontend uses new start/study/homework calls. |
| Can't see the full course content | Page only shows a video + accordion rows with one button | Add a lesson **workspace** (Section 5) that renders all lesson content, homework, quiz and a stepper. |
| Pass marks not enforced on the API path | Only in static curriculum | Quiz/assessment pass is a server-side gate (`passingPercentage` per assessment). |
| Modules unlocked just by finishing lessons | No module test gate | Module assessment must be passed to unlock the next module. |
| Course finished at last lesson | Progress = lessons only | Course stays at 99% until module + final assessments are passed; then completes + certificate. |

---

## 2. New end-to-end flow

```
Course list
  └─► Course detail  (auto-enroll, load syllabus)
        └─► pick current lesson ──► Lesson workspace
              1. Start        POST /lessons/{id}/start
              2. Study        read/watch ALL content, then POST /lessons/{id}/study
              3. Homework     POST /lessons/{id}/homework {answer}      (if required)
              4. Quiz         GET /assessments/{id} → POST /assessments/{id}/submit   (if linked)
              5. Complete     POST /lessons/{id}/complete               (only when canComplete)
        └─► all lessons of module done
              └─► Module assessment (pass) ──► next module unlocks
        └─► all modules done
              └─► Final assessment (pass) ──► course 100% + certificate
```

Stages shown to the student as a stepper: **Start → Study → Homework → Quiz → Complete**. Homework and Quiz steps appear only when `required: true`.

---

## 3. Course detail page — updated behavior

### 3.1 On open (unchanged)
1. `POST /courses/{id}/enroll` (swallow "already enrolled").
2. Load in parallel: `GET /courses/{id}`, `GET /courses/{id}/syllabus?userId=…` (or authenticated), progress history.
3. `GET /student/me/certificates` to detect an issued certificate.

### 3.2 Syllabus response — new fields
```ts
interface Syllabus {
  course; enrollment;            // as before
  modules: SyllabusModule[];
  courseAssessments: AssessmentView[];   // NEW: final/course-level, gate course completion
}
interface SyllabusModule {
  /* existing fields */
  assessments: AssessmentView[];         // NEW: module tests (must pass to unlock next module)
  assessmentsPassed: boolean;            // NEW
  moduleComplete: boolean;               // now = all lessons done AND module assessments passed
}
interface Lesson {
  /* existing fields incl. content, status: 'done'|'current'|'locked' */
  progress: LessonTracker | null;        // NEW (null for anonymous)
}
interface LessonTracker {
  stage: 'not_started'|'studying'|'homework'|'assessment'|'ready_to_complete'|'completed';
  steps: {key:'start'|'study'|'homework'|'assessment'|'complete'; label:string; required:boolean; done:boolean}[];
  missing: string[];                     // e.g. ["study","homework"]
  canComplete: boolean;
  actionable: boolean;                   // false when lesson is locked
  startedAt: string|null; studiedAt: string|null;
  minStudySeconds: number; studySecondsRemaining: number;
  homework: {required:boolean; prompt:string|null; submitted:boolean; submittedAt:string|null; answer:string|null};
  assessments: AssessmentView[];
}
interface AssessmentView {
  id; title; type; passingPercentage:number; timeLimitMinutes?:number;
  attempted:boolean; bestScore:number|null; passed:boolean;
}
```

### 3.3 Layout changes (senior `CourseDetail.tsx`)

**Header / sidebar** — unchanged, except:
- Progress card: `progressRate` can be **99** while lessons are all done but module/final tests are pending. Show a notice: *"All lessons done — pass the remaining assessments to finish the course"* using `courseAssessments` + modules with `assessmentsPassed === false`.
- **Replace the "Continue learning" button's action**: it must **navigate to the current lesson's workspace** (first lesson with `status === 'current'`), never call `/complete`. Label: *Start course* (no lesson started), *Continue learning* (otherwise).

**Course Content accordion**
- Row per lesson shows the stage badge from `lesson.progress.stage` (Not started / Studying / Homework due / Quiz due / Ready to complete / Done) plus a mini stepper (dots from `steps`).
- Row button by state:
  | `status` / `stage` | Button |
  |---|---|
  | `locked` | none (lock icon) |
  | `current`, `not_started` | **Start lesson** → opens workspace and calls `/start` |
  | `current`, any other stage | **Continue** → opens workspace |
  | `done` | **Review** → opens workspace read-only |
- **Remove the inline "Complete" button** from rows (junior page too).
- After the last lesson of a module, render each `module.assessments[]` as a row: *Module test — pass ≥ {passingPercentage}%* with best score, **Take test / Retake / Passed ✓**. Locked state if the module's lessons aren't all done.
- Module header: show `Locked / In progress / Completed`; completion % stays `module.progressRate` (lessons), but the check mark only when `moduleComplete`.
- After the last module, render `courseAssessments[]` as a **Final assessment** card with the same states.

**Video player card**
- Keep as preview. "Full Lesson" opens the same workspace. The playlist remains for quick switching but does not mark anything complete.

**Course History** — unchanged.

---

## 4. Lesson workspace (new page/panel)

Route suggestion: `/student/senior/course/:id/lesson/:lessonId` (reuse `WeekDetail.tsx` tabs: Lesson · Resources · Homework · Quiz). Junior: same, simplified.

Data source: the lesson from the syllabus (has `content`, `externalUrl`, `media`) plus `GET /lessons/{id}/progress` for the live tracker (refetch after every action).

### 4.1 Always show the full content
Render every part of `lesson.content`: `overview`, `learningObjectives`, `warmUp`, `lessonContent`, `vocabulary`, `practice`, `assignment`, `quizInfo`, plus the video (`externalUrl`/`media.fileUrl`). Don't collapse or truncate. Locked lessons: show title + "Complete previous lesson", no content.

### 4.2 Stepper + action panel (sticky at top or side)

| Stage | Panel shows | Primary action | API |
|---|---|---|---|
| `not_started` | Content visible but preview-only banner | **Start lesson** | `POST /lessons/{id}/start` |
| `studying` | Countdown if `studySecondsRemaining > 0` | **I've studied this** (disabled until countdown = 0) | `POST /lessons/{id}/study` |
| `homework` | `homework.prompt` + textarea (≥ 20 chars) | **Submit homework** | `POST /lessons/{id}/homework {answer}` |
| `assessment` | Linked quizzes with best score / passing mark | **Take quiz** → quiz screen | `GET /assessments/{id}`, `POST /assessments/{id}/submit` |
| `ready_to_complete` | "All steps done" | **Complete lesson** | `POST /lessons/{id}/complete` |
| `completed` | Read-only; show submitted homework + quiz score | **Next lesson** | — |

Rules:
- Only the **Complete lesson** button calls `/complete`, and it is enabled only when `tracker.canComplete`.
- Disable each button while its request is in flight; always refetch the tracker (and syllabus after complete).
- On `/complete` success: show XP (`xpAwarded`), update progress (`progressRate`, `completedLessonsCount`), navigate/offer **Next lesson**. If `pendingAssessments.length > 0` show the pending module/final tests. If `courseCompleted` show the certificate.

### 4.3 Quiz screen (`AssessmentPage.tsx`)
- Load: `GET /assessments/{id}` (questions without answers). Timer from `timeLimitMinutes`.
- Submit: `POST /assessments/{id}/submit {answers: {[questionId]: answer}}`.
- Result: show `score`, `isPassed`, per-question feedback. If failed: **Retake** (unlimited attempts; best score counts). If passed: **Back to lesson** (tracker will now show quiz step done).
- For module/final assessments, a pass response includes `courseProgress` (`progressRate`, `courseCompleted`, `certificate`, `pendingAssessments`). If `courseCompleted`, show the certificate card.
- Replace the hard-coded review scores (`82`, `88`, `90`) with the real `bestScore` / latest submission (`GET /assessments/{id}/submissions/latest`).

---

## 5. Error handling

Errors arrive as `{ error: { statusCode, code, message, details? } }`. Handle by `code`:

| Status | `code` | UI |
|---|---|---|
| 403 | `LESSON_LOCKED` | "Finish the previous lesson (or module test) first." |
| 409 | `LESSON_NOT_STARTED` | Show Start button |
| 409 | `STUDY_TIME_NOT_MET` | Keep button disabled; restart countdown from `details.remainingSeconds` |
| 409 | `LESSON_NOT_STUDIED` | Prompt to finish studying before homework |
| 422 | `LESSON_REQUIREMENTS_NOT_MET` | List `details.missing` as to-dos; refetch tracker |
| 422 | (message) | Homework too short — show `message` |

Never show a success state unless the response is 2xx. (Confirm in the network tab that `details` is present alongside `code`; `code` is verified by tests.)

---

## 6. File-by-file changes

| File | Change |
|---|---|
| `core/api/apiEndpoint.ts` | Add `lessonStart`, `lessonStudy`, `lessonHomework`, `lessonProgress` paths. |
| `core/service/courseService.ts` | Add `startLesson(id)`, `markLessonStudied(id)`, `submitHomework(id, answer)`, `getLessonProgress(id)`. Update `completeLesson` types: response now has `pendingAssessments`. Extend syllabus types with Section 3.2. |
| `core/service/assessmentService.ts` (or equivalent) | `getAssessment`, `submitAssessment`, `getLatestSubmission`; type `courseProgress` on submit response. |
| `src/p/student/senior/CourseDetail.tsx` | Remove inline Complete and the sidebar's complete-on-click. Add stage badges/mini stepper, module test rows, final assessment card, "Continue" → navigate to workspace. Show pending-assessments notice at 99%. |
| `src/pages/student/junior/CourseDetail.tsx` | Same: remove Complete buttons; lessons open the workspace; show module test rows. |
| `src/pages/student/senior/WeekDetail.tsx` | Becomes the lesson workspace: full content, stepper/action panel (Section 4.2), homework form wired to API. Remove client-side `buildWeekStatus` for API courses. |
| `src/pages/student/senior/AssessmentPage.tsx` | Real score/result handling, retake, `courseProgress` handling (Section 4.3). |
| `src/App.tsx` | Add lesson workspace route (or reuse week route keyed by lessonId). |
| `src/pages/student/senior/Dashboard.tsx` | Fix "Credits Earned" tile — it shows lessons count; label it "Lessons Completed" or use real credits. |
| Static fallback (`curriculumGenerator.ts`) | Out of scope for API courses; keep for courses without modules, but do not use it to bypass gating. |

---

## 7. Suggested component structure

```
<LessonWorkspace lessonId>
  ├─ <LessonStepper steps />                 // from tracker.steps
  ├─ <LessonContent content video />         // full content, always
  ├─ <StageActionPanel tracker>
  │    ├─ <StartButton/>        stage not_started
  │    ├─ <StudyConfirm/>       stage studying (countdown)
  │    ├─ <HomeworkForm/>       stage homework
  │    ├─ <QuizList/>           stage assessment
  │    └─ <CompleteButton/>     stage ready_to_complete
  └─ <NextLessonCta/>
```

State: one `useLessonTracker(lessonId)` hook → `{tracker, refetch, start, study, submitHomework}`; every mutation refetches and, after complete, also refetches the syllabus.

---

## 8. QA checklist

- [ ] Clicking Start/Continue never completes a lesson.
- [ ] `/complete` is only reachable from the workspace when `canComplete` is true.
- [ ] Study button stays disabled until the countdown ends; refreshing the page keeps the countdown correct (uses `studySecondsRemaining`).
- [ ] Homework step appears only when `homework.required`; short answers show an error.
- [ ] Failing a quiz keeps the lesson blocked; passing unlocks Complete.
- [ ] Locked lessons show no actions; deep-linking to one shows the locked message (403 handled).
- [ ] After all lessons in a module, next module stays locked until the module test is passed.
- [ ] Course shows 99% + pending notice until the final assessment is passed; then 100% + certificate.
- [ ] Reloading mid-lesson restores the correct stage.
- [ ] Previously completed lessons still show **Done / Review** (existing data is preserved).

## 9. Notes for content/admin

- Homework is required only if the lesson content has an `assignment` (or `homework`) string.
- Create a lesson quiz with `POST /courses/{id}/assessments` including `lessonId`; a module test with `moduleId`; a final assessment with neither. Set `passingPercentage` explicitly (default 80; the old doc's rules were 70% weekly/module, 75% final).
- Assessments with zero questions are ignored (they never block).
- Credits are still not awarded or tracked by the backend on completion; that remains a separate item.
