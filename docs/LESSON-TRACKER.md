# Lesson Tracker (start → study → homework → assessment → complete)

`POST /lessons/{id}/complete` no longer completes a lesson on its own. A lesson is
completed only after every required stage is done. Requirements are enforced server-side.

## Stages (per lesson)
| Stage | Endpoint | Rule |
|---|---|---|
| Start | `POST /lessons/{id}/start` | Lesson must be unlocked (all earlier lessons done, earlier module assessments passed). Auto-enrolls. |
| Study | `POST /lessons/{id}/study` | Must be started; minimum time since start (`LESSON_MIN_STUDY_SECONDS`, default 30) else `409 STUDY_TIME_NOT_MET` with `details.remainingSeconds`. |
| Homework | `POST /lessons/{id}/homework` `{answer}` | Required only if the lesson content has an `assignment`/`homework`. Must be studied first; answer ≥ 20 chars. |
| Quiz / assessment | `POST /assessments/{id}/submit` | Required for every active assessment with `lessonId = lesson.id` — best attempt must reach `passingPercentage`. |
| Complete | `POST /lessons/{id}/complete` | `422 LESSON_REQUIREMENTS_NOT_MET` with `details.missing` (e.g. `["study","homework"]`) until all done. |

`GET /lessons/{id}/progress` returns the tracker. The syllabus also returns it as `lesson.progress`.

```
progress: {
  stage: not_started | studying | homework | assessment | ready_to_complete | completed,
  steps: [{key,label,required,done}],   // render as a stepper
  missing: [...], canComplete, actionable,
  studySecondsRemaining, minStudySeconds,
  homework: {required,prompt,submitted,answer},
  assessments: [{id,title,type,passingPercentage,bestScore,passed}]
}
```

## Assessment scopes (`POST /courses/{id}/assessments`)
- `lessonId` set → gates that **lesson** (weekly quiz/test).
- `moduleId` set, no `lessonId` → gates the **next module** (module assessment). Syllabus module gets `assessments`, `assessmentsPassed`.
- neither → **course-level** (final assessment); returned as `courseAssessments`.

Course `progressRate` is capped at 99 until all module/final assessments are passed;
then the course completes and the certificate is issued (also triggered when the
last assessment is submitted — `courseProgress` in the submit response).

## Deploy
Adds columns: `lesson_progress.started_at / studied_at / homework_text / homework_submitted_at`,
`assessments.lesson_id`. Run `npm run migrate`. Existing completed lessons stay completed.
